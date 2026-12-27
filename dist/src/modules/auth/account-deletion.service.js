"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.previewAccountDeletion = previewAccountDeletion;
exports.deleteUserAccount = deleteUserAccount;
const node_crypto_1 = require("node:crypto");
const client_1 = require("@prisma/client");
const bcrypt_1 = __importDefault(require("bcrypt"));
const env_1 = require("../../config/env");
const prisma_1 = require("../../config/prisma");
const nearcart_client_1 = require("../../services/nearcart-client");
const push_notification_service_1 = require("../../services/push-notification.service");
const ApiError_1 = require("../../utils/ApiError");
const app_feedback_service_1 = require("../app-feedback/app-feedback.service");
const audit_service_1 = require("../audit/audit.service");
const goods_payments_rules_1 = require("../goods-payments/goods-payments.rules");
const uploads_service_1 = require("../uploads/uploads.service");
/**
 * "Delete my account" in the Partner app (Google Play asks for it in the app). A helper only
 * leaves. When the only owner goes, the shop closes for good: customers no longer see it and its
 * staff lose access. Orders and payments stay for the accounts of customers and drivers, without
 * the names and numbers of the people who worked there.
 */
const RUNNING = [client_1.SalesOrderStatus.PENDING, client_1.SalesOrderStatus.CONFIRMED, client_1.SalesOrderStatus.READY, client_1.SalesOrderStatus.OUT_FOR_DELIVERY];
const CLOSED_PATH = "/api/internal/shops/closed";
const INTERACTIVE_TRANSACTION_OPTIONS = { maxWait: 10_000, timeout: 30_000 };
/** The shops where this person is the only owner left. */
async function shopsThatClose(userId) {
    const owned = await prisma_1.prisma.organizationMembership.findMany({
        where: { userId, role: client_1.UserRole.ORG_ADMIN, status: client_1.MembershipStatus.ACTIVE, organization: { deletedAt: null } },
        select: {
            organization: {
                select: {
                    id: true,
                    name: true,
                    memberships: {
                        where: {
                            userId: { not: userId },
                            role: client_1.UserRole.ORG_ADMIN,
                            status: client_1.MembershipStatus.ACTIVE,
                            // The NearCart admin may hold a row in the shop, but does not run it.
                            user: { isActive: true, platformRole: null },
                        },
                        select: { id: true },
                        take: 1,
                    },
                },
            },
        },
    });
    return owned.map(({ organization }) => organization).filter((organization) => organization.memberships.length === 0);
}
async function assertNothingOpen(shop) {
    const [orders, payments, reports] = await Promise.all([
        prisma_1.prisma.salesOrder.count({ where: { organizationId: shop.id, status: { in: RUNNING } } }),
        prisma_1.prisma.goodsPayment.count({
            where: {
                organizationId: shop.id,
                OR: [
                    { refundStatus: { in: goods_payments_rules_1.OPEN_REFUND_STATUSES } },
                    { refundStatus: null, status: { in: [client_1.GoodsPaymentStatus.PAID, client_1.GoodsPaymentStatus.NOT_RECEIVED] }, resolution: null },
                ],
            },
        }),
        prisma_1.prisma.orderCase.count({ where: { organizationId: shop.id, status: { not: client_1.OrderCaseStatus.CLOSED } } }),
    ]);
    if (orders) {
        throw ApiError_1.ApiError.conflict(`${shop.name} still has ${orders === 1 ? "an open order" : `${orders} open orders`}. Finish or cancel ${orders === 1 ? "it" : "them"} first.`, { code: "ORDERS_OPEN" });
    }
    if (payments)
        throw ApiError_1.ApiError.conflict(`${shop.name} still has an open payment with a driver. Close it first, under Money with drivers.`, { code: "SHOP_PAYMENT_OPEN" });
    if (reports)
        throw ApiError_1.ApiError.conflict(`A customer's report about ${shop.name} is still open. Answer it first, under Complaints.`, { code: "REPORT_OPEN" });
}
/** What the app says before anything happens. */
async function previewAccountDeletion(userId) {
    return { closes: (await shopsThatClose(userId)).map((shop) => shop.name) };
}
/** HIDDEN = no new orders from now on. OPEN takes that back. GONE = the shop's contact details go too. */
async function tellNearCart(organizationId, state) {
    if (!env_1.env.NEARCART_SERVICE_URL || !env_1.env.MARKETPLACE_INTERNAL_TOKEN)
        return;
    await (0, nearcart_client_1.askNearCart)(CLOSED_PATH, { method: "PUT", body: { organizationId, state } });
}
async function deleteUserAccount(userId, password) {
    const user = await prisma_1.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { passwordHash: true, platformRole: true, email: true } });
    // Not 401: the apps read that as "signed out".
    if (!user.passwordHash || !(await bcrypt_1.default.compare(password, user.passwordHash)))
        throw ApiError_1.ApiError.forbidden("That password is not right.");
    if (user.platformRole)
        throw ApiError_1.ApiError.forbidden("NearCart's own accounts can't be deleted here.");
    const shops = await shopsThatClose(userId);
    for (const shop of shops)
        await assertNothingOpen(shop);
    const shopIds = shops.map((shop) => shop.id);
    const inShops = { organizationId: { in: shopIds } };
    const hidden = [];
    let photos = [];
    let driverTokens = [];
    try {
        // First, so that no customer orders in between.
        for (const id of shopIds) {
            await tellNearCart(id, "HIDDEN");
            hidden.push(id);
        }
        const passwordHash = await bcrypt_1.default.hash((0, node_crypto_1.randomUUID)(), 12);
        await prisma_1.prisma.$transaction(async (tx) => {
            if (shopIds.length > 0) {
                // One may have come in just before the shop was hidden.
                if (await tx.salesOrder.count({ where: { ...inShops, status: { in: RUNNING } } })) {
                    throw ApiError_1.ApiError.conflict("A new order came in just now. Finish or cancel it first.", { code: "ORDERS_OPEN" });
                }
                const drivers = await tx.driver.findMany({ where: { shopBranch: inShops }, select: { id: true } });
                driverTokens = (await tx.deviceToken.findMany({ where: { ownerType: "DRIVER", ownerId: { in: drivers.map((driver) => driver.id) } }, select: { expoPushToken: true } })).map((row) => row.expoPushToken);
                photos = (await tx.branch.findMany({ where: { ...inShops, shopPhotoUrl: { not: null } }, select: { shopPhotoUrl: true } })).map((branch) => branch.shopPhotoUrl);
                await tx.driver.updateMany({ where: { shopBranch: inShops }, data: { shopBranchId: null, shopJoinedAt: null } });
                await tx.organization.updateMany({ where: { id: { in: shopIds } }, data: { status: client_1.OrganizationStatus.INACTIVE, deletedAt: new Date(), phone: null, email: null } });
                await tx.branch.updateMany({ where: inShops, data: { isActive: false, phone: null, email: null, upiId: null, shopPhotoUrl: null } });
                // The shop's address books: people who never had a say in this.
                await tx.customer.updateMany({ where: inShops, data: { name: "Customer", phone: null, email: null, address: client_1.Prisma.DbNull, notes: null } });
                await tx.supplier.updateMany({ where: inShops, data: { phone: null, email: null, address: client_1.Prisma.DbNull, notes: null } });
                await tx.blockedCustomer.deleteMany({ where: inShops });
                await tx.notificationLog.deleteMany({ where: inShops });
                await tx.organizationMembership.updateMany({ where: inShops, data: { status: client_1.MembershipStatus.SUSPENDED } });
            }
            const memberships = await tx.organizationMembership.findMany({ where: { userId }, select: { id: true } });
            await tx.organizationMembership.updateMany({ where: { userId }, data: { status: client_1.MembershipStatus.SUSPENDED } });
            await tx.userActionToken.deleteMany({ where: { userId } });
            await tx.deviceToken.deleteMany({ where: { ownerType: "USER", ownerId: userId } });
            await (0, app_feedback_service_1.deleteFeedbackOf)(tx, "SHOP", userId);
            await tx.user.update({
                where: { id: userId },
                data: { fullName: "Deleted user", email: `deleted-${userId}@deleted.nearcart.local`, passwordHash, isActive: false, emailVerified: false, passwordChangedAt: new Date() },
            });
            // These rows hold a copy of the name and e-mail address.
            await tx.auditLog.updateMany({
                where: { entityId: { in: [userId, ...memberships.map((membership) => membership.id)] }, entityType: { in: ["User", "OrganizationMembership"] } },
                data: { before: client_1.Prisma.DbNull, after: client_1.Prisma.DbNull, meta: client_1.Prisma.DbNull },
            });
            await (0, audit_service_1.createAuditLog)(tx, { actorUserId: userId, action: client_1.AuditAction.DELETE, entityType: "User", entityId: userId, meta: { deletedBy: "SELF", closedOrganizations: shopIds } });
        }, INTERACTIVE_TRANSACTION_OPTIONS);
    }
    catch (error) {
        for (const id of hidden) {
            await tellNearCart(id, "OPEN").catch((failure) => console.error(`[account-deletion] Shop ${id} stays hidden on NearCart although nothing was deleted`, failure));
        }
        throw error;
    }
    // From here on the account is gone; a server that is away must not say otherwise.
    for (const id of shopIds) {
        await tellNearCart(id, "GONE").catch((error) => console.warn(`[account-deletion] NearCart still has the contact details of closed shop ${id}`, error));
    }
    for (const url of photos) {
        if (!(await (0, uploads_service_1.deleteCloudinaryImage)(url).catch(() => false)))
            console.warn(`[account-deletion] A photo of a closed shop is still stored: ${url}`);
    }
    void (0, app_feedback_service_1.clearDiscardedPhotos)();
    if (driverTokens.length > 0) {
        void (0, push_notification_service_1.sendPushToTokens)({ tokens: driverTokens, title: "Your shop left NearCart", body: "You now get orders from all shops near you.", data: { type: "SHOP_CLOSED" } });
    }
    return { closed: shops.map((shop) => shop.name) };
}
