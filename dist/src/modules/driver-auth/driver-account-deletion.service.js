"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.DELETED_DRIVER_PHONE_PREFIX = void 0;
exports.deleteDriverAccount = deleteDriverAccount;
const node_crypto_1 = require("node:crypto");
const client_1 = require("@prisma/client");
const bcrypt_1 = __importDefault(require("bcrypt"));
const prisma_1 = require("../../config/prisma");
const ApiError_1 = require("../../utils/ApiError");
const app_feedback_service_1 = require("../app-feedback/app-feedback.service");
const audit_service_1 = require("../audit/audit.service");
const driver_weeks_service_1 = require("../goods-payments/driver-weeks.service");
const goods_payments_rules_1 = require("../goods-payments/goods-payments.rules");
const uploads_service_1 = require("../uploads/uploads.service");
/** What a deleted driver's phone starts with; the column is required and unique. */
exports.DELETED_DRIVER_PHONE_PREFIX = "deleted-";
// These log rows hold a copy of the name, phone, email or licence.
const PERSONAL_LOG_ACTIONS = [
    client_1.AuditAction.DRIVER_REGISTER, client_1.AuditAction.DRIVER_VERIFY, client_1.AuditAction.DRIVER_SUSPEND, client_1.AuditAction.DRIVER_EMAIL_VERIFY,
    client_1.AuditAction.DRIVER_VEHICLE_VERIFY, client_1.AuditAction.DRIVER_LICENSE_VERIFY,
];
const inHand = { status: { in: [client_1.SalesOrderStatus.READY, client_1.SalesOrderStatus.OUT_FOR_DELIVERY] } };
async function assertNothingOpen(driverId) {
    const [orders, openPayments, summary] = await Promise.all([
        prisma_1.prisma.salesOrder.count({ where: { assignedDriverId: driverId, ...inHand } }),
        prisma_1.prisma.goodsPayment.count({
            where: {
                driverId,
                OR: [
                    { refundStatus: { in: goods_payments_rules_1.OPEN_REFUND_STATUSES } },
                    { refundStatus: null, status: { in: [client_1.GoodsPaymentStatus.DUE, client_1.GoodsPaymentStatus.PAID] }, resolution: null },
                    { refundStatus: null, status: client_1.GoodsPaymentStatus.NOT_RECEIVED, resolution: null },
                ],
            },
        }),
        (0, driver_weeks_service_1.getDriverCashSummary)(driverId),
    ]);
    if (orders)
        throw ApiError_1.ApiError.conflict("You have an order right now. Finish it first, then delete your account.", { code: "ORDER_IN_HAND" });
    if (openPayments) {
        throw ApiError_1.ApiError.conflict("A payment between you and a shop is still open. Close it first, then delete your account.", { code: "SHOP_PAYMENT_OPEN" });
    }
    const unsettled = [summary.week, ...summary.previousWeeks].find((week) => !week.settledAt && week.balance !== 0);
    if (unsettled) {
        const amount = `₹${Math.abs(unsettled.balance)}`;
        throw ApiError_1.ApiError.conflict(`${unsettled.balance > 0 ? `NearCart still owes you ${amount}` : `You still owe NearCart ${amount}`}. You can delete your account once that week is settled.`, { code: "WEEK_NOT_SETTLED" });
    }
}
/**
 * The driver deletes their own account (Google Play asks for this in the app). Name, phone, email,
 * vehicle, licence and both photos go; the row stays, because deliveries and payments point to it.
 */
async function deleteDriverAccount(driverId, password) {
    const driver = await prisma_1.prisma.driver.findUniqueOrThrow({
        where: { id: driverId },
        select: { passwordHash: true, vehiclePhotoUrl: true, licensePhotoUrl: true },
    });
    // Not 401: the app reads that as "signed out".
    if (!(await bcrypt_1.default.compare(password, driver.passwordHash)))
        throw ApiError_1.ApiError.forbidden("That password is not right.");
    await assertNothingOpen(driverId);
    const passwordHash = await bcrypt_1.default.hash((0, node_crypto_1.randomUUID)(), 12);
    await prisma_1.prisma.$transaction(async (tx) => {
        // An order may have come in since the check above.
        const { count } = await tx.driver.updateMany({
            where: { id: driverId, assignedOrders: { none: inHand } },
            data: {
                fullName: "Deleted driver", phone: `${exports.DELETED_DRIVER_PHONE_PREFIX}${driverId}`, email: null, emailVerified: false, passwordHash,
                vehicleNumber: "", status: client_1.DriverStatus.SUSPENDED, isAvailableForAssignment: false,
                lastKnownLatitude: null, lastKnownLongitude: null, lastLocationAt: null,
                vehiclePhotoUrl: null, vehiclePlateNumber: null, vehiclePlateVerified: false, vehiclePhotoClarityOk: null,
                upiId: null, licensePhotoUrl: null, licenseNumber: null, licenseHolderName: null, licenseDob: null, licenseExpiry: null,
                licenseVerified: false, licenseMatchScore: null,
                shopBranchId: null, shopJoinedAt: null,
            },
        });
        if (!count)
            throw ApiError_1.ApiError.conflict("You have an order right now. Finish it first, then delete your account.", { code: "ORDER_IN_HAND" });
        await tx.driverRefreshToken.deleteMany({ where: { driverId } });
        await tx.deviceToken.deleteMany({ where: { ownerType: "DRIVER", ownerId: driverId } });
        await (0, app_feedback_service_1.deleteFeedbackOf)(tx, "DRIVER", driverId);
        await tx.auditLog.updateMany({
            where: { action: { in: PERSONAL_LOG_ACTIONS }, entityType: "Driver", entityId: driverId },
            data: { before: client_1.Prisma.DbNull, after: client_1.Prisma.DbNull, meta: client_1.Prisma.DbNull },
        });
        await (0, audit_service_1.createAuditLog)(tx, { action: client_1.AuditAction.DELETE, entityType: "Driver", entityId: driverId, meta: { deletedBy: "DRIVER" } });
    });
    // After the account is gone, so a photo store that is down can't keep it open.
    for (const url of [driver.vehiclePhotoUrl, driver.licensePhotoUrl]) {
        if (!url)
            continue;
        const gone = await (0, uploads_service_1.deleteCloudinaryImage)(url).catch(() => false);
        if (!gone)
            console.warn(`[driver-account] A photo of deleted driver ${driverId} is still stored: ${url}`);
    }
    void (0, app_feedback_service_1.clearDiscardedPhotos)();
}
