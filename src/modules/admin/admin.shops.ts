import { AuditAction, MembershipStatus, UserRole } from "@prisma/client";

import { prisma } from "../../config/prisma";
import { askNearCart } from "../../services/nearcart-client";
import { ApiError } from "../../utils/ApiError";
import { isUniqueConstraintError } from "../../utils/prismaErrors";
import { shopTitle, shopTitleSelect } from "../../utils/shopTitle";
import { createAuditLog } from "../audit/audit.service";
import { announceListingDecision } from "../marketplace/marketplace.service";
import { listingGaps, syncNearCartListings } from "../shop-status/nearcart-listing.service";

/** Shops live in two places: what customers see is in NearCart, the business itself is here. */

const SHOPS = "/api/internal/admin/shops";
const STORE = { type: { in: ["STORE" as const, "DARK_STORE" as const] }, deletedAt: null, isActive: true };

export interface AdminShop {
  id: string;
  name: string;
  state: "WAITING" | "FIXING" | "LIVE" | "HIDDEN" | "REJECTED";
  inventoryOrganizationId: string | null;
  inventoryBranchId: string | null;
  [field: string]: unknown;
}

export interface ShopEdit {
  name?: string;
  description?: string | null;
  category?: string;
  phone?: string;
  email?: string | null;
  addressLine1?: string;
  addressLine2?: string | null;
  area?: string | null;
  city?: string;
  pincode?: string;
  latitude?: number;
  longitude?: number;
  openingTime?: string | null;
  closingTime?: string | null;
  minimumOrderAmount?: number;
  serviceRadiusKm?: number | null;
  deliveryEnabled?: boolean;
  fssaiNumber?: string | null;
  gstin?: string | null;
}

/** The business of one shop. A listing without a branch stands for the whole organization. */
async function businessOf(organizationId: string | null, branchId: string | null) {
  if (!organizationId) return null;
  const organization = await prisma.organization.findUnique({
    where: { id: organizationId },
    include: {
      branches: { where: { deletedAt: null }, orderBy: { createdAt: "asc" }, include: { shopDrivers: { select: { id: true, fullName: true, phone: true, status: true } } } },
      memberships: {
        orderBy: { createdAt: "asc" },
        include: { user: { select: { id: true, fullName: true, email: true, isActive: true, emailVerified: true, lastLoginAt: true, createdAt: true } } },
      },
      industryConfigs: { include: { industry: { select: { name: true } } } },
      _count: { select: { products: true, salesOrders: true } },
    },
  });
  if (!organization) return null;
  const branch = organization.branches.find((candidate) => candidate.id === branchId) ?? organization.branches[0] ?? null;
  return {
    organization: {
      id: organization.id, name: organization.name, legalName: organization.legalName, phone: organization.phone, email: organization.email,
      status: organization.status, createdAt: organization.createdAt, closed: organization.deletedAt !== null,
      industries: organization.industryConfigs.map((config) => config.industry.name),
      productCount: organization._count.products, orderCount: organization._count.salesOrders, branchCount: organization.branches.length,
    },
    branch: branch && {
      id: branch.id, name: branch.name, type: branch.type, phone: branch.phone, email: branch.email,
      addressLine1: branch.addressLine1, addressLine2: branch.addressLine2, city: branch.city, state: branch.state, postalCode: branch.postalCode,
      latitude: branch.latitude, longitude: branch.longitude, upiId: branch.upiId, fssaiNumber: branch.fssaiNumber, gstin: branch.gstin,
      ownDriverPaysAtPickup: branch.ownDriverPaysAtPickup,
      photo: {
        url: branch.shopPhotoUrl, status: branch.shopPhotoVerificationStatus, clear: branch.shopPhotoClarityOk,
        nameRead: branch.shopPhotoNameDetected, nameMatches: branch.shopPhotoNameMatch, placeMatches: branch.shopPhotoPlaceLocationMatch,
        reasons: branch.shopPhotoVerificationReasons, checkedAt: branch.shopPhotoVerifiedAt,
      },
      drivers: branch.shopDrivers,
      missing: listingGaps(branch, organization.phone),
    },
    people: organization.memberships.map(({ user, role, status }) => ({ ...user, role, status })),
  };
}

