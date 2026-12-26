"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.receiveOrderFeedback = receiveOrderFeedback;
exports.avoidedDriverIds = avoidedDriverIds;
exports.avoidedDriversOf = avoidedDriversOf;
exports.driverRatings = driverRatings;
exports.ownDriverRating = ownDriverRating;
const client_1 = require("@prisma/client");
const prisma_1 = require("../../config/prisma");
const push_notification_service_1 = require("../../services/push-notification.service");
const ApiError_1 = require("../../utils/ApiError");
/** Fewer than this, and a driver could tell which customer gave which stars. */
const MIN_RATINGS_FOR_DRIVER = 5;
/** What the customer says about a delivered order. The review of the shop itself stays in NearCart. */
async function receiveOrderFeedback(organizationId, externalOrderId, input) {
    const order = await prisma_1.prisma.salesOrder.findUnique({
        where: { externalOrderId },
        select: { id: true, organizationId: true, branchId: true, orderNumber: true, status: true, assignedDriverId: true },
    });
    if (!order || order.organizationId !== organizationId)
        throw ApiError_1.ApiError.notFound("No sales order found for this externalOrderId");
    if (order.status !== client_1.SalesOrderStatus.DELIVERED)
        throw ApiError_1.ApiError.conflict("This order is not delivered yet");
    const driverId = order.assignedDriverId;
    if (driverId && input.driverRating !== undefined) {
        await prisma_1.prisma.salesOrder.update({ where: { id: order.id }, data: { driverRating: input.driverRating } });
    }
    if (driverId && input.avoidDriver !== undefined) {
        const customerKey_driverId = { customerKey: input.customerKey, driverId };
        if (input.avoidDriver) {
            await prisma_1.prisma.avoidedDriver.upsert({ where: { customerKey_driverId }, create: customerKey_driverId, update: {} });
        }
        else {
            await prisma_1.prisma.avoidedDriver.deleteMany({ where: customerKey_driverId });
        }
    }
    if (input.shopReview) {
        const { rating, comment } = input.shopReview;
        void (0, push_notification_service_1.sendPushToOrgStaff)(organizationId, {
            title: `New review: ${rating} of 5 stars`,
            body: comment ? `"${comment.slice(0, 140)}"` : `For order #${order.orderNumber}`,
            data: { type: "NEW_REVIEW" },
            channelId: "default",
        }, { branchId: order.branchId, roles: [client_1.UserRole.ORG_ADMIN, client_1.UserRole.MANAGER] }).catch((error) => console.warn(`[feedback] Could not tell the shop about the review of order ${order.id}`, error));
    }
}
async function avoidedDriverIds(db, customerKey) {
    if (!customerKey)
        return [];
    const rows = await db.avoidedDriver.findMany({ where: { customerKey }, select: { driverId: true } });
    return rows.map((row) => row.driverId);
}
/** What `declinedByDriverIds` starts with: drivers the customer doesn't want count as "said no". */
async function avoidedDriversOf(db, customerKey) {
    const ids = await avoidedDriverIds(db, customerKey);
    return ids.length > 0 ? ids : client_1.Prisma.DbNull;
}
async function driverRatings(driverIds) {
    if (driverIds.length === 0)
        return new Map();
    const rows = await prisma_1.prisma.salesOrder.groupBy({
        by: ["assignedDriverId"],
        where: { assignedDriverId: { in: driverIds }, status: client_1.SalesOrderStatus.DELIVERED, driverRating: { not: null } },
        _avg: { driverRating: true },
        _count: { driverRating: true },
    });
    return new Map(rows.map((row) => [row.assignedDriverId, { average: Math.round((row._avg.driverRating ?? 0) * 10) / 10, count: row._count.driverRating }]));
}
/** The driver's own stars. `average` stays null until enough customers rated. */
async function ownDriverRating(driverId) {
    const rating = (await driverRatings([driverId])).get(driverId);
    return { count: rating?.count ?? 0, average: rating && rating.count >= MIN_RATINGS_FOR_DRIVER ? rating.average : null, shownFrom: MIN_RATINGS_FOR_DRIVER };
}
