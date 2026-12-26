"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.startAddingItems = startAddingItems;
exports.cancelAddingItems = cancelAddingItems;
exports.releaseExpiredAddItems = releaseExpiredAddItems;
exports.addItemsToOrder = addItemsToOrder;
exports.assertCustomerNotAddingItems = assertCustomerNotAddingItems;
const client_1 = require("@prisma/client");
const env_1 = require("../../config/env");
const prisma_1 = require("../../config/prisma");
const push_notification_service_1 = require("../../services/push-notification.service");
const addItems_1 = require("../../utils/addItems");
const ApiError_1 = require("../../utils/ApiError");
const decimal_1 = require("../../utils/decimal");
const deliveryWindow_1 = require("../../utils/deliveryWindow");
const json_1 = require("../../utils/json");
const orderPayment_1 = require("../../utils/orderPayment");
const partialFulfilment_1 = require("../../utils/partialFulfilment");
const photoItems_1 = require("../../utils/photoItems");
const audit_service_1 = require("../audit/audit.service");
const notifications_service_1 = require("../notifications/notifications.service");
const json = (value) => (0, json_1.toNullableJsonValue)(value);
function findOrder(organizationId, externalOrderId) {
    return prisma_1.prisma.salesOrder.findFirst({ where: { organizationId, externalOrderId }, include: { items: true } });
}
async function requireOrder(organizationId, externalOrderId) {
    const order = await findOrder(organizationId, externalOrderId);
    if (!order)
        throw ApiError_1.ApiError.notFound("Sales order not found");
    return order;
}
/** `code` is what NearCart words its message from; `status` is the order as it really is now. */
function closed(code, order) {
    return ApiError_1.ApiError.conflict("Items can no longer be added to this order", { code, status: order.status });
}
function tellStaff(order, title, body) {
    if ((0, deliveryWindow_1.shopNotToldYet)(order))
        return;
    const data = { salesOrderId: order.id };
    void (0, push_notification_service_1.sendPushToOrgStaff)(order.organizationId, { title, body, data, channelId: "order_alert" }, { branchId: order.branchId }).catch((error) => console.warn(`[add-items] Failed to notify staff about order ${order.id}`, error));
}
/** The customer tapped "Add more items": the shop waits. Repeating it changes nothing. */
async function startAddingItems(organizationId, externalOrderId) {
    const order = await requireOrder(organizationId, externalOrderId);
    const info = (0, addItems_1.parseAddItems)(order.addItems);
    if (order.status !== client_1.SalesOrderStatus.PENDING)
        throw closed("SHOP_STARTED", order);
    if (info) {
        if (info.state === "OPEN" && (0, addItems_1.isAddingItems)(order))
            return;
        throw closed("ALREADY_USED", order);
    }
    // The shop has already answered with its own question; that has to be settled first.
    if ((0, photoItems_1.parsePhotoItems)(order.photoItems)?.state === "AWAITING_CUSTOMER" ||
        (0, partialFulfilment_1.parsePartialFulfilment)(order.deliveryAddress)) {
        throw closed("WAITING_FOR_CUSTOMER", order);
    }
    const now = Date.now();
    const until = new Date(now + env_1.env.ADD_ITEMS_HOLD_MINUTES * 60_000);
    const shopTimeLeftMs = order.confirmationDeadlineAt
        ? Math.max(0, order.confirmationDeadlineAt.getTime() - now)
        : env_1.env.ORDER_CONFIRMATION_TIMEOUT_MINUTES * 60_000;
    const next = {
        state: "OPEN",
        startedAt: new Date(now).toISOString(),
        until: until.toISOString(),
        shopTimeLeftMs,
    };
    const { count } = await prisma_1.prisma.salesOrder.updateMany({
        where: { id: order.id, status: client_1.SalesOrderStatus.PENDING, updatedAt: order.updatedAt },
        data: {
            addItemsUntil: until,
            addItems: json(next),
            // Paused, not lost: if the customer never comes back, the shop's clock goes on from `until`.
            confirmationDeadlineAt: (0, photoItems_1.resumedShopDeadline)(shopTimeLeftMs, until.getTime()),
        },
    });
    if (count === 0) {
        // Someone got there first: the shop confirming, or this same tap sent twice.
        const current = await requireOrder(organizationId, externalOrderId);
        if (current.status === client_1.SalesOrderStatus.PENDING && (0, addItems_1.isAddingItems)(current))
            return;
        throw closed("SHOP_STARTED", current);
    }
    tellStaff(order, "Please wait — customer is adding items", `Order #${order.orderNumber}: the customer is adding more items. You can accept it in ${env_1.env.ADD_ITEMS_HOLD_MINUTES} minutes at the latest.`);
}
/** Ends the wait without any change: the customer changed their mind, or the time ran out. */
async function release(order, info, reason) {
    const { count } = await prisma_1.prisma.salesOrder.updateMany({
        where: { id: order.id, status: client_1.SalesOrderStatus.PENDING, updatedAt: order.updatedAt },
        data: {
            addItemsUntil: null,
            addItems: json({ ...info, state: "CLOSED" }),
            confirmationDeadlineAt: (0, photoItems_1.resumedShopDeadline)(info.shopTimeLeftMs),
        },
    });
    if (count === 0)
        return false;
    tellStaff(order, "You can accept the order now", reason === "CUSTOMER"
        ? `Order #${order.orderNumber}: the customer is done and added nothing.`
        : `Order #${order.orderNumber}: the customer didn't add anything in time.`);
    return true;
}
async function cancelAddingItems(organizationId, externalOrderId) {
    const order = await requireOrder(organizationId, externalOrderId);
    const info = (0, addItems_1.parseAddItems)(order.addItems);
    if (info?.state === "OPEN" && order.status === client_1.SalesOrderStatus.PENDING)
        await release(order, info, "CUSTOMER");
}
/** Every-minute job: tells the shop it can go on when a customer left without finishing. */
async function releaseExpiredAddItems(now = new Date()) {
    let released = 0;
    try {
        const due = await prisma_1.prisma.salesOrder.findMany({
            where: { status: client_1.SalesOrderStatus.PENDING, addItemsUntil: { lte: now } },
            include: { items: true },
            take: 200,
        });
        for (const order of due) {
            const info = (0, addItems_1.parseAddItems)(order.addItems);
            if (info && (await release(order, info, "TIME_UP")))
                released += 1;
        }
    }
    catch (error) {
        console.warn("[add-items] Failed to release expired orders", error);
    }
    return { released };
}
/**
 * The customer placed the extra items: they go onto the same order, the bill grows by exactly their
 * price (the delivery fee stays), and the shop is told. One time per order; sending the same
 * request again changes nothing.
 */