export async function getAdminShop(shopId: string) {
  const shop = await askNearCart<AdminShop>(`${SHOPS}/${encodeURIComponent(shopId)}`);
  const [business, activity] = await Promise.all([businessOf(shop.inventoryOrganizationId, shop.inventoryBranchId), activityOf("Shop", shopId)]);
  return { shop, business, activity };
}

export async function activityOf(entityType: string, entityId: string) {
  return prisma.auditLog.findMany({
    where: { entityType, entityId, actorUser: { is: { platformRole: UserRole.SUPER_ADMIN } } },
    orderBy: { createdAt: "desc" },
    take: 20,
    select: { id: true, action: true, before: true, after: true, meta: true, createdAt: true, actorUser: { select: { fullName: true } } },
  });
}

const changed = <T extends object>(before: Record<string, unknown>, edit: T) =>
  Object.fromEntries(Object.entries(edit).filter(([key, value]) => value !== undefined && (before[key] ?? null) !== (value ?? null))) as Partial<T>;

/** The shop's own copy first: its Partner app sends that to NearCart, and would put the old details back. */
export async function updateAdminShop(adminId: string, shopId: string, edit: ShopEdit) {
  const before = await askNearCart<AdminShop>(`${SHOPS}/${encodeURIComponent(shopId)}`);
  const { inventoryOrganizationId: organizationId, inventoryBranchId: branchId } = before;
  const next = changed(before, edit);
  if (Object.keys(next).length === 0) return getAdminShop(shopId);

  if (organizationId && branchId) {
    const branch = await prisma.branch.findFirst({ where: { id: branchId, organizationId, deletedAt: null } });
    if (branch) {
      const isOnlyStore = (await prisma.branch.count({ where: { organizationId, ...STORE } })) <= 1;
      await prisma.$transaction([
        ...(next.name && isOnlyStore ? [prisma.organization.update({ where: { id: organizationId }, data: { name: next.name } })] : []),
        prisma.branch.update({
          where: { id: branchId },
          data: {
            ...(next.name && !isOnlyStore ? { name: next.name } : {}),
            ...(next.phone === undefined ? {} : { phone: next.phone }),
            ...(next.email === undefined ? {} : { email: next.email }),
            ...(next.addressLine1 === undefined ? {} : { addressLine1: next.addressLine1 }),
            ...(next.addressLine2 === undefined ? {} : { addressLine2: next.addressLine2 }),
            ...(next.city === undefined ? {} : { city: next.city }),
            ...(next.pincode === undefined ? {} : { postalCode: next.pincode }),
            ...(next.latitude === undefined ? {} : { latitude: next.latitude }),
            ...(next.longitude === undefined ? {} : { longitude: next.longitude }),
            ...(next.fssaiNumber === undefined ? {} : { fssaiNumber: next.fssaiNumber }),
            ...(next.gstin === undefined ? {} : { gstin: next.gstin }),
          },
        }),
      ]);
      if (next.name && !isOnlyStore) {
        next.name = shopTitle(await prisma.branch.findUniqueOrThrow({ where: { id: branchId }, select: shopTitleSelect }));
      }
    }
  }
  await askNearCart(`${SHOPS}/${encodeURIComponent(shopId)}`, { method: "PATCH", body: next });
  await createAuditLog(prisma, {
    actorUserId: adminId, organizationId, action: AuditAction.UPDATE, entityType: "Shop", entityId: shopId,
    before: Object.fromEntries(Object.keys(next).map((key) => [key, before[key] ?? null])), after: next,
    meta: { summary: `Changed details of ${before.name}` },
  });
  if (organizationId && branchId) tellShop(organizationId, branchId, "CHANGED", Object.keys(next).map((key) => LABELS[key] ?? key).join(", "));
  return getAdminShop(shopId);
}

