/**
 * Owner's rule 2026-12-23: the driver pays the shop for the goods at pickup, then keeps everything
 * the customer pays at the door (see CASH_FLOW_PLAN.md). This file only decides and calculates; what
 * is written is in goods-payments.ledger.ts and goods-payments.service.ts.
 *
 * Everything hangs on `SalesOrder.goodsPaymentMode`, written when a driver is assigned. Null = the
 * flow from before, so switching this on never changes a delivery that already has a driver.
 */
import {
  type GoodsPayment,
  GoodsPaymentMode,
  GoodsPaymentStatus,
  GoodsRefundStatus,
  Prisma,
  SalesOrderStatus,
} from "@prisma/client";

import { env } from "../../config/env";
import { ApiError } from "../../utils/ApiError";
import { toDecimal } from "../../utils/decimal";
import { driverAssignmentKey } from "../../utils/driverAssignment";
import { isPrepaidOnline, parseOrderPayment } from "../../utils/orderPayment";

const PAID_STATUSES: GoodsPaymentStatus[] = [GoodsPaymentStatus.PAID, GoodsPaymentStatus.RECEIVED];

/** Decline reason of a driver who can't pay the shop; never counts as a missed offer. */
export const NOT_ENOUGH_CASH = "NOT_ENOUGH_CASH";

/** Whole rupees without decimals, anything else with two. */
export function rupees(amount: Prisma.Decimal.Value): string {
  const value = toDecimal(amount);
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
export function goodsAmountOf(order: { total: Prisma.Decimal.Value }): Prisma.Decimal {
  return toDecimal(order.total).toDecimalPlaces(2);
}

/** The customer's money never goes through the driver: paid before, or paid at the counter. */
function isPaidWithoutDriver(order: { paymentStatus: string; deliveryAddress: unknown }): boolean {
  const payment = parseOrderPayment(order.deliveryAddress);
  return order.paymentStatus === "PAID" || isPrepaidOnline(payment) || payment?.method === "PAY_ON_PICKUP";
}

export function canPayAtPickup(order: { total: Prisma.Decimal.Value; paymentStatus: string; deliveryAddress: unknown }): boolean {
  return goodsAmountOf(order).greaterThan(0) && !isPaidWithoutDriver(order);
}

// ───────────────────────────── writing the mode with the assignment ─────────────────────────────

/** The mode each of these orders gets when this driver takes it. Empty while switched off. */
export async function goodsPaymentModesFor(
  tx: Prisma.TransactionClient,
  orderIds: string[],
  driverId: string,
): Promise<Map<string, GoodsPaymentMode>> {
  const modes = new Map<string, GoodsPaymentMode>();
  if (!env.DRIVER_GOODS_PAYMENT_ENABLED) return modes;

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
    modes.set(order.id, canPayAtPickup(order) && !ownDriverExempt ? GoodsPaymentMode.AT_PICKUP : GoodsPaymentMode.NONE);
  }
  return modes;
}

/**
 * Value of "goodsPaymentMode" in the UPDATE that assigns the driver. The shop's "pay me after
 * delivery" belongs to the order, so it stays when another driver takes it.
 */
export function goodsPaymentModeSql(modes: Map<string, GoodsPaymentMode>): Prisma.Sql {
  if (modes.size === 0) return Prisma.sql`NULL`;
  const cases = [...modes].map(([orderId, mode]) =>
    mode === GoodsPaymentMode.AT_PICKUP
      ? Prisma.sql`WHEN "id" = ${orderId} THEN CASE WHEN "goodsPaymentMode" = ${GoodsPaymentMode.AFTER_DELIVERY} THEN ${GoodsPaymentMode.AFTER_DELIVERY} ELSE ${mode} END`
      : Prisma.sql`WHEN "id" = ${orderId} THEN ${mode}`,
  );
  return Prisma.sql`CASE ${Prisma.join(cases, " ")} ELSE NULL END`;
}

// ───────────────────────────── reading ─────────────────────────────

export interface GoodsOrder {
  id: string;
  status: SalesOrderStatus;
  total: Prisma.Decimal.Value;
  goodsPaymentMode: GoodsPaymentMode | null;
  assignedDriverId: string | null;
  assignedAt: Date | null;
}

/** The payment of the driver who has the order now, among all payments ever made for it. */
export function currentGoodsPayment(order: GoodsOrder, payments: GoodsPayment[]): GoodsPayment | null {
  if (!order.assignedDriverId) return null;
  const key = driverAssignmentKey(order.assignedAt);
  return (
    payments.find(
      (payment) =>
        payment.salesOrderId === order.id && payment.driverId === order.assignedDriverId && payment.assignmentKey === key,
    ) ?? null
  );
}

