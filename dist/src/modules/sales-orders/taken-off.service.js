"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.takeOffItems = takeOffItems;
/** "Something is missing" on an order the shop already accepted (rules: utils/takenOff.ts). */
const client_1 = require("@prisma/client");
const prisma_1 = require("../../config/prisma");
const order_event_webhook_service_1 = require("../../services/order-event-webhook.service");
const push_notification_service_1 = require("../../services/push-notification.service");
const ApiError_1 = require("../../utils/ApiError");
const decimal_1 = require("../../utils/decimal");
const json_1 = require("../../utils/json");
const orderPayment_1 = require("../../utils/orderPayment");
const orderWishes_1 = require("../../utils/orderWishes");
const partialFulfilment_1 = require("../../utils/partialFulfilment");
const photoItems_1 = require("../../utils/photoItems");
const takenOff_1 = require("../../utils/takenOff");
const audit_service_1 = require("../audit/audit.service");
const goods_payments_rules_1 = require("../goods-payments/goods-payments.rules");
const inventory_service_1 = require("../inventory/inventory.service");
const sales_orders_service_1 = require("./sales-orders.service");
const shopTitle_1 = require("../../utils/shopTitle");
const CHANGED = "This order has just changed. Open it again to see where it is now";
function assertCanTakeOff(order) {
    if ((0, takenOff_1.isBeforePickup)(order))
        return;
    if (order.status === client_1.SalesOrderStatus.DRAFT || order.status === client_1.SalesOrderStatus.PENDING) {
        throw ApiError_1.ApiError.badRequest("You haven't accepted this order yet. Choose what you have and send it to the customer");
    }
    throw ApiError_1.ApiError.conflict(order.pickedUpAt || order.status === client_1.SalesOrderStatus.OUT_FOR_DELIVERY
        ? "The driver already took this order. The customer can report what is missing"
        : CHANGED);
}
/**
 * The missing pieces were counted as sold. They go back on the order's own books (so a later cancel
 * returns only what is still in it) and straight out again as missing: nothing is on the shelf.
 */