const LABELS: Record<string, string> = {
  addressLine1: "address", addressLine2: "address", pincode: "pincode", latitude: "place on the map", longitude: "place on the map",
  openingTime: "opening time", closingTime: "closing time", minimumOrderAmount: "smallest order", serviceRadiusKm: "delivery distance",
  deliveryEnabled: "delivery", fssaiNumber: "FSSAI number", gstin: "GSTIN",
};

type ShopNews = Parameters<typeof announceListingDecision>[1]["decision"];

/** The decision stands whether or not the shop could be told. */
function tellShop(organizationId: string, branchId: string, decision: ShopNews, reason?: string) {
  void announceListingDecision(organizationId, { branchId, decision, ...(reason ? { reason: [...new Set(reason.split(", "))].join(", ") } : {}) }).catch((error: unknown) =>
    console.warn(`[admin] Could not tell shop ${branchId} about ${decision}`, error),
  );
}

export type ShopDecision = "APPROVE" | "ASK_FIX" | "REJECT" | "HIDE" | "SHOW";
const NEWS: Record<ShopDecision, [ShopNews, string]> = {
  APPROVE: ["APPROVED", "Approved"], ASK_FIX: ["ASK_FIX", "Asked for a fix:"], REJECT: ["REJECTED", "Turned down"], HIDE: ["HIDDEN", "Hid"], SHOW: ["SHOWN", "Showed again"],
};

export async function decideAdminShop(adminId: string, shopId: string, decision: ShopDecision, reason?: string) {
  if (decision !== "REJECT" && decision !== "HIDE") {
    const { inventoryOrganizationId } = await askNearCart<AdminShop>(`${SHOPS}/${encodeURIComponent(shopId)}`);
    const organization = inventoryOrganizationId ? await prisma.organization.findUnique({ where: { id: inventoryOrganizationId }, select: { deletedAt: true } }) : null;
    if (organization?.deletedAt) throw ApiError.conflict("The owner deleted this shop's account, so nobody would answer its orders.");
  }
  const { shop, before } = await askNearCart<{ shop: AdminShop; before: { approvalStatus: string; isActive: boolean } }>(
    `${SHOPS}/${encodeURIComponent(shopId)}/decision`,
    { method: "POST", body: { decision, ...(reason ? { reason } : {}) } },
  );
  const [news, verb] = NEWS[decision];
  await createAuditLog(prisma, {
    actorUserId: adminId, organizationId: shop.inventoryOrganizationId, action: AuditAction.UPDATE, entityType: "Shop", entityId: shopId,
    before, after: { state: shop.state }, meta: { summary: `${verb} ${shop.name}`, reason },
  });
  const sameAsBefore = (decision === "APPROVE" && before.approvalStatus === "APPROVED") || (decision === "SHOW" && before.isActive);
  if (!sameAsBefore && shop.inventoryOrganizationId && shop.inventoryBranchId) tellShop(shop.inventoryOrganizationId, shop.inventoryBranchId, news, reason);
  return getAdminShop(shopId);
}

export async function decideAdminShopDetails(adminId: string, shopId: string, approve: boolean) {
  const { shop } = await askNearCart<{ shop: AdminShop }>(`${SHOPS}/${encodeURIComponent(shopId)}/details-decision`, { method: "POST", body: { approve } });
  await createAuditLog(prisma, {
    actorUserId: adminId, organizationId: shop.inventoryOrganizationId, action: AuditAction.UPDATE, entityType: "Shop", entityId: shopId,
    after: { approve }, meta: { summary: `${approve ? "Agreed to" : "Said no to"} the new details of ${shop.name}` },
  });
  if (shop.inventoryOrganizationId && shop.inventoryBranchId) tellShop(shop.inventoryOrganizationId, shop.inventoryBranchId, approve ? "DETAILS_APPROVED" : "DETAILS_REJECTED");
  return getAdminShop(shopId);
}

