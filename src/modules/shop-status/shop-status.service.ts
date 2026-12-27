import { AuditAction, ProductStatus, SalesOrderStatus } from "@prisma/client";

import { env } from "../../config/env";
import { prisma } from "../../config/prisma";
import { ApiError } from "../../utils/ApiError";
import { normalizeBranchAccess, resolveBranchFilter } from "../../utils/branchAccess";
import { indiaDay, windowText } from "../../utils/deliveryWindow";
import { createAuditLog } from "../audit/audit.service";
import { listingGaps, listingMissingError, syncNearCartListings } from "./nearcart-listing.service";
import type { UpdateShopScheduleInput, UpdateShopStatusInput } from "./shop-status.validation";

/**
 * Daily "is the shop open today" switch, proxied to NearCart.
 *
 * The flag itself lives on NearCart's `Shop` row (`isOpenToday` / `todayStatusUpdatedAt` — see
 * NearCart/backend/src/utils/shop-availability.ts): until the owner confirms "open" each UTC day
 * the shop reads PENDING_CONFIRMATION and every customer cart-validate/checkout is rejected.
 * NearCart only exposed that switch on its own web shop-owner login, but real shop owners live in
 * THIS app (the Partner mobile app only talks to this backend) — so this module forwards it to
 * NearCart's internal `/api/internal/shops/today-status` endpoints, addressed by our organization
 * (+ optional branch) id, which NearCart maps via `Shop.inventoryOrganizationId/BranchId`.
 *
 * Same outbound client conventions as services/order-event-webhook.service.ts (same base URL env,
 * same shared secret + header) — but NOT fire-and-forget: here the NearCart call IS the primary
 * action, so failures are surfaced as friendly ApiErrors instead of being swallowed.
 */

type ShopTodayStatus = "OPEN" | "CLOSED" | "PENDING_CONFIRMATION";

interface ShopStatusItem {
  shopId: string;
  name: string;
  slug: string;
  inventoryBranchId: string | null;
  todayStatus: ShopTodayStatus;
  isOpenToday: boolean | null;
  todayStatusReason: string | null;
  todayStatusUpdatedAt: string | null;
  openingTime?: string | null;
  closingTime?: string | null;
  /** The rest comes from NearCart as it is: see its utils/shop-availability.ts. Absent on older builds. */
  takingOrders?: boolean;
  openNote?: string | null;
  closedKind?: "TODAY" | "PLANNED" | "PAUSED" | "BREAK" | "HOURS" | null;
  hoursText?: string | null;
  breakStart?: string | null;
  breakEnd?: string | null;
  weeklyOffDays?: number[];
  holidays?: Array<{ from: string; to: string; reason?: string }>;
  pausedUntil?: string | null;
  /** PENDING = waiting for the NearCart admin, hidden from customers. Absent on older NearCart builds. */
  approvalStatus?: "PENDING" | "APPROVED" | "REJECTED";
  updatedAt?: string;
  listingSyncedAt?: string | null;
  /** Changes the NearCart admin still has to agree to; customers see the old ones until then. */
  detailsWaiting?: Array<"name" | "address">;
  /** Added here: orders for later that fall on a time the shop is now closed. */
  ordersWhileClosed?: Array<{ id: string; orderNumber: string; when: string }>;
}

const NEARCART_TIMEOUT_MS = 8000;
const UNREACHABLE_MESSAGE = "Couldn't reach the NearCart marketplace. Try again.";
const NOT_LINKED_MESSAGE = "This shop isn't listed on NearCart yet.";
const TODAY_STATUS_PATH = "/api/internal/shops/today-status";
const SCHEDULE_PATH = "/api/internal/shops/schedule";
const NEARCART_NOT_LINKED_CODE = "SHOP_NOT_LINKED";