export const isGoodsPaid = (payment: { status: GoodsPaymentStatus } | null) => payment !== null && PAID_STATUSES.includes(payment.status);

/** What the driver still has to pay before taking this order; 0 when nothing, or not at pickup. */
export function owedAtPickup(order: GoodsOrder, payments: GoodsPayment[]): Prisma.Decimal {
  const due =
    env.DRIVER_GOODS_PAYMENT_ENABLED &&
    order.goodsPaymentMode === GoodsPaymentMode.AT_PICKUP &&
    order.status === SalesOrderStatus.READY &&
    !isGoodsPaid(currentGoodsPayment(order, payments));
  return due ? goodsAmountOf(order) : toDecimal(0);
}

export function sumOwedAtPickup(orders: Array<GoodsOrder & { goodsPayments: GoodsPayment[] }>): number {
  return orders.reduce((sum, order) => sum.plus(owedAtPickup(order, order.goodsPayments)), toDecimal(0)).toNumber();
}

/** For the "new delivery" message, so the driver knows before opening the app. */
export function cashNeededNote(orders: Array<{ total: Prisma.Decimal.Value; goodsPaymentMode: GoodsPaymentMode | null }>): string {
  const needed = orders
    .filter((order) => order.goodsPaymentMode === GoodsPaymentMode.AT_PICKUP)
    .reduce((sum, order) => sum.plus(goodsAmountOf(order)), toDecimal(0));
  return needed.isZero() ? "" : ` You need ${rupees(needed)} to pay the shop.`;
}

/** The pickup guard. A payment the shop has not answered yet is enough: its phone may be off. */
export function assertGoodsPaid(order: GoodsOrder, payments: GoodsPayment[]): void {
  const owed = owedAtPickup(order, payments);
  if (owed.isZero()) return;
  const refused = currentGoodsPayment(order, payments)?.status === GoodsPaymentStatus.NOT_RECEIVED;
  throw ApiError.conflict(
    refused
      ? `The shop says it did not get ${rupees(owed)}. Pay the shop, then tap Paid again.`
      : `Pay the shop ${rupees(owed)} first, then take the order.`,
    { code: refused ? "GOODS_PAYMENT_NOT_RECEIVED" : "GOODS_PAYMENT_REQUIRED", amount: owed.toNumber() },
  );
}

const iso = (date: Date | null) => date?.toISOString() ?? null;

export function paymentFields(payment: GoodsPayment) {
  return {
    amount: toDecimal(payment.amount).toNumber(),
    status: payment.status,
    method: payment.method,
    paidAt: iso(payment.paidAt),
    answeredAt: iso(payment.answeredAt),
    paidTogether:
      payment.batchOrders && payment.batchOrders > 1 && payment.batchAmount
        ? { amount: toDecimal(payment.batchAmount).toNumber(), orders: payment.batchOrders }
        : null,
    refund: payment.refundStatus
      ? { status: payment.refundStatus, amount: toDecimal(payment.amount).toNumber(), reason: payment.refundReason }
      : null,
  };
}

/** The `goodsPayment` field of every driver and shop order. */
export function goodsPaymentView(order: GoodsOrder, payments: GoodsPayment[]) {
  const mode = order.goodsPaymentMode;
  if (!mode) return null;

  const payment = currentGoodsPayment(order, payments);
  if (payment) return { paymentId: payment.id, mode, ...paymentFields(payment) };

  const nothing = { paymentId: null, mode, method: null, paidAt: null, answeredAt: null, paidTogether: null, refund: null };
  if (mode === GoodsPaymentMode.NONE) {
    return env.DRIVER_GOODS_PAYMENT_ENABLED ? { ...nothing, amount: 0, status: null } : null;
  }
  const stillOpen =
    (order.status === SalesOrderStatus.READY && env.DRIVER_GOODS_PAYMENT_ENABLED) ||
    (order.status === SalesOrderStatus.OUT_FOR_DELIVERY && mode === GoodsPaymentMode.AFTER_DELIVERY);
  return stillOpen ? { ...nothing, amount: goodsAmountOf(order).toNumber(), status: GoodsPaymentStatus.DUE } : null;
}

/** Refunds that are not finished. */
export const OPEN_REFUND_STATUSES: GoodsRefundStatus[] = [
  GoodsRefundStatus.DUE,
  GoodsRefundStatus.GIVEN,
  GoodsRefundStatus.DISPUTED,
];