/** Shops that signed up in the Partner app and aren't in NearCart yet, with what they still have to fill in. */
export async function listUnfinishedShops() {
  const [branches, { items: linked }] = await Promise.all([
    prisma.branch.findMany({
      where: { ...STORE, organization: { status: "ACTIVE", deletedAt: null } },
      orderBy: { createdAt: "desc" },
      include: {
        organization: {
          select: { id: true, name: true, phone: true, memberships: { where: { role: UserRole.ORG_ADMIN }, orderBy: { createdAt: "asc" }, take: 1, include: { user: { select: { fullName: true, email: true, emailVerified: true, lastLoginAt: true } } } } },
        },
      },
    }),
    askNearCart<{ items: Array<{ organizationId: string; branchId: string | null }> }>("/api/internal/admin/linked-shops"),
  ]);
  const isLinked = (organizationId: string, branchId: string) =>
    linked.some((shop) => shop.organizationId === organizationId && (shop.branchId === null || shop.branchId === branchId));
  return branches
    .filter((branch) => !isLinked(branch.organizationId, branch.id))
    .map((branch) => ({
      branchId: branch.id, organizationId: branch.organizationId, name: shopTitle(branch), city: branch.city, createdAt: branch.createdAt,
      phone: branch.phone ?? branch.organization.phone, photoUrl: branch.shopPhotoUrl,
      owner: branch.organization.memberships[0]?.user ?? null, missing: listingGaps(branch, branch.organization.phone),
    }));
}

/** Its owner filled in everything but never opened the app again. */
export async function listShopNow(adminId: string, branchId: string) {
  const branch = await prisma.branch.findFirst({ where: { id: branchId, ...STORE }, select: { organizationId: true, ...shopTitleSelect } });
  if (!branch) throw ApiError.notFound("Shop not found");
  const { missing } = await syncNearCartListings(branch.organizationId, branchId, []);
  if (missing.length) throw ApiError.conflict(`This shop still needs: ${missing.join(", ")}`);
  await createAuditLog(prisma, { actorUserId: adminId, organizationId: branch.organizationId, action: AuditAction.CREATE, entityType: "Branch", entityId: branchId, meta: { summary: `Put ${shopTitle(branch)} on the waiting list` } });
  return { listed: true };
}

/** Somebody who works in a shop: name, login email, and whether they can log in at all. */
export async function updateShopPerson(adminId: string, userId: string, edit: { fullName?: string; email?: string; isActive?: boolean }) {
  const user = await prisma.user.findUnique({ where: { id: userId }, include: { memberships: { where: { status: MembershipStatus.ACTIVE }, select: { organizationId: true } } } });
  if (!user) throw ApiError.notFound("Person not found");
  if (user.platformRole === UserRole.SUPER_ADMIN) throw ApiError.forbidden("This is a NearCart admin account. It can't be changed here.");
  const next = changed(user as unknown as Record<string, unknown>, { ...edit, ...(edit.email ? { email: edit.email.toLowerCase() } : {}) });
  if (Object.keys(next).length === 0) return { id: user.id };
  try {
    await prisma.user.update({ where: { id: userId }, data: next });
  } catch (error) {
    if (isUniqueConstraintError(error)) throw ApiError.conflict("Another account uses this email address.");
    throw error;
  }
  // Locked out from the next request on; the phone must also stop showing the shop's orders.
  if (next.isActive === false) await prisma.deviceToken.deleteMany({ where: { ownerType: "USER", ownerId: userId } });
  await createAuditLog(prisma, {
    actorUserId: adminId, organizationId: user.memberships[0]?.organizationId, action: AuditAction.UPDATE, entityType: "User", entityId: userId,
    before: { fullName: user.fullName, email: user.email, isActive: user.isActive }, after: next,
    meta: { summary: next.isActive === false ? `Blocked ${user.fullName}` : next.isActive ? `Unblocked ${user.fullName}` : `Changed the account of ${user.fullName}` },
  });
  return { id: user.id };
}