async function correctStock(tx, order, items, input) {
    for (const item of items) {
        if (!item.variantId)
            continue;
        const base = {
            organizationId: order.organizationId, branchId: order.branchId, variantId: item.variantId,
            allowUntracked: true, createdById: input.actorUserId,
        };
        const { stockVariantId, stockFactor } = (await tx.productVariant.findUnique({ where: { id: item.variantId }, select: { stockVariantId: true, stockFactor: true } })) ?? {};
        const sold = await tx.inventoryLedger.aggregate({
            where: {
                organizationId: order.organizationId, referenceType: client_1.ReferenceType.SALES_ORDER, referenceId: order.id, variantId: stockVariantId ?? item.variantId,
                variant: { deletedAt: null, product: { deletedAt: null } },
            },
            _sum: { quantityDelta: true },
        });
        const missing = (0, decimal_1.toDecimal)(item.fromQuantity).minus(item.toQuantity);
        // Not counted when it was sold, or deleted since.
        if ((0, decimal_1.toDecimal)(sold._sum.quantityDelta).negated().lessThan(missing.times(stockFactor ?? 1)))
            continue;
        await (0, inventory_service_1.applyStockMovement)(tx, {
            ...base, movementType: client_1.StockMovementType.SALE_CANCEL, referenceType: client_1.ReferenceType.SALES_ORDER, referenceId: order.id,
            quantityDelta: missing, note: "Missing while packing",
        });
        const balance = await tx.inventoryBalance.findFirst({
            where: { branchId: order.branchId, variantId: item.variantId }, select: { onHand: true, reserved: true },
        });
        const left = (0, decimal_1.toDecimal)(balance?.onHand).minus(balance?.reserved ?? 0);
        await (0, inventory_service_1.applyStockMovement)(tx, {
            ...base, movementType: client_1.StockMovementType.ADJUSTMENT_OUT, referenceType: client_1.ReferenceType.MANUAL,
            quantityDelta: (input.soldOut && left.greaterThan(missing) ? left : missing).negated(),
            note: `Missing while packing order #${order.orderNumber}`,
        });
    }
}
/** Later steps read these too, and must not bring back what is gone (see NearCart's settle). */
function correctedProposal(deliveryAddress, items) {
    const proposal = (0, partialFulfilment_1.parsePartialFulfilment)(deliveryAddress);
    if (!proposal)
        return {};
    const now = new Map(items.map((item) => [item.variantId, item.toQuantity]));
    return {
        partialFulfilment: {
            ...proposal,
            reducedItems: proposal.reducedItems.map((item) => ({ ...item, toQuantity: now.get(item.variantId) ?? item.toQuantity })),
            replacements: proposal.replacements.flatMap((offer) => {
                const quantity = now.get(offer.variantId);
                if (quantity === undefined || !offer.accepted)
                    return [offer];
                return quantity > 0 ? [{ ...offer, quantity, lineTotal: (0, sales_orders_service_1.roundMoney)(quantity * offer.unitPrice) }] : [];
            }),
        },
    };
}
const namesOf = (items) => {
    const names = items.map((item) => item.name);
    return names.length > 2 ? `${names.slice(0, 2).join(", ")} and ${names.length - 2} more` : names.join(" and ");
};
async function takeOffItems(organizationId, orderId, actorUserId, input) {
    const before = await (0, sales_orders_service_1.getSalesOrderById)(organizationId, orderId);
    assertCanTakeOff(before);
    const items = await (0, inventory_service_1.runStockTransaction)(async (tx) => {
        // The write comes first: a pickup, a payment or a cancel is then either in what we read below, or
        // sees the smaller order.
        const { count } = await tx.salesOrder.updateMany({
            where: { id: orderId, organizationId, status: { in: [client_1.SalesOrderStatus.CONFIRMED, client_1.SalesOrderStatus.READY] }, pickedUpAt: null },
            data: { updatedAt: new Date() },
        });
        if (count === 0)
            throw ApiError_1.ApiError.conflict(CHANGED);
        const order = await tx.salesOrder.findUniqueOrThrow({ where: { id: orderId }, include: { items: true, goodsPayments: true } });
        const payment = (0, goods_payments_rules_1.currentGoodsPayment)(order, order.goodsPayments);
        if (payment && payment.status !== "DUE") {
            throw ApiError_1.ApiError.conflict(`The driver already paid you ${(0, goods_payments_rules_1.rupees)(payment.amount)} for this order. Hand over what you have; the customer can report what is missing and you pay them back`, { code: "GOODS_ALREADY_PAID" });
        }
        const available = new Map(input.items.map((item) => [item.salesOrderItemId, (0, decimal_1.toDecimal)(item.availableQuantity)]));
        if (available.size !== input.items.length || [...available.keys()].some((id) => !order.items.some((item) => item.id === id))) {
            throw ApiError_1.ApiError.badRequest("Choose items of this order, each of them once");
        }
        const lines = order.items.map((item) => (0, sales_orders_service_1.recomputeLine)(item, available.get(item.id) ?? (0, decimal_1.toDecimal)(item.quantity)));
        const tooMany = lines.find((line) => line.toQuantity.greaterThan(line.item.quantity));
        if (tooMany)
            throw ApiError_1.ApiError.badRequest(`The customer ordered only ${(0, decimal_1.toDecimal)(tooMany.item.quantity)} of ${tooMany.item.productNameSnapshot}`);
        const changed = lines.filter((line) => !line.toQuantity.equals(line.item.quantity));
        if (changed.length === 0)
            throw ApiError_1.ApiError.badRequest("Choose what is missing first");
        const kept = lines.filter((line) => line.toQuantity.greaterThan(0));
        const photoTotal = (0, photoItems_1.acceptedPhotoTotal)(order.photoItems);
        if (kept.length === 0 && photoTotal === 0)
            throw ApiError_1.ApiError.badRequest("Nothing is left of this order. Cancel it instead");
        for (const line of changed) {
            if (line.toQuantity.isZero())
                await tx.salesOrderItem.delete({ where: { id: line.item.id } });
            else {
                await tx.salesOrderItem.update({
                    where: { id: line.item.id },
                    data: { quantity: line.toQuantity, discountAmount: line.discountAmount, taxAmount: line.taxAmount, lineTotal: line.lineTotal },
                });
            }
        }
        const missing = changed.map(({ item, toQuantity }) => ({
            itemId: item.id, productId: item.productId, variantId: item.variantId,
            name: item.productNameSnapshot, variantName: item.variantNameSnapshot,
            fromQuantity: (0, decimal_1.toDecimal)(item.quantity).toNumber(), toQuantity: toQuantity.toNumber(),
        }));
        await correctStock(tx, order, missing, { actorUserId, soldOut: input.soldOut === true });
        const totals = (0, sales_orders_service_1.sumLines)(kept);
        const total = (0, sales_orders_service_1.roundMoney)(totals.total.plus(photoTotal).toNumber());
        const payable = (0, orderPayment_1.parseOrderPayment)(order.deliveryAddress);
        const amountPayable = (0, sales_orders_service_1.computeProposedAmountPayable)(payable, total);
        const earlier = (0, takenOff_1.parseTakenOff)(order.deliveryAddress);
        const originalTotal = earlier?.originalTotal ?? (0, sales_orders_service_1.roundMoney)((0, decimal_1.toDecimal)(order.total).toNumber());
        const agreed = (0, orderWishes_1.parseOrderWishes)(order.deliveryAddress)?.ifMissing === "SEND_REST" && total * 2 >= originalTotal;
        const again = new Set(missing.map((item) => item.itemId));
        const takenOff = {
            at: new Date().toISOString(),
            items: [
                ...(earlier?.items ?? []).filter((item) => !again.has(item.itemId)),
                ...missing.map((item) => ({ ...item, fromQuantity: earlier?.items.find((old) => old.itemId === item.itemId)?.fromQuantity ?? item.fromQuantity })),
            ],
            originalTotal,
            total,
            amountPayable,
            customerMayCancel: Boolean(order.externalOrderId) && !agreed,
        };
        const address = (0, partialFulfilment_1.parseDeliveryAddressObject)(order.deliveryAddress) ?? {};
        const updated = await tx.salesOrder.update({
            where: { id: orderId },
            data: {
                subtotal: totals.subtotal.plus(photoTotal),
                taxTotal: totals.taxTotal,
                discountTotal: totals.discountTotal,
                total: totals.total.plus(photoTotal),
                deliveryAddress: (0, json_1.toNullableJsonValue)({
                    ...address,
                    ...correctedProposal(order.deliveryAddress, missing),
                    ...(address.payment ? { payment: { ...address.payment, itemTotal: total, ...(amountPayable != null ? { amountPayable } : {}) } } : {}),
                    takenOff,
                }),
            },
        });
        await (0, audit_service_1.createAuditLog)(tx, {
            organizationId, actorUserId, action: client_1.AuditAction.UPDATE, entityType: "SalesOrder", entityId: orderId, before: order, after: updated,
            meta: { event: "ITEMS_TAKEN_OFF", items: missing.map(({ name, fromQuantity, toQuantity }) => ({ name, fromQuantity, toQuantity })), soldOut: input.soldOut === true },
        });
        return missing;
    }, { maxWait: 10_000, timeout: 30_000 });
    await tellAboutTakenOff(organizationId, orderId, items);
    return (0, sales_orders_service_1.getSalesOrderById)(organizationId, orderId);
}
async function tellAboutTakenOff(organizationId, orderId, items) {
    const order = await prisma_1.prisma.salesOrder.findFirst({ where: { id: orderId, organizationId }, include: { goodsPayments: true, branch: { select: shopTitle_1.shopTitleSelect } } });
    if (!order)
        return;
    if (order.assignedDriverId) {
        const owed = (0, goods_payments_rules_1.owedAtPickup)(order, order.goodsPayments);
        void (0, push_notification_service_1.sendPushToDriver)(order.assignedDriverId, {
            title: `Order #${order.orderNumber} got smaller`,
            body: `${(0, shopTitle_1.shopTitle)(order.branch)} doesn't have all of ${namesOf(items)}.${owed.isZero() ? "" : ` Pay the shop ${(0, goods_payments_rules_1.rupees)(owed)} now.`}`,
            data: { salesOrderId: order.id },
            channelId: "order_alert",
        }).catch((error) => console.warn(`[sales-orders] Failed to tell the driver about missing items in ${order.id}`, error));
    }
    if (order.externalOrderId) {
        void (0, order_event_webhook_service_1.notifyOrderEvent)({
            externalOrderId: order.externalOrderId, status: order.status, eventType: "ITEMS_TAKEN_OFF",
            takenOff: (0, takenOff_1.parseTakenOff)(order.deliveryAddress), takenOffNow: items.map((item) => item.name),
        });
    }
}
