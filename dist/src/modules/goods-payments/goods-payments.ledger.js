"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.paymentPeople = void 0;
exports.addGoodsPaymentEvent = addGoodsPaymentEvent;
exports.openGoodsRefunds = openGoodsRefunds;
exports.recordOwedAfterDelivery = recordOwedAfterDelivery;
exports.tellAboutRefunds = tellAboutRefunds;
/**
 * What happens to a goods payment when the ORDER moves: delivered, returned, cancelled, or taken
 * from its driver. Called inside the transaction that moves the order, so the money can never be
 * forgotten; the matching messages are sent after it with `tellAboutRefunds`.
 */
const client_1 = require("@prisma/client");
const prisma_1 = require("../../config/prisma");
const driverAssignment_1 = require("../../utils/driverAssignment");
const goods_payments_rules_1 = require("./goods-payments.rules");
const goods_payments_messages_1 = require("./goods-payments.messages");
const shopTitle_1 = require("../../utils/shopTitle");
/** The history is append-only: this is its only writer, and nothing updates or deletes a row. */
async function addGoodsPaymentEvent(tx, payment, event) {
    await tx.goodsPaymentEvent.create({
        data: {
            paymentId: payment.id,
            amount: payment.amount,
            type: event.type,
            side: event.side,
            actorId: event.actorId ?? null,
            note: event.note ?? null,
        },
    });
}
/**
 * The driver no longer has (or never handed over) these orders: whatever they paid for them comes
 * back. When the shop said it never got the money there is nothing it would give back, so NearCart
 * decides instead. Returns the payments to tell people about.
 */
async function openGoodsRefunds(tx, driverId, orders, reason) {
    const orderIds = orders.filter((order) => order.goodsPaymentMode).map((order) => order.id);
    if (!driverId || orderIds.length === 0)
        return [];
    // Payments from the driver's earlier turns on the same order already have a refund.
    const payments = await tx.goodsPayment.findMany({
        where: { salesOrderId: { in: orderIds }, driverId, refundStatus: null, status: { not: client_1.GoodsPaymentStatus.DUE } },
    });
    const now = new Date();
    for (const payment of payments) {
        const refused = payment.status === client_1.GoodsPaymentStatus.NOT_RECEIVED;
        await tx.goodsPayment.update({
            where: { id: payment.id },
            data: {
                refundStatus: refused ? client_1.GoodsRefundStatus.DISPUTED : client_1.GoodsRefundStatus.DUE,
                refundReason: reason,
                refundDueAt: now,
                ...(refused && !payment.disputedAt ? { disputeReason: client_1.GoodsDisputeReason.NOT_RECEIVED, disputedAt: now } : {}),
            },
        });
        await addGoodsPaymentEvent(tx, payment, { type: "REFUND_DUE", side: client_1.GoodsPaymentSide.SYSTEM, note: reason });
        if (refused) {
            await addGoodsPaymentEvent(tx, payment, {
                type: "SENT_TO_ADMIN", side: client_1.GoodsPaymentSide.SYSTEM, note: "The shop said it did not get this money",
            });
        }
    }
    return payments.map((payment) => payment.id);
}
/** The driver delivered an order the shop agreed to be paid for afterwards. */
async function recordOwedAfterDelivery(tx, order) {
    if (order.goodsPaymentMode !== client_1.GoodsPaymentMode.AFTER_DELIVERY || !order.assignedDriverId)
        return;
    const key = { salesOrderId: order.id, assignmentKey: (0, driverAssignment_1.driverAssignmentKey)(order.assignedAt) };
    const existing = await tx.goodsPayment.findUnique({ where: { salesOrderId_assignmentKey: key } });
    if (existing && existing.status !== client_1.GoodsPaymentStatus.NOT_RECEIVED)
        return;
    const payment = existing
        ? await tx.goodsPayment.update({ where: { id: existing.id }, data: { status: client_1.GoodsPaymentStatus.DUE } })
        : await tx.goodsPayment.create({
            data: {
                ...key,
                organizationId: order.organizationId,
                branchId: order.branchId,
                driverId: order.assignedDriverId,
                amount: (0, goods_payments_rules_1.goodsAmountOf)(order),
                status: client_1.GoodsPaymentStatus.DUE,
            },
        });
    await addGoodsPaymentEvent(tx, payment, { type: "OWED", side: client_1.GoodsPaymentSide.SYSTEM, note: "Pay the shop after delivery" });
}
exports.paymentPeople = {
    branch: { select: { id: true, ...shopTitle_1.shopTitleSelect } },
    driver: { select: { id: true, fullName: true, phone: true } },
    salesOrder: { select: { id: true, orderNumber: true, status: true } },
};
/** After the commit. Never throws: the money is already recorded. */
async function tellAboutRefunds(paymentIds) {
    if (paymentIds.length === 0)
        return;
    try {
        const payments = await prisma_1.prisma.goodsPayment.findMany({ where: { id: { in: paymentIds } }, include: exports.paymentPeople });
        for (const payment of payments) {
            const money = (0, goods_payments_rules_1.rupees)(payment.amount);
            const number = payment.salesOrder.orderNumber;
            if (payment.refundStatus === client_1.GoodsRefundStatus.DISPUTED) {
                (0, goods_payments_messages_1.tellDriver)(payment, "GOODS_REFUND_DUE", `${money} for order #${number}`, `${(0, shopTitle_1.shopTitle)(payment.branch)} says it never got this money, so NearCart will check it.`);
                (0, goods_payments_messages_1.tellAdmins)(payment, "Money between a driver and a shop", `Order #${number}: ${payment.driver.fullName} says ${money} was paid, ${(0, shopTitle_1.shopTitle)(payment.branch)} says no.`);
                continue;
            }
            (0, goods_payments_messages_1.tellShop)(payment, "GOODS_REFUND_DUE", `Give ${money} back to ${payment.driver.fullName}`, payment.refundReason === client_1.GoodsRefundReason.NOT_DELIVERED
                ? `Order #${number} was not delivered. Give the money back when you get the items.`
                : `${payment.driver.fullName} paid for order #${number} but will not deliver it.`);
            (0, goods_payments_messages_1.tellDriver)(payment, "GOODS_REFUND_DUE", `${(0, shopTitle_1.shopTitle)(payment.branch)} owes you ${money}`, payment.refundReason === client_1.GoodsRefundReason.NOT_DELIVERED
                ? `Bring the items of order #${number} back and get your money.`
                : `You paid for order #${number}. Get your money back from the shop.`);
        }
    }
    catch (error) {
        console.warn("[goods-payments] Failed to tell people about refunds", error);
    }
}
