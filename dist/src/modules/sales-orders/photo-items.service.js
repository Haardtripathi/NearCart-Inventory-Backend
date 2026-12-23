"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.pricePhotoItems = pricePhotoItems;
exports.answerPhotoItems = answerPhotoItems;
const client_1 = require("@prisma/client");
const env_1 = require("../../config/env");
const prisma_1 = require("../../config/prisma");
const order_event_webhook_service_1 = require("../../services/order-event-webhook.service");
const push_notification_service_1 = require("../../services/push-notification.service");
const ApiError_1 = require("../../utils/ApiError");
const decimal_1 = require("../../utils/decimal");
const json_1 = require("../../utils/json");
const orderPayment_1 = require("../../utils/orderPayment");
const partialFulfilment_1 = require("../../utils/partialFulfilment");
const photoItems_1 = require("../../utils/photoItems");
const audit_service_1 = require("../audit/audit.service");
const notifications_service_1 = require("../notifications/notifications.service");
const add_items_service_1 = require("./add-items.service");
const sales_orders_service_1 = require("./sales-orders.service");
const minutesFromNow = (minutes) => new Date(Date.now() + minutes * 60_000);
const fullShopWindowMs = () => env_1.env.ORDER_CONFIRMATION_TIMEOUT_MINUTES * 60_000;
/** `POST /api/sales-orders/:id/photo-items/price` — the shop prices every photo line at once. */
async function pricePhotoItems(organizationId, orderId, actorUserId, input) {
    const order = await (0, sales_orders_service_1.getSalesOrderById)(organizationId, orderId);
    const photoItems = (0, photoItems_1.parsePhotoItems)(order.photoItems);
    if (!photoItems) {
        throw ApiError_1.ApiError.badRequest("This order has no photo items");
    }
    if (order.status !== client_1.SalesOrderStatus.PENDING) {
        throw ApiError_1.ApiError.conflict("This order can no longer be changed");
    }
    (0, add_items_service_1.assertCustomerNotAddingItems)(order);
    if (photoItems.state !== "AWAITING_SHOP") {
        throw ApiError_1.ApiError.conflict("Prices for this order have already been sent");
    }
    const prices = new Map(input.lines.map((line) => [line.lineId, line.unitPrice]));
    if (prices.size !== photoItems.lines.length || photoItems.lines.some((line) => !prices.has(line.lineId))) {
        throw ApiError_1.ApiError.badRequest("Give a price, or mark as not available, for every photo item");
    }
    const lines = photoItems.lines.map((line) => {
        const unitPrice = prices.get(line.lineId) ?? null;
        return { ...line, unitPrice, status: unitPrice == null ? "UNAVAILABLE" : "PRICED" };
    });
    const somethingToApprove = lines.some((line) => line.status === "PRICED");
    if (!somethingToApprove && order.items.length === 0) {
        throw ApiError_1.ApiError.badRequest("You can't supply anything on this order — reject the order instead");
    }
    const shopTimeLeftMs = order.confirmationDeadlineAt
        ? Math.max(0, order.confirmationDeadlineAt.getTime() - Date.now())
        : fullShopWindowMs();
    const next = somethingToApprove
        ? { state: "AWAITING_CUSTOMER", lines, shopTimeLeftMs }
        : { state: "ANSWERED", lines };
    const { count } = await prisma_1.prisma.salesOrder.updateMany({
        where: { id: orderId, organizationId, status: client_1.SalesOrderStatus.PENDING, updatedAt: order.updatedAt },
        data: {
            photoItems: (0, json_1.toNullableJsonValue)(next),
            // While the customer decides, the deadline is theirs and the shop's clock is paused
            // (`shopTimeLeftMs`); with nothing to decide the shop's clock just keeps running.
            confirmationDeadlineAt: somethingToApprove
                ? minutesFromNow(env_1.env.PARTIAL_FULFILMENT_TIMEOUT_MINUTES)
                : (0, photoItems_1.resumedShopDeadline)(shopTimeLeftMs),
        },
    });
    if (count === 0) {
        throw ApiError_1.ApiError.conflict("This order changed while you were pricing it — open it again");
    }
    const updated = await (0, sales_orders_service_1.getSalesOrderById)(organizationId, orderId);
    await (0, audit_service_1.createAuditLog)(prisma_1.prisma, {
        organizationId,
        actorUserId,
        action: client_1.AuditAction.UPDATE,
        entityType: "SalesOrder",
        entityId: orderId,
        before: order,
        after: updated,
    });
    if (updated.externalOrderId) {
        void (0, order_event_webhook_service_1.notifyOrderEvent)({
            externalOrderId: updated.externalOrderId,
            status: updated.status,
            eventType: "PHOTO_ITEMS_PRICED",
            photoItems: next,
        });
    }
    return updated;
}
/**
 * The customer's answer, relayed by NearCart: the ids they accepted; every other priced line is
 * removed. Idempotent — a repeat (or a late answer to a closed order) changes nothing and reports
 * the current state.
 */