async function callNearCart(
  method: "GET" | "PATCH",
  query: Record<string, string | undefined>,
  body?: Record<string, unknown>,
  path = TODAY_STATUS_PATH,
): Promise<{ status: number; items: ShopStatusItem[] }> {
  if (!env.NEARCART_SERVICE_URL || !env.MARKETPLACE_INTERNAL_TOKEN) {
    console.warn("[shop-status] NearCart service URL/token not configured — cannot reach the marketplace.");
    throw ApiError.serviceUnavailable(UNREACHABLE_MESSAGE);
  }

  const url = new URL(path, env.NEARCART_SERVICE_URL);
  for (const [key, value] of Object.entries(query)) {
    if (value) {
      url.searchParams.set(key, value);
    }
  }

  let response: globalThis.Response;
  try {
    response = await fetch(url.toString(), {
      method,
      headers: {
        "Content-Type": "application/json",
        "x-internal-service-token": env.MARKETPLACE_INTERNAL_TOKEN,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(NEARCART_TIMEOUT_MS),
    });
  } catch (error) {
    console.warn(`[shop-status] ${method} ${path} failed to reach NearCart`, error);
    throw ApiError.serviceUnavailable(UNREACHABLE_MESSAGE);
  }

  if (response.status === 404) {
    // Only NearCart's explicit "no shop linked to this org" 404 means "not listed". A bare 404 is
    // a NearCart build that predates these endpoints (unknown route) — telling the owner their
    // shop "isn't listed" in that case would be wrong, so it falls through to the 503 below.
    const payload = (await response.json().catch(() => null)) as { details?: { code?: string } } | null;
    if (payload?.details?.code === NEARCART_NOT_LINKED_CODE) {
      return { status: 404, items: [] };
    }
  }

  if (!response.ok) {
    // Anything else (403 token mismatch, 5xx, a NearCart build that predates these endpoints…) is
    // an integration fault the shop owner can't act on — log the real status, show the calm one.
    console.warn(`[shop-status] NearCart returned ${response.status} for ${method} ${path}`);
    throw ApiError.serviceUnavailable(UNREACHABLE_MESSAGE);
  }

  try {
    const payload = (await response.json()) as { items?: ShopStatusItem[] };
    return { status: response.status, items: Array.isArray(payload.items) ? payload.items : [] };
  } catch (error) {
    console.warn(`[shop-status] NearCart sent an unreadable ${method} ${path} response`, error);
    throw ApiError.serviceUnavailable(UNREACHABLE_MESSAGE);
  }
}

/**
 * Applies the caller's branch-scoped access (utils/branchAccess.ts) to a shop-status request.
 * An explicit branchId is validated (403 if outside their allowlist). With no branchId, an
 * ALL-scope/SUPER_ADMIN caller addresses the whole org; a SELECTED-scope caller is narrowed to
 * their allowed branches — returned as `allowedBranchIds` so results can be filtered, since
 * NearCart's endpoint takes at most one branchId.
 */
function resolveScope(membershipBranchAccess: unknown | undefined, requestedBranchId?: string) {
  const filter = resolveBranchFilter(membershipBranchAccess, requestedBranchId);

  if (typeof filter === "string") {
    return { branchId: filter, allowedBranchIds: undefined };
  }

  if (Array.isArray(filter)) {
    return filter.length === 1
      ? { branchId: filter[0], allowedBranchIds: undefined }
      : { branchId: undefined, allowedBranchIds: filter };
  }

  return { branchId: undefined, allowedBranchIds: undefined };
}

// A NearCart shop linked to the org with no specific branch is the org's single storefront —
// visible to every member regardless of branch scope (NearCart applies the same rule when
// narrowing by branchId).
function filterToAllowedBranches(items: ShopStatusItem[], allowedBranchIds: string[] | undefined) {
  if (!allowedBranchIds) {
    return items;
  }

  return items.filter((item) => item.inventoryBranchId === null || allowedBranchIds.includes(item.inventoryBranchId));
}

const isPlannedOff = (item: ShopStatusItem, day: string) =>
  Boolean(item.weeklyOffDays?.includes(new Date(`${day}T00:00:00Z`).getUTCDay())) ||
  Boolean(item.holidays?.some(({ from, to }) => from <= day && day <= to));

/**
 * An order for Sunday 10 AM is taken on Friday; on Saturday the owner closes the shop for Sunday.
 * Without this nobody notices until the driver stands at a closed shop. Never at the cost of the
 * status itself.
 */
async function withOrdersWhileClosed(organizationId: string, items: ShopStatusItem[]): Promise<ShopStatusItem[]> {
  try {
    const orders = await prisma.salesOrder.findMany({
      where: {
        organizationId,
        status: { in: [SalesOrderStatus.PENDING, SalesOrderStatus.CONFIRMED, SalesOrderStatus.READY] },
        deliverUntil: { gt: new Date() },
      },
      select: { id: true, orderNumber: true, branchId: true, deliverFrom: true, deliverUntil: true },
      orderBy: { deliverFrom: "asc" },
      take: 50,
    });
    const today = indiaDay(Date.now());
    return items.map((item) => ({
      ...item,
      ordersWhileClosed: orders
        .filter((order) => {
          if (!order.deliverFrom || (item.inventoryBranchId && order.branchId !== item.inventoryBranchId)) return false;
          const day = indiaDay(order.deliverFrom.getTime());
          // Today is what the owner said this morning, whatever the plan was.
          return day === today ? item.todayStatus === "CLOSED" : isPlannedOff(item, day);
        })
        .map((order) => ({ id: order.id, orderNumber: order.orderNumber, when: windowText(order)! })),
    }));
  } catch (error) {
    console.warn(`[shop-status] Could not look for later orders of organization ${organizationId}`, error);
    return items;
  }
}

export async function getShopStatus(
  organizationId: string,
  membershipBranchAccess: unknown | undefined,
  requestedBranchId?: string,
) {
  const scope = resolveScope(membershipBranchAccess, requestedBranchId);
  const query = { organizationId, branchId: scope.branchId };
  let result = await callNearCart("GET", query);
  let missing: string[] = [];

  // A shop NearCart doesn't know yet (or whose waiting listing is out of date) is sent now. Never
  // at the cost of the status itself: a failure is logged and retried on the next look.
  try {
    const sync = await syncNearCartListings(organizationId, scope.branchId ?? scope.allowedBranchIds, result.items);
    missing = sync.missing;
    if (sync.changed) {
      result = await callNearCart("GET", query);
    }
  } catch (error) {
    console.warn(`[shop-status] Could not send the NearCart listing for organization ${organizationId}`, error);
  }

  const items = filterToAllowedBranches(result.items, scope.allowedBranchIds);

  if (items.length === 0) {
    throw missing.length > 0 ? listingMissingError(missing) : ApiError.notFound(NOT_LINKED_MESSAGE);
  }

  return {
    items: await withOrdersWhileClosed(organizationId, items),
    canUpdateAll: canUpdateAllListed(membershipBranchAccess, requestedBranchId),
  };
}

/** After the shop changed its details: customers should see them now, not when its Home is opened next. */
export function sendDetailsToNearCart(organizationId: string): void {
  if (!env.NEARCART_SERVICE_URL || !env.MARKETPLACE_INTERNAL_TOKEN) return;
  // Not on NearCart yet, or NearCart is away: Home's next look sends them.
  void getShopStatus(organizationId, undefined).catch(() => undefined);
}

/** The marketplace leaves out anything cheaper than this (see modules/marketplace). */
const LOWEST_SALE_PRICE = 0.5;

/**
 * What a new shop still has to do before customers can buy from it: the shop photo, the details
 * NearCart needs to list it, products, and at least one of them with a price and stock. NearCart's
 * own approval is not here; clients already have it from getShopStatus. null for a business
 * without a store (a warehouse only), which is never listed.
 */
export async function getShopSetup(organizationId: string, membershipBranchAccess: unknown | undefined, requestedBranchId?: string) {
  const branchFilter = resolveBranchFilter(membershipBranchAccess, requestedBranchId);
  const branches = await prisma.branch.findMany({
    where: {
      organizationId,
      deletedAt: null,
      isActive: true,
      type: { in: ["STORE", "DARK_STORE"] },
      ...(branchFilter ? { id: Array.isArray(branchFilter) ? { in: branchFilter } : branchFilter } : {}),
    },
    include: { organization: { select: { phone: true } } },
    orderBy: { createdAt: "asc" },
  });
  if (branches.length === 0) return null;

  // One branch ready to be listed is enough to start selling; the others are the owner's choice.
  const gaps = branches.map((branch) => listingGaps(branch, branch.organization.phone));
  const missing = gaps.reduce((least, gap) => (gap.length < least.length ? gap : least));

  const priced = {
    organizationId,
    deletedAt: null,
    isActive: true,
    sellingPrice: { gte: LOWEST_SALE_PRICE },
    product: { deletedAt: null, status: ProductStatus.ACTIVE, shopOnly: false },
  };
  const [products, anyPriced, onSale] = await Promise.all([
    prisma.product.count({ where: { organizationId, deletedAt: null, status: ProductStatus.ACTIVE } }),
    prisma.productVariant.findFirst({ where: priced, select: { id: true } }),
    prisma.productVariant.findFirst({
      where: {
        ...priced,
        OR: [
          { balances: { some: { branchId: { in: branches.map((branch) => branch.id) }, onHand: { gt: 0 } } } },
          { product: { OR: [{ trackInventory: false }, { allowNegativeStock: true }] } },
        ],
      },
      select: { id: true },
    }),
  ]);

  return { photo: branches.some((branch) => Boolean(branch.shopPhotoUrl)), missing, products, priced: Boolean(anyPriced), onSale: Boolean(onSale) };
}

/**
 * Whether a PATCH WITHOUT a branchId — "open/close everything listed" — would be accepted for this
 * caller and cover exactly the items GET returned. True for ALL-scope members and SUPER_ADMIN, for
 * a member limited to a single branch (the PATCH narrows to it), and whenever the request already
 * names one branch. False for a member limited to several branches: updateShopStatus refuses that
 * call, so clients must not offer an "all branches" action to them — they toggle per branch.
 */
function canUpdateAllListed(membershipBranchAccess: unknown | undefined, requestedBranchId?: string) {
  if (requestedBranchId) {
    return true;
  }

  return resolveScope(membershipBranchAccess, undefined).allowedBranchIds === undefined;
}

/** One branch, or everything the caller may switch at once. Several-but-not-all is refused. */
function resolveUpdateBranch(membershipBranchAccess: unknown | undefined, requestedBranchId: string | undefined, action: string) {
  const scope = resolveScope(membershipBranchAccess, requestedBranchId);

  // NearCart's PATCH updates every shop matching (org, branch?) — a caller limited to several
  // branches can't be expressed as one such call, so they must say which branch they mean rather
  // than this silently flipping branches they have no access to.
  if (scope.allowedBranchIds) {
    const access = normalizeBranchAccess(membershipBranchAccess);
    throw ApiError.badRequest(
      access.branchIds.length === 0 ? "You do not have access to any branch" : `Choose a branch to ${action}`,
    );
  }

  return scope.branchId;
}

/** The change itself: what it was, the PATCH, and a line in the audit log per shop. */
async function patchShops(
  organizationId: string,
  actorUserId: string | null,
  branchId: string | undefined,
  path: string,
  body: Record<string, unknown>,
  audited: (item: ShopStatusItem) => Record<string, unknown>,
) {
  // Snapshot for the audit trail's `before` — best-effort; the PATCH below is the real action.
  const before = await callNearCart("GET", { organizationId, branchId });
  if (before.status === 404 || before.items.length === 0) {
    throw ApiError.notFound(NOT_LINKED_MESSAGE);
  }

  const result = await callNearCart("PATCH", {}, { organizationId, ...(branchId ? { branchId } : {}), ...body }, path);

  if (result.status === 404 || result.items.length === 0) {
    throw ApiError.notFound(NOT_LINKED_MESSAGE);
  }

  // AuditAction has no dedicated value for this and adding one needs a DB migration — a plain
  // UPDATE on a "ShopTodayStatus" entity carries everything needed (who, open/closed, reason).
  // Never let a failed audit write undo/mask a change that already happened on NearCart.
  try {
    for (const item of result.items) {
      const previous = before.items.find((candidate) => candidate.shopId === item.shopId);
      await createAuditLog(prisma, {
        organizationId,
        actorUserId,
        action: AuditAction.UPDATE,
        entityType: "ShopTodayStatus",
        entityId: item.shopId,
        before: previous ? audited(previous) : null,
        after: audited(item),
        meta: { shopName: item.name, branchId: branchId ?? null, source: "NEARCART_MARKETPLACE" },
      });
    }
  } catch (error) {
    console.warn("[shop-status] Failed to write audit log for shop today-status change", error);
  }

  return { items: await withOrdersWhileClosed(organizationId, result.items) };
}

const statusAudit = (item: ShopStatusItem) => ({ todayStatus: item.todayStatus, todayStatusReason: item.todayStatusReason });

export async function updateShopStatus(
  organizationId: string,
  actorUserId: string,
  membershipBranchAccess: unknown | undefined,
  input: UpdateShopStatusInput,
) {
  const branchId = resolveUpdateBranch(membershipBranchAccess, input.branchId, "open or close");
  const reason = input.isOpen ? undefined : input.reason?.trim() || undefined;

  return patchShops(organizationId, actorUserId, branchId, TODAY_STATUS_PATH, {
    isOpen: input.isOpen,
    ...(reason ? { reason } : {}),
    ...(input.isOpen && input.openingTime ? { openingTime: input.openingTime } : {}),
    ...(input.isOpen && input.closingTime ? { closingTime: input.closingTime } : {}),
  }, statusAudit);
}

/** Daily break, weekly days off, holidays, and "no orders for 30 minutes". */
export async function updateShopSchedule(
  organizationId: string,
  actorUserId: string,
  membershipBranchAccess: unknown | undefined,
  { branchId: requestedBranchId, ...changes }: UpdateShopScheduleInput,
) {
  const branchId = resolveUpdateBranch(membershipBranchAccess, requestedBranchId, "change its hours");
  return patchShops(organizationId, actorUserId, branchId, SCHEDULE_PATH, changes, (item) => ({
    breakStart: item.breakStart ?? null,
    breakEnd: item.breakEnd ?? null,
    weeklyOffDays: item.weeklyOffDays ?? [],
    holidays: item.holidays ?? [],
    pausedUntil: item.pausedUntil ?? null,
  }));
}

/** The shop did what NearCart asked. Its details go over again, which puts it back on the admin's list. */
export async function sayShopIsFixed(organizationId: string, membershipBranchAccess: unknown | undefined, branchId: string) {
  resolveScope(membershipBranchAccess, branchId);
  const { items } = await callNearCart("GET", { organizationId, branchId });
  const item = items.find((candidate) => candidate.inventoryBranchId === branchId);
  if (!item) throw ApiError.notFound("This shop isn't on NearCart yet");
  if (item.approvalStatus !== "PENDING") throw ApiError.conflict("NearCart isn't waiting for anything from this shop");
  const { missing } = await syncNearCartListings(organizationId, branchId, []);
  if (missing.length > 0) throw listingMissingError(missing);
  return { sent: true };
}

export const NOT_ANSWERING_REASON = "The shop isn't answering orders right now";

/**
 * Closes a branch whose customers get no answer (the owner forgot to close, or the phone is off), so
 * the next customer doesn't wait ten minutes for nothing. Returns whether it closed anything.
 */
export async function closeShopNotAnswering(organizationId: string, branchId: string): Promise<boolean> {
  const { items } = await callNearCart("GET", { organizationId, branchId });
  if (!items.some((item) => item.todayStatus === "OPEN")) return false;
  await patchShops(organizationId, null, branchId, TODAY_STATUS_PATH, { isOpen: false, reason: NOT_ANSWERING_REASON }, statusAudit);
  return true;
}
