"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.OPEN_REFUND_STATUSES = exports.isGoodsPaid = exports.NOT_ENOUGH_CASH = void 0;
exports.rupees = rupees;
exports.goodsAmountOf = goodsAmountOf;
exports.canPayAtPickup = canPayAtPickup;
exports.goodsPaymentModesFor = goodsPaymentModesFor;
exports.goodsPaymentModeSql = goodsPaymentModeSql;
exports.currentGoodsPayment = currentGoodsPayment;
exports.owedAtPickup = owedAtPickup;
exports.sumOwedAtPickup = sumOwedAtPickup;
exports.cashNeededNote = cashNeededNote;
exports.assertGoodsPaid = assertGoodsPaid;
exports.paymentFields = paymentFields;
exports.goodsPaymentView = goodsPaymentView;
/**
 * Owner's rule 2026-12-23: the driver pays the shop for the goods at pickup, then keeps everything
 * the customer pays at the door (see CASH_FLOW_PLAN.md). This file only decides and calculates; what
 * is written is in goods-payments.ledger.ts and goods-payments.service.ts.
 *
 * Everything hangs on `SalesOrder.goodsPaymentMode`, written when a driver is assigned. Null = the
 * flow from before, so switching this on never changes a delivery that already has a driver.
 */
const client_1 = require("@prisma/client");
const env_1 = require("../../config/env");
const ApiError_1 = require("../../utils/ApiError");
const decimal_1 = require("../../utils/decimal");
const driverAssignment_1 = require("../../utils/driverAssignment");
const orderPayment_1 = require("../../utils/orderPayment");
const PAID_STATUSES = [client_1.GoodsPaymentStatus.PAID, client_1.GoodsPaymentStatus.RECEIVED];
/** Decline reason of a driver who can't pay the shop; never counts as a missed offer. */
exports.NOT_ENOUGH_CASH = "NOT_ENOUGH_CASH";
/** Whole rupees without decimals, anything else with two. */
function rupees(amount) {
    const value = (0, decimal_1.toDecimal)(amount);
    return `₹${value.toFixed(value.isInteger() ? 0 : 2)}`;
}
/**
 * What the shop is owed for the goods. `SalesOrder.total` is exactly that in every case: accepted
 * photo items and items added later are in it, a partial order is reduced before it is confirmed,
 * the shop's own discounts and tax are applied, and NearCart's fee, coupon and loyalty are not. If
 * the shop changed a price just before the order arrived, the new price is in it, and the difference
 * with what the customer pays ends up in the driver's week with NearCart.
 * Counter sales with tax can carry fractions of a paisa, which nobody can pay.
 */
function goodsAmountOf(order) {
    return (0, decimal_1.toDecimal)(order.total).toDecimalPlaces(2);
}
/** The customer's money never goes through the driver: paid before, or paid at the counter. */
function isPaidWithoutDriver(order) {
    const payment = (0, orderPayment_1.parseOrderPayment)(order.deliveryAddress);
    return order.paymentStatus === "PAID" || (0, orderPayment_1.isPrepaidOnline)(payment) || payment?.method === "PAY_ON_PICKUP";
}
function canPayAtPickup(order) {
    return goodsAmountOf(order).greaterThan(0) && !isPaidWithoutDriver(order);
}
// ───────────────────────────── writing the mode with the assignment ─────────────────────────────
/** The mode each of these orders gets when this driver takes it. Empty while switched off. */
async function goodsPaymentModesFor(tx, orderIds, driverId) {
    const modes = new Map();
    if (!env_1.env.DRIVER_GOODS_PAYMENT_ENABLED)
        return modes;
    const driver = await tx.driver.findUnique({ where: { id: driverId }, select: { shopBranchId: true } });
    const orders = await tx.salesOrder.findMany({
        where: { id: { in: orderIds } },
        select: {
            id: true, total: true, paymentStatus: true, deliveryAddress: true, branchId: true,
            branch: { select: { ownDriverPaysAtPickup: true } },
        },
    });
    for (const order of orders) {
        const ownDriverExempt = driver?.shopBranchId === order.branchId && !order.branch.ownDriverPaysAtPickup;
        modes.set(order.id, canPayAtPickup(order) && !ownDriverExempt ? client_1.GoodsPaymentMode.AT_PICKUP : client_1.GoodsPaymentMode.NONE);
    }
    return modes;
}
/**
 * Value of "goodsPaymentMode" in the UPDATE that assigns the driver. The shop's "pay me after
 * delivery" belongs to the order, so it stays when another driver takes it.
 */