async function answerPhotoItems(organizationId, orderId, acceptedLineIds) {
    const order = await (0, sales_orders_service_1.getSalesOrderById)(organizationId, orderId);
    const photoItems = (0, photoItems_1.parsePhotoItems)(order.photoItems);
    if (!photoItems || photoItems.state !== "AWAITING_CUSTOMER" || order.status !== client_1.SalesOrderStatus.PENDING) {
        return { applied: false };
    }
    const accepted = new Set(acceptedLineIds);
    const lines = photoItems.lines.map((line) => line.status === "PRICED" ? { ...line, status: accepted.has(line.lineId) ? "ACCEPTED" : "DECLINED" } : line);
    const next = { state: "ANSWERED", lines };
    const added = lines
        .filter((line) => line.status === "ACCEPTED")
        .reduce((sum, line) => sum + (line.unitPrice ?? 0) * line.quantity, 0);
    const nothingLeft = order.items.length === 0 && !lines.some((line) => line.status === "ACCEPTED");
    const payment = (0, orderPayment_1.parseOrderPayment)(order.deliveryAddress);
    const rawPayment = (0, partialFulfilment_1.parseDeliveryAddressObject)(order.deliveryAddress)?.payment;
    const deliveryAddress = payment && rawPayment && added > 0
        ? (0, partialFulfilment_1.withPaymentBlock)(order.deliveryAddress, {
            ...rawPayment,
            itemTotal: (payment.itemTotal ?? 0) + added,
            ...(payment.amountPayable != null ? { amountPayable: payment.amountPayable + added } : {}),
        })
        : null;
    const { count } = await prisma_1.prisma.salesOrder.updateMany({
        where: { id: orderId, organizationId, status: client_1.SalesOrderStatus.PENDING, updatedAt: order.updatedAt },
        data: {
            photoItems: (0, json_1.toNullableJsonValue)(next),
            subtotal: (0, decimal_1.toDecimal)(order.subtotal).plus(added),
            total: (0, decimal_1.toDecimal)(order.total).plus(added),
            confirmationDeadlineAt: (0, photoItems_1.resumedShopDeadline)(photoItems.shopTimeLeftMs ?? fullShopWindowMs()),
            ...(deliveryAddress ? { deliveryAddress: (0, json_1.toNullableJsonValue)(deliveryAddress) } : {}),
            // Declined everything and there was nothing else on the order. Written here (not through
            // cancelSalesOrder) so no "the shop cancelled" webhook goes back to the customer who did it.
            // A PENDING order has no stock or driver to release.
            ...(nothingLeft ? { status: client_1.SalesOrderStatus.CANCELLED } : {}),
        },
    });
    if (count === 0) {
        throw ApiError_1.ApiError.conflict("This order changed while you were answering — try again");
    }
    const title = nothingLeft ? "Customer declined — order cancelled" : "Customer answered — confirm the order";
    const body = nothingLeft
        ? `Order #${order.orderNumber} was cancelled because the customer did not accept your prices.`
        : `Order #${order.orderNumber}: the customer answered your prices. Confirm the order to start packing.`;
    const data = { salesOrderId: orderId };
    void (0, push_notification_service_1.sendPushToOrgStaff)(organizationId, { title, body, data, channelId: "order_alert" }, { branchId: order.branchId }).catch((error) => console.warn(`[photo-items] Failed to push the customer's answer for order ${orderId}`, error));
    void (0, notifications_service_1.recordNotificationLog)(prisma_1.prisma, {
        organizationId,
        branchId: order.branchId,
        type: client_1.NotificationLogType.ORDER_PARTIAL_RESPONSE,
        title,
        body,
        data,
    }).catch((error) => console.warn(`[photo-items] Failed to log the customer's answer for order ${orderId}`, error));
    return { applied: true };
}