async function addItemsToOrder(organizationId, externalOrderId, input) {
    const order = await requireOrder(organizationId, externalOrderId);
    const info = (0, addItems_1.parseAddItems)(order.addItems);
    if (info?.state === "ADDED" && info.requestId === input.requestId)
        return;
    if (order.status !== client_1.SalesOrderStatus.PENDING)
        throw closed("SHOP_STARTED", order);
    if (!info || info.state !== "OPEN" || !(0, addItems_1.isAddingItems)(order)) {
        throw closed(info?.state === "ADDED" ? "ALREADY_USED" : "TIME_UP", order);
    }
    const variants = await prisma_1.prisma.productVariant.findMany({
        where: {
            organizationId,
            deletedAt: null,
            productId: { in: input.lines.map((line) => line.inventoryProductId) },
            product: { deletedAt: null },
        },
        include: { product: { select: { name: true } } },
        orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
    });
    let added = (0, decimal_1.toDecimal)(0);
    const lines = input.lines.map((line) => {
        const variant = variants.find((item) => item.productId === line.inventoryProductId &&
            (!line.inventoryVariantId || item.id === line.inventoryVariantId));
        if (!variant)
            throw ApiError_1.ApiError.badRequest("One of the items is no longer sold by this shop");
        const unitPrice = (0, decimal_1.toDecimal)(Math.round(Number(variant.sellingPrice)));
        // The customer agreed to a total built from NearCart's price: never charge a different one.
        if (!unitPrice.equals((0, decimal_1.toDecimal)(line.unitPrice)) || unitPrice.lessThanOrEqualTo(0)) {
            throw ApiError_1.ApiError.conflict("A price changed", { code: "PRICE_CHANGED", status: order.status });
        }
        const quantity = (0, decimal_1.toDecimal)(line.quantity);
        added = added.plus(quantity.mul(unitPrice));
        return { variant, quantity, unitPrice };
    });
    const rawPayment = (0, partialFulfilment_1.parseDeliveryAddressObject)(order.deliveryAddress)?.payment;
    const payment = (0, orderPayment_1.parseOrderPayment)(order.deliveryAddress);
    const deliveryAddress = payment && rawPayment
        ? (0, partialFulfilment_1.withPaymentBlock)(order.deliveryAddress, {
            ...rawPayment,
            itemTotal: (payment.itemTotal ?? 0) + added.toNumber(),
            ...(payment.amountPayable != null ? { amountPayable: payment.amountPayable + added.toNumber() } : {}),
        })
        : null;
    const applied = await prisma_1.prisma.$transaction(async (tx) => {
        const { count } = await tx.salesOrder.updateMany({
            where: { id: order.id, status: client_1.SalesOrderStatus.PENDING, updatedAt: order.updatedAt },
            data: {
                addItemsUntil: null,
                addItems: json({
                    ...info,
                    state: "ADDED",
                    requestId: input.requestId,
                    lines: input.lines,
                    addedTotal: added.toNumber(),
                }),
                subtotal: (0, decimal_1.toDecimal)(order.subtotal).plus(added),
                total: (0, decimal_1.toDecimal)(order.total).plus(added),
                confirmationDeadlineAt: (0, photoItems_1.resumedShopDeadline)(info.shopTimeLeftMs),
                ...(deliveryAddress ? { deliveryAddress: json(deliveryAddress) } : {}),
            },
        });
        if (count === 0)
            return false;
        const items = order.items.map((item) => ({ ...item }));
        for (const { variant, quantity, unitPrice } of lines) {
            const same = items.find((item) => item.variantId === variant.id && (0, decimal_1.toDecimal)(item.unitPrice).equals(unitPrice));
            if (same) {
                // "2 more of the same" is one line of 4, so the shop packs the right number.
                same.quantity = (0, decimal_1.toDecimal)(same.quantity).plus(quantity);
                same.lineTotal = (0, decimal_1.toDecimal)(same.lineTotal).plus(quantity.mul(unitPrice));
                await tx.salesOrderItem.update({
                    where: { id: same.id },
                    data: { quantity: same.quantity, lineTotal: same.lineTotal },
                });
                continue;
            }
            await tx.salesOrderItem.create({
                data: {
                    salesOrderId: order.id,
                    productId: variant.productId,
                    variantId: variant.id,
                    productNameSnapshot: variant.product.name,
                    variantNameSnapshot: variant.name,
                    skuSnapshot: variant.sku,
                    quantity,
                    unitPrice,
                    taxRate: (0, decimal_1.toDecimal)(0),
                    taxAmount: (0, decimal_1.toDecimal)(0),
                    discountAmount: (0, decimal_1.toDecimal)(0),
                    lineTotal: quantity.mul(unitPrice),
                },
            });
        }
        await (0, audit_service_1.createAuditLog)(tx, {
            organizationId,
            action: client_1.AuditAction.UPDATE,
            entityType: "SalesOrder",
            entityId: order.id,
            before: order,
            meta: { source: "customer-added-items", requestId: input.requestId, lines: input.lines },
        });
        return true;
    });
    if (!applied) {
        const current = await requireOrder(organizationId, externalOrderId);
        const currentInfo = (0, addItems_1.parseAddItems)(current.addItems);
        if (currentInfo?.state === "ADDED" && currentInfo.requestId === input.requestId)
            return;
        throw closed(current.status === client_1.SalesOrderStatus.PENDING ? "TIME_UP" : "SHOP_STARTED", current);
    }
    const units = input.lines.reduce((sum, line) => sum + line.quantity, 0);
    const total = payment?.amountPayable != null ? payment.amountPayable + added.toNumber() : null;
    const title = "Customer added items";
    const body = `Order #${order.orderNumber}: ${units} more item${units === 1 ? "" : "s"}${total != null ? `, customer now pays ₹${total}` : ""}. You can accept it now.`;
    tellStaff(order, title, body);
    void (0, notifications_service_1.recordNotificationLog)(prisma_1.prisma, {
        organizationId,
        branchId: order.branchId,
        type: client_1.NotificationLogType.NEW_ORDER,
        title,
        body,
        data: { salesOrderId: order.id },
    }).catch((error) => console.warn(`[add-items] Failed to log added items for order ${order.id}`, error));
}
/** For every shop action that would act on an order the customer is still changing. */
function assertCustomerNotAddingItems(order) {
    if (!(0, addItems_1.isAddingItems)(order))
        return;
    throw ApiError_1.ApiError.conflict("Please wait — the customer is adding more items to this order", {
        code: "CUSTOMER_ADDING_ITEMS",
        until: order.addItemsUntil.toISOString(),
    });
}
