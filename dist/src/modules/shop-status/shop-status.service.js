"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.NOT_ANSWERING_REASON = void 0;
exports.getShopStatus = getShopStatus;
exports.sendDetailsToNearCart = sendDetailsToNearCart;
exports.getShopSetup = getShopSetup;
exports.updateShopStatus = updateShopStatus;
exports.updateShopSchedule = updateShopSchedule;
exports.sayShopIsFixed = sayShopIsFixed;
exports.closeShopNotAnswering = closeShopNotAnswering;
const client_1 = require("@prisma/client");
const env_1 = require("../../config/env");
const prisma_1 = require("../../config/prisma");
const ApiError_1 = require("../../utils/ApiError");
const branchAccess_1 = require("../../utils/branchAccess");
const deliveryWindow_1 = require("../../utils/deliveryWindow");
const audit_service_1 = require("../audit/audit.service");
const nearcart_listing_service_1 = require("./nearcart-listing.service");
const NEARCART_TIMEOUT_MS = 8000;
const UNREACHABLE_MESSAGE = "Couldn't reach the NearCart marketplace. Try again.";
const NOT_LINKED_MESSAGE = "This shop isn't listed on NearCart yet.";
const TODAY_STATUS_PATH = "/api/internal/shops/today-status";
const SCHEDULE_PATH = "/api/internal/shops/schedule";
const NEARCART_NOT_LINKED_CODE = "SHOP_NOT_LINKED";
async function callNearCart(method, query, body, path = TODAY_STATUS_PATH) {
    if (!env_1.env.NEARCART_SERVICE_URL || !env_1.env.MARKETPLACE_INTERNAL_TOKEN) {
        console.warn("[shop-status] NearCart service URL/token not configured — cannot reach the marketplace.");
        throw ApiError_1.ApiError.serviceUnavailable(UNREACHABLE_MESSAGE);
    }
    const url = new URL(path, env_1.env.NEARCART_SERVICE_URL);
    for (const [key, value] of Object.entries(query)) {
        if (value) {
            url.searchParams.set(key, value);
        }
    }
    let response;
    try {
        response = await fetch(url.toString(), {
            method,
            headers: {
                "Content-Type": "application/json",
                "x-internal-service-token": env_1.env.MARKETPLACE_INTERNAL_TOKEN,
            },
            ...(body ? { body: JSON.stringify(body) } : {}),
            signal: AbortSignal.timeout(NEARCART_TIMEOUT_MS),
        });
    }
    catch (error) {
        console.warn(`[shop-status] ${method} ${path} failed to reach NearCart`, error);
        throw ApiError_1.ApiError.serviceUnavailable(UNREACHABLE_MESSAGE);
    }
    if (response.status === 404) {
        // Only NearCart's explicit "no shop linked to this org" 404 means "not listed". A bare 404 is
        // a NearCart build that predates these endpoints (unknown route) — telling the owner their
        // shop "isn't listed" in that case would be wrong, so it falls through to the 503 below.
        const payload = (await response.json().catch(() => null));
        if (payload?.details?.code === NEARCART_NOT_LINKED_CODE) {
            return { status: 404, items: [] };
        }
    }
    if (!response.ok) {
        // Anything else (403 token mismatch, 5xx, a NearCart build that predates these endpoints…) is
        // an integration fault the shop owner can't act on — log the real status, show the calm one.
        console.warn(`[shop-status] NearCart returned ${response.status} for ${method} ${path}`);
        throw ApiError_1.ApiError.serviceUnavailable(UNREACHABLE_MESSAGE);
    }
    try {
        const payload = (await response.json());
        return { status: response.status, items: Array.isArray(payload.items) ? payload.items : [] };
    }
    catch (error) {
        console.warn(`[shop-status] NearCart sent an unreadable ${method} ${path} response`, error);
        throw ApiError_1.ApiError.serviceUnavailable(UNREACHABLE_MESSAGE);
    }
}
/**
 * Applies the caller's branch-scoped access (utils/branchAccess.ts) to a shop-status request.
 * An explicit branchId is validated (403 if outside their allowlist). With no branchId, an
 * ALL-scope/SUPER_ADMIN caller addresses the whole org; a SELECTED-scope caller is narrowed to
 * their allowed branches — returned as `allowedBranchIds` so results can be filtered, since
 * NearCart's endpoint takes at most one branchId.
 */