function goodsPaymentModeSql(modes) {
    if (modes.size === 0)
        return client_1.Prisma.sql `NULL`;
    const cases = [...modes].map(([orderId, mode]) => mode === client_1.GoodsPaymentMode.AT_PICKUP
        ? client_1.Prisma.sql `WHEN "id" = ${orderId} THEN CASE WHEN "goodsPaymentMode" = ${client_1.GoodsPaymentMode.AFTER_DELIVERY} THEN ${client_1.GoodsPaymentMode.AFTER_DELIVERY} ELSE ${mode} END`
        : client_1.Prisma.sql `WHEN "id" = ${orderId} THEN ${mode}`);
    return client_1.Prisma.sql `CASE ${client_1.Prisma.join(cases, " ")} ELSE NULL END`;
}
/** The payment of the driver who has the order now, among all payments ever made for it. */
function currentGoodsPayment(order, payments) {
    if (!order.assignedDriverId)
        return null;
    const key = (0, driverAssignment_1.driverAssignmentKey)(order.assignedAt);
    return (payments.find((payment) => payment.salesOrderId === order.id && payment.driverId === order.assignedDriverId && payment.assignmentKey === key) ?? null);
}
const isGoodsPaid = (payment) => payment !== null && PAID_STATUSES.includes(payment.status);
exports.isGoodsPaid = isGoodsPaid;
/** What the driver still has to pay before taking this order; 0 when nothing, or not at pickup. */
function owedAtPickup(order, payments) {
    const due = env_1.env.DRIVER_GOODS_PAYMENT_ENABLED &&
        order.goodsPaymentMode === client_1.GoodsPaymentMode.AT_PICKUP &&
        order.status === client_1.SalesOrderStatus.READY &&
        !(0, exports.isGoodsPaid)(currentGoodsPayment(order, payments));
    return due ? goodsAmountOf(order) : (0, decimal_1.toDecimal)(0);
}
function sumOwedAtPickup(orders) {
    return orders.reduce((sum, order) => sum.plus(owedAtPickup(order, order.goodsPayments)), (0, decimal_1.toDecimal)(0)).toNumber();
}
/** For the "new delivery" message, so the driver knows before opening the app. */
function cashNeededNote(orders) {
    const needed = orders
        .filter((order) => order.goodsPaymentMode === client_1.GoodsPaymentMode.AT_PICKUP)
        .reduce((sum, order) => sum.plus(goodsAmountOf(order)), (0, decimal_1.toDecimal)(0));
    return needed.isZero() ? "" : ` You need ${rupees(needed)} to pay the shop.`;
}
/** The pickup guard. A payment the shop has not answered yet is enough: its phone may be off. */
function assertGoodsPaid(order, payments) {
    const owed = owedAtPickup(order, payments);
    if (owed.isZero())
        return;
    const refused = currentGoodsPayment(order, payments)?.status === client_1.GoodsPaymentStatus.NOT_RECEIVED;
    throw ApiError_1.ApiError.conflict(refused
        ? `The shop says it did not get ${rupees(owed)}. Pay the shop, then tap Paid again.`
        : `Pay the shop ${rupees(owed)} first, then take the order.`, { code: refused ? "GOODS_PAYMENT_NOT_RECEIVED" : "GOODS_PAYMENT_REQUIRED", amount: owed.toNumber() });
}
const iso = (date) => date?.toISOString() ?? null;
function paymentFields(payment) {
    return {
        amount: (0, decimal_1.toDecimal)(payment.amount).toNumber(),
        status: payment.status,
        method: payment.method,
        paidAt: iso(payment.paidAt),
        answeredAt: iso(payment.answeredAt),
        paidTogether: payment.batchOrders && payment.batchOrders > 1 && payment.batchAmount
            ? { amount: (0, decimal_1.toDecimal)(payment.batchAmount).toNumber(), orders: payment.batchOrders }
            : null,
        refund: payment.refundStatus
            ? { status: payment.refundStatus, amount: (0, decimal_1.toDecimal)(payment.amount).toNumber(), reason: payment.refundReason }
            : null,
    };
}
/** The `goodsPayment` field of every driver and shop order. */
function goodsPaymentView(order, payments) {
    const mode = order.goodsPaymentMode;
    if (!mode)
        return null;
    const payment = currentGoodsPayment(order, payments);
    if (payment)
        return { paymentId: payment.id, mode, ...paymentFields(payment) };
    const nothing = { paymentId: null, mode, method: null, paidAt: null, answeredAt: null, paidTogether: null, refund: null };
    if (mode === client_1.GoodsPaymentMode.NONE) {
        return env_1.env.DRIVER_GOODS_PAYMENT_ENABLED ? { ...nothing, amount: 0, status: null } : null;
    }
    const stillOpen = (order.status === client_1.SalesOrderStatus.READY && env_1.env.DRIVER_GOODS_PAYMENT_ENABLED) ||
        (order.status === client_1.SalesOrderStatus.OUT_FOR_DELIVERY && mode === client_1.GoodsPaymentMode.AFTER_DELIVERY);
    return stillOpen ? { ...nothing, amount: goodsAmountOf(order).toNumber(), status: client_1.GoodsPaymentStatus.DUE } : null;
}
/** Refunds that are not finished. */
exports.OPEN_REFUND_STATUSES = [
    client_1.GoodsRefundStatus.DUE,
    client_1.GoodsRefundStatus.GIVEN,
    client_1.GoodsRefundStatus.DISPUTED,
];
