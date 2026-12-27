"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.getAdminDriver = getAdminDriver;
exports.updateAdminDriver = updateAdminDriver;
exports.decideAdminDriver = decideAdminDriver;
const client_1 = require("@prisma/client");
const prisma_1 = require("../../config/prisma");
const push_notification_service_1 = require("../../services/push-notification.service");
const ApiError_1 = require("../../utils/ApiError");
const phone_1 = require("../../utils/phone");
const prismaErrors_1 = require("../../utils/prismaErrors");
const shopTitle_1 = require("../../utils/shopTitle");
const audit_service_1 = require("../audit/audit.service");
const licence_validity_1 = require("../driver-verification/licence-validity");
const driver_ratings_service_1 = require("../drivers/driver-ratings.service");
const platform_service_1 = require("../platform/platform.service");
const admin_shops_1 = require("./admin.shops");
async function getAdminDriver(driverId) {
    const driver = await prisma_1.prisma.driver.findUnique({ where: { id: driverId }, include: { shopBranch: { select: { id: true, ...shopTitle_1.shopTitleSelect } } } });
    if (!driver)
        throw ApiError_1.ApiError.notFound("Driver not found");
    const [ratings, warnings, byStatus, orders, sos, earned, activity] = await Promise.all([
        (0, driver_ratings_service_1.driverRatings)([driverId]),
        (0, platform_service_1.driverWarnings)([driver]),
        prisma_1.prisma.salesOrder.groupBy({ by: ["status"], where: { assignedDriverId: driverId }, _count: true }),
        prisma_1.prisma.salesOrder.findMany({
            where: { assignedDriverId: driverId },
            orderBy: { assignedAt: "desc" },
            take: 15,
            select: { id: true, orderNumber: true, externalOrderId: true, externalOrderNumber: true, status: true, total: true, assignedAt: true, deliveredAt: true, driverDeliveryFee: true, driverRating: true, branch: { select: shopTitle_1.shopTitleSelect } },
        }),
        prisma_1.prisma.driverSosAlert.findMany({ where: { driverId }, orderBy: { createdAt: "desc" }, take: 5 }),
        prisma_1.prisma.salesOrder.aggregate({ where: { assignedDriverId: driverId, status: client_1.SalesOrderStatus.DELIVERED }, _sum: { driverDeliveryFee: true } }),
        (0, admin_shops_1.activityOf)("Driver", driverId),
    ]);
    return {
        driver: {
            ...(0, platform_service_1.serializeDriver)(driver),
            emailVerified: driver.emailVerified,
            upiId: driver.upiId,
            isOnline: driver.isAvailableForAssignment,
            lastKnownLatitude: driver.lastKnownLatitude,
            lastKnownLongitude: driver.lastKnownLongitude,
            lastLocationAt: driver.lastLocationAt,
            shopJoinedAt: driver.shopJoinedAt,
            rating: ratings.get(driverId) ?? null,
            warnings: [...new Set(warnings.get(driverId))],
        },
        shop: driver.shopBranch ? { branchId: driver.shopBranch.id, name: (0, shopTitle_1.shopTitle)(driver.shopBranch) } : null,
        orders: Object.fromEntries(byStatus.map((row) => [row.status, row._count])),
        earnedTotal: Number(earned._sum.driverDeliveryFee ?? 0),
        recentOrders: orders.map(({ branch, total, driverDeliveryFee, ...order }) => ({ ...order, shopName: (0, shopTitle_1.shopTitle)(branch), total: Number(total), fee: driverDeliveryFee === null ? null : Number(driverDeliveryFee) })),
        sos,
        activity,
    };
}
async function updateAdminDriver(adminId, driverId, edit) {
    const driver = await (0, platform_service_1.getDriverOrThrow)(driverId);
    const phone = edit.phone === undefined ? undefined : (0, phone_1.toAccountPhone)(edit.phone);
    if (phone === null)
        throw ApiError_1.ApiError.badRequest("Type a 10-digit mobile number");
    if (phone && (await prisma_1.prisma.driver.count({ where: { id: { not: driverId }, phone: { in: (0, phone_1.accountPhoneVariants)(phone) } } }))) {
        throw ApiError_1.ApiError.conflict("Another driver account uses this phone number.");
    }
    const day = (text) => {
        if (!text)
            return text === undefined ? undefined : null;
        const iso = (0, licence_validity_1.isoDate)(text);
        if (!iso)
            throw ApiError_1.ApiError.badRequest("Type the day like 20/05/2031.");
        return iso;
    };
    const vehicleType = edit.vehicleType ?? driver.vehicleType;
    const wanted = {
        ...edit,
        phone,
        email: edit.email === undefined ? undefined : edit.email?.toLowerCase() || null,
        licenseDob: day(edit.licenseDob),
        licenseExpiry: day(edit.licenseExpiry),
        vehicleNumber: (0, licence_validity_1.isPedalCycle)(vehicleType) ? licence_validity_1.NO_PLATE : edit.vehicleNumber,
    };
    const next = Object.fromEntries(Object.entries(wanted).filter(([key, value]) => value !== undefined && value !== driver[key]));
    if (Object.keys(next).length === 0)
        return getAdminDriver(driverId);
    const after = { ...driver, ...next };
    if (!(0, licence_validity_1.isPedalCycle)(after.vehicleType) && (!after.vehicleNumber || after.vehicleNumber === licence_validity_1.NO_PLATE))
        throw ApiError_1.ApiError.badRequest("Type the number on the number plate.");
    if (after.licenseVerified && (0, licence_validity_1.licenceState)(after)?.ended) {
        if (next.licenseVerified)
            throw ApiError_1.ApiError.conflict("This licence has ended. Set until when it is valid first.");
        after.licenseVerified = false;
        next.licenseVerified = false;
    }
    const isChecked = (0, licence_validity_1.hasAllPapers)(after) && after.vehiclePlateVerified && (after.licenseVerified || (0, licence_validity_1.isPedalCycle)(after.vehicleType));
    const wasEnded = (0, licence_validity_1.licenceState)(driver)?.ended ?? false;
    try {
        await prisma_1.prisma.driver.update({
            where: { id: driverId },
            data: {
                ...next,
                // A new address still has to prove itself.
                ...(next.email === undefined ? {} : { emailVerified: false }),
                onboardingVerificationStatus: isChecked ? client_1.DriverVerificationStatus.VERIFIED : driver.onboardingVerificationStatus === client_1.DriverVerificationStatus.VERIFIED ? client_1.DriverVerificationStatus.PENDING_VERIFICATION : driver.onboardingVerificationStatus,
            },
        });
    }
    catch (error) {
        if ((0, prismaErrors_1.isUniqueConstraintError)(error))
            throw ApiError_1.ApiError.conflict("Another driver account uses this phone number or email address.");
        throw error;
    }
    await (0, audit_service_1.createAuditLog)(prisma_1.prisma, {
        actorUserId: adminId, action: client_1.AuditAction.UPDATE, entityType: "Driver", entityId: driverId,
        before: Object.fromEntries(Object.keys(next).map((key) => [key, driver[key]])), after: next,
        meta: { summary: `Changed details of driver ${driver.fullName}` },
    });
    const isFineAgain = wasEnded && !(0, licence_validity_1.licenceState)(after)?.ended;
    void (0, push_notification_service_1.sendPushToDriver)(driverId, {
        title: isFineAgain ? "Your driving licence is fine" : "NearCart changed your details",
        body: isFineAgain ? "You can go online again." : "See them under Profile. Something wrong? Contact NearCart support.",
        data: { type: isFineAgain ? "LICENCE_OK" : "DRIVER_ACCOUNT" },
        channelId: "order_alert",
    }).catch(() => undefined);
    return getAdminDriver(driverId);
}
async function decideAdminDriver(adminId, driverId, decision, reason) {
    if (decision === "APPROVE")
        await (0, platform_service_1.verifyPlatformDriver)(adminId, driverId);
    else if (decision === "SUSPEND") {
        const driver = await (0, platform_service_1.getDriverOrThrow)(driverId);
        if (driver.status !== client_1.DriverStatus.VERIFIED)
            throw ApiError_1.ApiError.conflict("Only an approved driver can be suspended.");
        await (0, platform_service_1.suspendPlatformDriver)(adminId, driverId, reason);
    }
    else
        await (0, platform_service_1.askOrRejectDriver)(adminId, driverId, decision, reason);
    return getAdminDriver(driverId);
}