function resolveScope(membershipBranchAccess, requestedBranchId) {
    const filter = (0, branchAccess_1.resolveBranchFilter)(membershipBranchAccess, requestedBranchId);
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
function filterToAllowedBranches(items, allowedBranchIds) {
    if (!allowedBranchIds) {
        return items;
    }
    return items.filter((item) => item.inventoryBranchId === null || allowedBranchIds.includes(item.inventoryBranchId));
}
const isPlannedOff = (item, day) => Boolean(item.weeklyOffDays?.includes(new Date(`${day}T00:00:00Z`).getUTCDay())) ||
    Boolean(item.holidays?.some(({ from, to }) => from <= day && day <= to));
/**
 * An order for Sunday 10 AM is taken on Friday; on Saturday the owner closes the shop for Sunday.
 * Without this nobody notices until the driver stands at a closed shop. Never at the cost of the
 * status itself.
 */
async function withOrdersWhileClosed(organizationId, items) {
    try {
        const orders = await prisma_1.prisma.salesOrder.findMany({
            where: {
                organizationId,
                status: { in: [client_1.SalesOrderStatus.PENDING, client_1.SalesOrderStatus.CONFIRMED, client_1.SalesOrderStatus.READY] },
                deliverUntil: { gt: new Date() },
            },
            select: { id: true, orderNumber: true, branchId: true, deliverFrom: true, deliverUntil: true },
            orderBy: { deliverFrom: "asc" },
            take: 50,
        });
        const today = (0, deliveryWindow_1.indiaDay)(Date.now());
        return items.map((item) => ({
            ...item,
            ordersWhileClosed: orders
                .filter((order) => {
                if (!order.deliverFrom || (item.inventoryBranchId && order.branchId !== item.inventoryBranchId))
                    return false;
                const day = (0, deliveryWindow_1.indiaDay)(order.deliverFrom.getTime());
                // Today is what the owner said this morning, whatever the plan was.
                return day === today ? item.todayStatus === "CLOSED" : isPlannedOff(item, day);
            })
                .map((order) => ({ id: order.id, orderNumber: order.orderNumber, when: (0, deliveryWindow_1.windowText)(order) })),
        }));
    }
    catch (error) {
        console.warn(`[shop-status] Could not look for later orders of organization ${organizationId}`, error);
        return items;
    }
}
async function getShopStatus(organizationId, membershipBranchAccess, requestedBranchId) {
    const scope = resolveScope(membershipBranchAccess, requestedBranchId);
    const query = { organizationId, branchId: scope.branchId };
    let result = await callNearCart("GET", query);
    let missing = [];
    // A shop NearCart doesn't know yet (or whose waiting listing is out of date) is sent now. Never
    // at the cost of the status itself: a failure is logged and retried on the next look.
    try {
        const sync = await (0, nearcart_listing_service_1.syncNearCartListings)(organizationId, scope.branchId ?? scope.allowedBranchIds, result.items);
        missing = sync.missing;
        if (sync.changed) {
            result = await callNearCart("GET", query);
        }
    }
    catch (error) {
        console.warn(`[shop-status] Could not send the NearCart listing for organization ${organizationId}`, error);
    }
    const items = filterToAllowedBranches(result.items, scope.allowedBranchIds);
    if (items.length === 0) {
        throw missing.length > 0 ? (0, nearcart_listing_service_1.listingMissingError)(missing) : ApiError_1.ApiError.notFound(NOT_LINKED_MESSAGE);
    }
    return {
        items: await withOrdersWhileClosed(organizationId, items),
        canUpdateAll: canUpdateAllListed(membershipBranchAccess, requestedBranchId),
    };
}
/** After the shop changed its details: customers should see them now, not when its Home is opened next. */
function sendDetailsToNearCart(organizationId) {
    if (!env_1.env.NEARCART_SERVICE_URL || !env_1.env.MARKETPLACE_INTERNAL_TOKEN)
        return;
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
async function getShopSetup(organizationId, membershipBranchAccess, requestedBranchId) {
    const branchFilter = (0, branchAccess_1.resolveBranchFilter)(membershipBranchAccess, requestedBranchId);
    const branches = await prisma_1.prisma.branch.findMany({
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
    if (branches.length === 0)
        return null;
    // One branch ready to be listed is enough to start selling; the others are the owner's choice.
    const gaps = branches.map((branch) => (0, nearcart_listing_service_1.listingGaps)(branch, branch.organization.phone));
    const missing = gaps.reduce((least, gap) => (gap.length < least.length ? gap : least));
    const priced = {
        organizationId,
        deletedAt: null,
        isActive: true,
        sellingPrice: { gte: LOWEST_SALE_PRICE },
        product: { deletedAt: null, status: client_1.ProductStatus.ACTIVE, shopOnly: false },
    };
    const [products, anyPriced, onSale] = await Promise.all([
        prisma_1.prisma.product.count({ where: { organizationId, deletedAt: null, status: client_1.ProductStatus.ACTIVE } }),
        prisma_1.prisma.productVariant.findFirst({ where: priced, select: { id: true } }),
        prisma_1.prisma.productVariant.findFirst({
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
function canUpdateAllListed(membershipBranchAccess, requestedBranchId) {
    if (requestedBranchId) {
        return true;
    }
    return resolveScope(membershipBranchAccess, undefined).allowedBranchIds === undefined;
}
/** One branch, or everything the caller may switch at once. Several-but-not-all is refused. */
function resolveUpdateBranch(membershipBranchAccess, requestedBranchId, action) {
    const scope = resolveScope(membershipBranchAccess, requestedBranchId);
    // NearCart's PATCH updates every shop matching (org, branch?) — a caller limited to several
    // branches can't be expressed as one such call, so they must say which branch they mean rather
    // than this silently flipping branches they have no access to.
    if (scope.allowedBranchIds) {
        const access = (0, branchAccess_1.normalizeBranchAccess)(membershipBranchAccess);
        throw ApiError_1.ApiError.badRequest(access.branchIds.length === 0 ? "You do not have access to any branch" : `Choose a branch to ${action}`);
    }
    return scope.branchId;
}
/** The change itself: what it was, the PATCH, and a line in the audit log per shop. */
async function patchShops(organizationId, actorUserId, branchId, path, body, audited) {
    // Snapshot for the audit trail's `before` — best-effort; the PATCH below is the real action.
    const before = await callNearCart("GET", { organizationId, branchId });
    if (before.status === 404 || before.items.length === 0) {
        throw ApiError_1.ApiError.notFound(NOT_LINKED_MESSAGE);
    }
    const result = await callNearCart("PATCH", {}, { organizationId, ...(branchId ? { branchId } : {}), ...body }, path);
    if (result.status === 404 || result.items.length === 0) {
        throw ApiError_1.ApiError.notFound(NOT_LINKED_MESSAGE);
    }
    // AuditAction has no dedicated value for this and adding one needs a DB migration — a plain
    // UPDATE on a "ShopTodayStatus" entity carries everything needed (who, open/closed, reason).
    // Never let a failed audit write undo/mask a change that already happened on NearCart.
    try {
        for (const item of result.items) {
            const previous = before.items.find((candidate) => candidate.shopId === item.shopId);
            await (0, audit_service_1.createAuditLog)(prisma_1.prisma, {
                organizationId,
                actorUserId,
                action: client_1.AuditAction.UPDATE,
                entityType: "ShopTodayStatus",
                entityId: item.shopId,
                before: previous ? audited(previous) : null,
                after: audited(item),
                meta: { shopName: item.name, branchId: branchId ?? null, source: "NEARCART_MARKETPLACE" },
            });
        }
    }
    catch (error) {
        console.warn("[shop-status] Failed to write audit log for shop today-status change", error);
    }
    return { items: await withOrdersWhileClosed(organizationId, result.items) };
}
const statusAudit = (item) => ({ todayStatus: item.todayStatus, todayStatusReason: item.todayStatusReason });
async function updateShopStatus(organizationId, actorUserId, membershipBranchAccess, input) {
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
async function updateShopSchedule(organizationId, actorUserId, membershipBranchAccess, { branchId: requestedBranchId, ...changes }) {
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
async function sayShopIsFixed(organizationId, membershipBranchAccess, branchId) {
    resolveScope(membershipBranchAccess, branchId);
    const { items } = await callNearCart("GET", { organizationId, branchId });
    const item = items.find((candidate) => candidate.inventoryBranchId === branchId);
    if (!item)
        throw ApiError_1.ApiError.notFound("This shop isn't on NearCart yet");
    if (item.approvalStatus !== "PENDING")
        throw ApiError_1.ApiError.conflict("NearCart isn't waiting for anything from this shop");
    const { missing } = await (0, nearcart_listing_service_1.syncNearCartListings)(organizationId, branchId, []);
    if (missing.length > 0)
        throw (0, nearcart_listing_service_1.listingMissingError)(missing);
    return { sent: true };
}
exports.NOT_ANSWERING_REASON = "The shop isn't answering orders right now";
/**
 * Closes a branch whose customers get no answer (the owner forgot to close, or the phone is off), so
 * the next customer doesn't wait ten minutes for nothing. Returns whether it closed anything.
 */
async function closeShopNotAnswering(organizationId, branchId) {
    const { items } = await callNearCart("GET", { organizationId, branchId });
    if (!items.some((item) => item.todayStatus === "OPEN"))
        return false;
    await patchShops(organizationId, null, branchId, TODAY_STATUS_PATH, { isOpen: false, reason: exports.NOT_ANSWERING_REASON }, statusAudit);
    return true;
}
