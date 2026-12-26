"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.updateDeliveryDetails = updateDeliveryDetails;
const client_1 = require("@prisma/client");
const prisma_1 = require("../../config/prisma");
const push_notification_service_1 = require("../../services/push-notification.service");
const ApiError_1 = require("../../utils/ApiError");
const json_1 = require("../../utils/json");
const partialFulfilment_1 = require("../../utils/partialFulfilment");
const audit_service_1 = require("../audit/audit.service");
const marketplace_service_1 = require("../marketplace/marketplace.service");
const RUNNING = [
    client_1.SalesOrderStatus.PENDING, client_1.SalesOrderStatus.CONFIRMED, client_1.SalesOrderStatus.READY, client_1.SalesOrderStatus.OUT_FOR_DELIVERY,
];
/**
 * The customer typed the wrong flat, landmark or phone and corrects it while the order runs. Only
 * the words change: the place on the map, and with it the fee and the route, stays as ordered.
 */
async function updateDeliveryDetails(organizationId, externalOrderId, input) {
    const order = await prisma_1.prisma.salesOrder.findUnique({ where: { externalOrderId }, include: { customer: true } });
    if (!order || order.organizationId !== organizationId)
        throw ApiError_1.ApiError.notFound("No sales order found for this externalOrderId");
    if (!RUNNING.includes(order.status))
        throw ApiError_1.ApiError.conflict("This order is already finished", { code: "ORDER_FINISHED" });
    const address = (0, partialFulfilment_1.parseDeliveryAddressObject)(order.deliveryAddress) ?? {};
    const notes = input.notes ?? null;
    if (address.addressLine === input.addressLine && order.customer?.phone === input.phone && order.notes === notes)
        return;
    const customer = order.customer?.phone === input.phone
        ? order.customer
        : await (0, marketplace_service_1.findOrCreateBridgeCustomer)(organizationId, { name: order.customer?.name ?? "Customer", phone: input.phone, addressLine: input.addressLine });
    const { count } = await prisma_1.prisma.salesOrder.updateMany({
        // updatedAt: the same column holds the bill and the shop's changes to the order.
        where: { id: order.id, status: { in: RUNNING }, updatedAt: order.updatedAt },
        data: { deliveryAddress: (0, json_1.toNullableJsonValue)({ ...address, addressLine: input.addressLine }), customerId: customer?.id ?? null, notes },
    });
    if (count === 0)
        throw ApiError_1.ApiError.conflict("This order has just changed. Please try again");
    await (0, audit_service_1.createAuditLog)(prisma_1.prisma, {
        organizationId, action: client_1.AuditAction.UPDATE, entityType: "SalesOrder", entityId: order.id,
        before: { addressLine: address.addressLine, phone: order.customer?.phone, notes: order.notes },
        after: { addressLine: input.addressLine, phone: input.phone, notes },
        meta: { event: "DELIVERY_DETAILS_CHANGED" },
    });
    if (order.assignedDriverId) {
        void (0, push_notification_service_1.sendPushToDriver)(order.assignedDriverId, {
            title: `Address changed: #${order.orderNumber}`,
            body: `${input.addressLine}. Phone ${input.phone}.${notes ? ` Note: ${notes}` : ""}`,
            data: { type: "ADDRESS_CHANGED", orderId: order.id },
            channelId: "order_alert",
        }).catch((error) => console.warn(`[delivery-details] Could not tell the driver of order ${order.id}`, error));
    }
}
