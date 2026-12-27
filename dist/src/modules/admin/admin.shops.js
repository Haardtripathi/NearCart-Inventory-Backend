"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.getAdminShop = getAdminShop;
exports.activityOf = activityOf;
exports.updateAdminShop = updateAdminShop;
exports.decideAdminShop = decideAdminShop;
exports.decideAdminShopDetails = decideAdminShopDetails;
exports.listUnfinishedShops = listUnfinishedShops;
exports.listShopNow = listShopNow;
exports.updateShopPerson = updateShopPerson;
const client_1 = require("@prisma/client");
const prisma_1 = require("../../config/prisma");
const nearcart_client_1 = require("../../services/nearcart-client");
const ApiError_1 = require("../../utils/ApiError");
const prismaErrors_1 = require("../../utils/prismaErrors");
const shopTitle_1 = require("../../utils/shopTitle");
const audit_service_1 = require("../audit/audit.service");
const marketplace_service_1 = require("../marketplace/marketplace.service");
const nearcart_listing_service_1 = require("../shop-status/nearcart-listing.service");
/** Shops live in two places: what customers see is in NearCart, the business itself is here. */
const SHOPS = "/api/internal/admin/shops";
const STORE = { type: { in: ["STORE", "DARK_STORE"] }, deletedAt: null, isActive: true };
/** The business of one shop. A listing without a branch stands for the whole organization. */
async function businessOf(organizationId, branchId) {
    if (!organizationId)
        return null;
    const organization = await prisma_1.prisma.organization.findUnique({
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
    if (!organization)
        return null;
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
            missing: (0, nearcart_listing_service_1.listingGaps)(branch, organization.phone),
        },
        people: organization.memberships.map(({ user, role, status }) => ({ ...user, role, status })),
    };
}
async function getAdminShop(shopId) {
    const shop = await (0, nearcart_client_1.askNearCart)(`${SHOPS}/${encodeURIComponent(shopId)}`);
    const [business, activity] = await Promise.all([businessOf(shop.inventoryOrganizationId, shop.inventoryBranchId), activityOf("Shop", shopId)]);
    return { shop, business, activity };
}
async function activityOf(entityType, entityId) {
    return prisma_1.prisma.auditLog.findMany({
        where: { entityType, entityId, actorUser: { is: { platformRole: client_1.UserRole.SUPER_ADMIN } } },
        orderBy: { createdAt: "desc" },
        take: 20,
        select: { id: true, action: true, before: true, after: true, meta: true, createdAt: true, actorUser: { select: { fullName: true } } },
    });
}
const changed = (before, edit) => Object.fromEntries(Object.entries(edit).filter(([key, value]) => value !== undefined && (before[key] ?? null) !== (value ?? null)));
/** The shop's own copy first: its Partner app sends that to NearCart, and would put the old details back. */
async function updateAdminShop(adminId, shopId, edit) {
    const before = await (0, nearcart_client_1.askNearCart)(`${SHOPS}/${encodeURIComponent(shopId)}`);
    const { inventoryOrganizationId: organizationId, inventoryBranchId: branchId } = before;
    const next = changed(before, edit);
    if (Object.keys(next).length === 0)
        return getAdminShop(shopId);
    if (organizationId && branchId) {
        const branch = await prisma_1.prisma.branch.findFirst({ where: { id: branchId, organizationId, deletedAt: null } });
        if (branch) {
            const isOnlyStore = (await prisma_1.prisma.branch.count({ where: { organizationId, ...STORE } })) <= 1;
            await prisma_1.prisma.$transaction([
                ...(next.name && isOnlyStore ? [prisma_1.prisma.organization.update({ where: { id: organizationId }, data: { name: next.name } })] : []),
                prisma_1.prisma.branch.update({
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
                next.name = (0, shopTitle_1.shopTitle)(await prisma_1.prisma.branch.findUniqueOrThrow({ where: { id: branchId }, select: shopTitle_1.shopTitleSelect }));
            }
        }
    }
    await (0, nearcart_client_1.askNearCart)(`${SHOPS}/${encodeURIComponent(shopId)}`, { method: "PATCH", body: next });
    await (0, audit_service_1.createAuditLog)(prisma_1.prisma, {
        actorUserId: adminId, organizationId, action: client_1.AuditAction.UPDATE, entityType: "Shop", entityId: shopId,
        before: Object.fromEntries(Object.keys(next).map((key) => [key, before[key] ?? null])), after: next,
        meta: { summary: `Changed details of ${before.name}` },
    });
    if (organizationId && branchId)
        tellShop(organizationId, branchId, "CHANGED", Object.keys(next).map((key) => LABELS[key] ?? key).join(", "));
    return getAdminShop(shopId);
}
const LABELS = {
    addressLine1: "address", addressLine2: "address", pincode: "pincode", latitude: "place on the map", longitude: "place on the map",
    openingTime: "opening time", closingTime: "closing time", minimumOrderAmount: "smallest order", serviceRadiusKm: "delivery distance",
    deliveryEnabled: "delivery", fssaiNumber: "FSSAI number", gstin: "GSTIN",
};
/** The decision stands whether or not the shop could be told. */
function tellShop(organizationId, branchId, decision, reason) {
    void (0, marketplace_service_1.announceListingDecision)(organizationId, { branchId, decision, ...(reason ? { reason: [...new Set(reason.split(", "))].join(", ") } : {}) }).catch((error) => console.warn(`[admin] Could not tell shop ${branchId} about ${decision}`, error));
}
const NEWS = {
    APPROVE: ["APPROVED", "Approved"], ASK_FIX: ["ASK_FIX", "Asked for a fix:"], REJECT: ["REJECTED", "Turned down"], HIDE: ["HIDDEN", "Hid"], SHOW: ["SHOWN", "Showed again"],
};
async function decideAdminShop(adminId, shopId, decision, reason) {
    if (decision !== "REJECT" && decision !== "HIDE") {
        const { inventoryOrganizationId } = await (0, nearcart_client_1.askNearCart)(`${SHOPS}/${encodeURIComponent(shopId)}`);
        const organization = inventoryOrganizationId ? await prisma_1.prisma.organization.findUnique({ where: { id: inventoryOrganizationId }, select: { deletedAt: true } }) : null;
        if (organization?.deletedAt)
            throw ApiError_1.ApiError.conflict("The owner deleted this shop's account, so nobody would answer its orders.");
    }
    const { shop, before } = await (0, nearcart_client_1.askNearCart)(`${SHOPS}/${encodeURIComponent(shopId)}/decision`, { method: "POST", body: { decision, ...(reason ? { reason } : {}) } });
    const [news, verb] = NEWS[decision];
    await (0, audit_service_1.createAuditLog)(prisma_1.prisma, {
        actorUserId: adminId, organizationId: shop.inventoryOrganizationId, action: client_1.AuditAction.UPDATE, entityType: "Shop", entityId: shopId,
        before, after: { state: shop.state }, meta: { summary: `${verb} ${shop.name}`, reason },
    });
    const sameAsBefore = (decision === "APPROVE" && before.approvalStatus === "APPROVED") || (decision === "SHOW" && before.isActive);
    if (!sameAsBefore && shop.inventoryOrganizationId && shop.inventoryBranchId)
        tellShop(shop.inventoryOrganizationId, shop.inventoryBranchId, news, reason);
    return getAdminShop(shopId);
}
async function decideAdminShopDetails(adminId, shopId, approve) {
    const { shop } = await (0, nearcart_client_1.askNearCart)(`${SHOPS}/${encodeURIComponent(shopId)}/details-decision`, { method: "POST", body: { approve } });
    await (0, audit_service_1.createAuditLog)(prisma_1.prisma, {
        actorUserId: adminId, organizationId: shop.inventoryOrganizationId, action: client_1.AuditAction.UPDATE, entityType: "Shop", entityId: shopId,
        after: { approve }, meta: { summary: `${approve ? "Agreed to" : "Said no to"} the new details of ${shop.name}` },
    });
    if (shop.inventoryOrganizationId && shop.inventoryBranchId)
        tellShop(shop.inventoryOrganizationId, shop.inventoryBranchId, approve ? "DETAILS_APPROVED" : "DETAILS_REJECTED");
    return getAdminShop(shopId);
}
/** Shops that signed up in the Partner app and aren't in NearCart yet, with what they still have to fill in. */
async function listUnfinishedShops() {
    const [branches, { items: linked }] = await Promise.all([
        prisma_1.prisma.branch.findMany({
            where: { ...STORE, organization: { status: "ACTIVE", deletedAt: null } },
            orderBy: { createdAt: "desc" },
            include: {
                organization: {
                    select: { id: true, name: true, phone: true, memberships: { where: { role: client_1.UserRole.ORG_ADMIN }, orderBy: { createdAt: "asc" }, take: 1, include: { user: { select: { fullName: true, email: true, emailVerified: true, lastLoginAt: true } } } } },
                },
            },
        }),
        (0, nearcart_client_1.askNearCart)("/api/internal/admin/linked-shops"),
    ]);
    const isLinked = (organizationId, branchId) => linked.some((shop) => shop.organizationId === organizationId && (shop.branchId === null || shop.branchId === branchId));
    return branches
        .filter((branch) => !isLinked(branch.organizationId, branch.id))
        .map((branch) => ({
        branchId: branch.id, organizationId: branch.organizationId, name: (0, shopTitle_1.shopTitle)(branch), city: branch.city, createdAt: branch.createdAt,
        phone: branch.phone ?? branch.organization.phone, photoUrl: branch.shopPhotoUrl,
        owner: branch.organization.memberships[0]?.user ?? null, missing: (0, nearcart_listing_service_1.listingGaps)(branch, branch.organization.phone),
    }));
}
/** Its owner filled in everything but never opened the app again. */
async function listShopNow(adminId, branchId) {
    const branch = await prisma_1.prisma.branch.findFirst({ where: { id: branchId, ...STORE }, select: { organizationId: true, ...shopTitle_1.shopTitleSelect } });
    if (!branch)
        throw ApiError_1.ApiError.notFound("Shop not found");
    const { missing } = await (0, nearcart_listing_service_1.syncNearCartListings)(branch.organizationId, branchId, []);
    if (missing.length)
        throw ApiError_1.ApiError.conflict(`This shop still needs: ${missing.join(", ")}`);
    await (0, audit_service_1.createAuditLog)(prisma_1.prisma, { actorUserId: adminId, organizationId: branch.organizationId, action: client_1.AuditAction.CREATE, entityType: "Branch", entityId: branchId, meta: { summary: `Put ${(0, shopTitle_1.shopTitle)(branch)} on the waiting list` } });
    return { listed: true };
}
/** Somebody who works in a shop: name, login email, and whether they can log in at all. */
async function updateShopPerson(adminId, userId, edit) {
    const user = await prisma_1.prisma.user.findUnique({ where: { id: userId }, include: { memberships: { where: { status: client_1.MembershipStatus.ACTIVE }, select: { organizationId: true } } } });
    if (!user)
        throw ApiError_1.ApiError.notFound("Person not found");
    if (user.platformRole === client_1.UserRole.SUPER_ADMIN)
        throw ApiError_1.ApiError.forbidden("This is a NearCart admin account. It can't be changed here.");
    const next = changed(user, { ...edit, ...(edit.email ? { email: edit.email.toLowerCase() } : {}) });
    if (Object.keys(next).length === 0)
        return { id: user.id };
    try {
        await prisma_1.prisma.user.update({ where: { id: userId }, data: next });
    }
    catch (error) {
        if ((0, prismaErrors_1.isUniqueConstraintError)(error))
            throw ApiError_1.ApiError.conflict("Another account uses this email address.");
        throw error;
    }
    // Locked out from the next request on; the phone must also stop showing the shop's orders.
    if (next.isActive === false)
        await prisma_1.prisma.deviceToken.deleteMany({ where: { ownerType: "USER", ownerId: userId } });
    await (0, audit_service_1.createAuditLog)(prisma_1.prisma, {
        actorUserId: adminId, organizationId: user.memberships[0]?.organizationId, action: client_1.AuditAction.UPDATE, entityType: "User", entityId: userId,
        before: { fullName: user.fullName, email: user.email, isActive: user.isActive }, after: next,
        meta: { summary: next.isActive === false ? `Blocked ${user.fullName}` : next.isActive ? `Unblocked ${user.fullName}` : `Changed the account of ${user.fullName}` },
    });
    return { id: user.id };
}
