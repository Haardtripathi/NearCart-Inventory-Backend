"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.askForMoreTime = askForMoreTime;
const client_1 = require("@prisma/client");
const prisma_1 = require("../../config/prisma");
const order_event_webhook_service_1 = require("../../services/order-event-webhook.service");
const ApiError_1 = require("../../utils/ApiError");
const roadReports_1 = require("../../utils/roadReports");
const audit_service_1 = require("../audit/audit.service");
const MOST_TIMES = 2;
/** A rush at the counter, or something is still in the store room: the customer gets the new time instead of wondering. */
async function askForMoreTime(organizationId, orderId, actorUserId, minutes) {
    const order = await prisma_1.prisma.salesOrder.findFirst({
        where: { id: orderId, organizationId },
        include: { branch: { select: { name: true } }, organization: { select: { name: true } } },
    });
    if (!order)
        throw ApiError_1.ApiError.notFound("Sales order not found");
    if (order.status !== client_1.SalesOrderStatus.CONFIRMED || !order.externalOrderId || order.deliverFrom) {
        throw ApiError_1.ApiError.badRequest("You can ask for more time only while you pack a NearCart order");
    }
    const last = (0, roadReports_1.parseDelay)(order.deliveryDelay);
    const times = last?.times ?? 0;
    if (times >= MOST_TIMES)
        throw ApiError_1.ApiError.badRequest("You asked for more time twice already. Write to the customer in the chat instead");
    const now = new Date();
    // Counted on from the time already promised, if that is still ahead.
    const from = Math.max(now.getTime(), last?.until.getTime() ?? 0);
    const until = new Date(from + minutes * 60_000);
    const total = Math.round((until.getTime() - now.getTime()) / 60_000);
    const { count } = await prisma_1.prisma.salesOrder.updateMany({
        // The old value too, so that two taps don't count twice.
        where: { id: orderId, status: client_1.SalesOrderStatus.CONFIRMED, updatedAt: order.updatedAt },
        data: { deliveryDelay: { reason: "PACKING", minutes: total, at: now.toISOString(), until: until.toISOString(), times: times + 1 } },
    });
    if (count === 0)
        throw ApiError_1.ApiError.conflict("This order has just changed. Look at it again");
    await (0, audit_service_1.createAuditLog)(prisma_1.prisma, {
        organizationId, actorUserId, action: client_1.AuditAction.UPDATE, entityType: "SalesOrder", entityId: orderId,
        meta: { event: "MORE_TIME", minutes, until: (0, roadReports_1.formatClock)(until) },
    });
    void (0, order_event_webhook_service_1.notifyOrderEvent)({
        externalOrderId: order.externalOrderId,
        status: order.status,
        eventType: "DRIVER_DELAYED",
        // A NearCart backend from before this puts the name in "… is still bringing it".
        road: { driverName: order.organization.name, minutes: total, reason: "PACKING" },
    });
}
