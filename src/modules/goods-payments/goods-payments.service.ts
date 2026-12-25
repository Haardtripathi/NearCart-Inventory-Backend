/**
 * The driver pays the shop, the shop answers, and money comes back when an order does not reach the
 * customer. Every change is one guarded UPDATE that names the state it expects, so two taps, two
 * staff phones or a repeated call after a lost reply change nothing the second time.
 */
import { randomUUID } from "node:crypto";

import {
  AuditAction,
  DriverDispatchMode,
  type GoodsPayment,
  GoodsDisputeReason,
  type GoodsPaymentMethod,
  GoodsPaymentMode,
  GoodsPaymentSide,
  GoodsPaymentStatus,
  GoodsRefundStatus,
  Prisma,
  SalesOrderStatus,
} from "@prisma/client";

import { env } from "../../config/env";
import { prisma } from "../../config/prisma";
import { ApiError } from "../../utils/ApiError";
import { toDecimal } from "../../utils/decimal";
import { driverAssignmentKey } from "../../utils/driverAssignment";
import { toNullableJsonValue } from "../../utils/json";
import { buildPagination, getPagination } from "../../utils/pagination";
import { createAuditLog } from "../audit/audit.service";
import { runDispatch } from "../dispatch/dispatch.service";
import { findAcceptedTripIds, resolveDriverAcceptance } from "../driver-orders/driver-orders.service";
import { getSalesOrderById, parseDeclinedDriverIds } from "../sales-orders/sales-orders.service";
import { addGoodsPaymentEvent, paymentPeople } from "./goods-payments.ledger";
import { tellAdmins, tellDriver, tellShop } from "./goods-payments.messages";
import {
  canPayAtPickup,
  currentGoodsPayment,
  goodsAmountOf,
  goodsPaymentView,
  isGoodsPaid,
  NOT_ENOUGH_CASH,
  OPEN_REFUND_STATUSES,
  paymentFields,
  rupees,
} from "./goods-payments.rules";
import { shopTitle, shopTitleSelect } from "../../utils/shopTitle";

const TRANSACTION = { maxWait: 10_000, timeout: 20_000 } as const;
const ANSWER_WAIT_MS = 24 * 60 * 60_000;

const conflict = (code: string, message: string, extra: object = {}) => ApiError.conflict(message, { code, ...extra });
const numbers = (orders: Array<{ orderNumber: string }>) => orders.map((order) => `#${order.orderNumber}`).join(", ");

// ───────────────────────────── driver ─────────────────────────────

type PayableOrder = Prisma.SalesOrderGetPayload<{ include: { goodsPayments: true; branch: { select: typeof shopTitleSelect } } }>;

/** What this driver may pay for the order right now; null = nothing. */
function amountToPay(order: PayableOrder, payment: GoodsPayment | null): Prisma.Decimal | null {
  if (payment?.refundStatus) return null;
  if (payment?.status === GoodsPaymentStatus.DUE) return toDecimal(payment.amount);
  const withDriver =
    order.status === SalesOrderStatus.READY ||
    order.status === SalesOrderStatus.OUT_FOR_DELIVERY ||
    order.status === SalesOrderStatus.DELIVERED;
  if (!withDriver || (order.status === SalesOrderStatus.READY && order.goodsPaymentMode !== GoodsPaymentMode.AT_PICKUP)) return null;
  // The shop said "not received": the driver can pay again, also after leaving with the goods.
  if (payment?.status === GoodsPaymentStatus.NOT_RECEIVED) return goodsAmountOf(order);
  return !payment && order.status === SalesOrderStatus.READY && env.DRIVER_GOODS_PAYMENT_ENABLED ? goodsAmountOf(order) : null;
}

async function assertAccepted(orders: PayableOrder[]) {
  const waiting = orders.filter((order) => order.status === SalesOrderStatus.READY);
  const [accepted, trips] = await Promise.all([resolveDriverAcceptance(waiting), findAcceptedTripIds(waiting)]);
  if (waiting.some((order) => !accepted.get(order.id) && !(order.deliveryTripId && trips.has(order.deliveryTripId)))) {
    throw conflict("NOT_ACCEPTED", "Accept this delivery before you pay the shop");
  }
}

/** `POST /driver/orders/goods-payments`: "I paid the shop", for all orders of one shop in one go. */
export async function payShop(driverId: string, input: { orderIds: string[]; method: GoodsPaymentMethod; amount: number }) {
  const orderIds = [...new Set(input.orderIds)];
  const include = { goodsPayments: true, branch: { select: shopTitleSelect } } as const;
  const mine = { id: { in: orderIds }, assignedDriverId: driverId };

  const found = await prisma.salesOrder.findMany({ where: mine, include });
  if (found.length !== orderIds.length) throw ApiError.notFound("Order not found or not assigned to you");
  if (new Set(found.map((order) => order.branchId)).size > 1) {
    throw ApiError.badRequest("Pay one shop at a time", { code: "DIFFERENT_SHOPS" });
  }
  await assertAccepted(found);

  const { orders, paid, total } = await prisma.$transaction(async (tx) => {
    // A write first: from here on nobody can cancel, reassign or pay these orders until we are done.
    const { count } = await tx.salesOrder.updateMany({ where: mine, data: { assignedDriverId: driverId } });
    if (count !== orderIds.length) throw ApiError.notFound("Order not found or not assigned to you");

    const orders = await tx.salesOrder.findMany({ where: mine, include, orderBy: { orderNumber: "asc" } });
    const open: Array<{ order: PayableOrder; payment: GoodsPayment | null; amount: Prisma.Decimal }> = [];
    for (const order of orders) {
      const payment = currentGoodsPayment(order, order.goodsPayments);
      if (isGoodsPaid(payment) && !payment?.refundStatus) continue;
      const amount = amountToPay(order, payment);
      if (!amount) throw conflict("NOTHING_TO_PAY", `There is nothing to pay for order #${order.orderNumber} now. Refresh the order.`);
      open.push({ order, payment, amount });
    }
    const total = open.reduce((sum, entry) => sum.plus(entry.amount), toDecimal(0));
    // Everything paid already: the app is repeating a call whose answer got lost.
    if (open.length === 0) return { orders, paid: [], total };
    if (!total.equals(toDecimal(input.amount))) {
      throw conflict("GOODS_AMOUNT_CHANGED", `The amount changed. Pay the shop ${rupees(total)}.`, { amount: total.toNumber() });
    }

    const batch = { batchId: randomUUID(), batchAmount: total, batchOrders: open.length };
    const paid: GoodsPayment[] = [];
    for (const { order, payment, amount } of open) {
      const now = new Date();
      const data = {
        ...batch, amount, method: input.method, status: GoodsPaymentStatus.PAID, paidAt: now,
        answeredAt: null, answeredById: null, resolution: null,
      };
      const row = payment
        ? await tx.goodsPayment.update({ where: { id: payment.id }, data })
        : await tx.goodsPayment.create({
            data: {
              ...data, salesOrderId: order.id, organizationId: order.organizationId, branchId: order.branchId,
              driverId, assignmentKey: driverAssignmentKey(order.assignedAt),
            },
          });
      await addGoodsPaymentEvent(tx, row, { type: "PAID", side: GoodsPaymentSide.DRIVER, actorId: driverId, note: input.method });
      await createAuditLog(tx, {
        organizationId: order.organizationId, action: AuditAction.UPDATE, entityType: "SalesOrder", entityId: order.id,
        meta: { event: "GOODS_PAID", driverId, paymentId: row.id, amount: amount.toString(), method: input.method },
      });
      paid.push(row);
    }
    return { orders: await tx.salesOrder.findMany({ where: mine, include, orderBy: { orderNumber: "asc" } }), paid, total };
  }, TRANSACTION);

  if (paid.length > 0) {
    const driver = await prisma.driver.findUnique({ where: { id: driverId }, select: { fullName: true } });
    const name = driver?.fullName ?? "the driver";
    const paidOrders = orders.filter((order) => paid.some((payment) => payment.salesOrderId === order.id));
    tellShop(
      paid[0]!, "GOODS_PAID", `Did you get ${rupees(total)} from ${name}?`,
      `${paidOrders.length > 1 ? "Orders" : "Order"} ${numbers(paidOrders)}, ${input.method === "UPI" ? "by UPI" : "in cash"}. Tap to answer.`,
    );
  }

  const settled = orders.map((order) => ({ order, view: goodsPaymentView(order, order.goodsPayments) }));
  return {
    amount: settled.reduce((sum, { view }) => sum.plus(view?.amount ?? 0), toDecimal(0)).toNumber(),
    method: settled[0]?.view?.method ?? input.method,
    orders: settled.map(({ order, view }) => ({ id: order.id, orderNumber: order.orderNumber, goodsPayment: view })),
  };
}

/** `POST /driver/orders/goods-payments/refund-answer`: did the shop give the money back? */
export async function answerRefund(driverId: string, input: { orderIds: string[]; received: boolean }) {
  const orderIds = [...new Set(input.orderIds)];
  const refunds = await prisma.goodsPayment.findMany({
    where: { driverId, salesOrderId: { in: orderIds }, refundStatus: { not: null } },
  });
  if (orderIds.some((id) => !refunds.some((refund) => refund.salesOrderId === id))) {
    throw conflict("NO_REFUND_DUE", "No money has to come back for this order");
  }

  const answered = await prisma.$transaction(async (tx) => {
    const changed: string[] = [];
    for (const refund of refunds) {
      const { count } = await tx.goodsPayment.updateMany({
        where: {
          id: refund.id,
          refundStatus: { in: input.received ? OPEN_REFUND_STATUSES : [GoodsRefundStatus.DUE, GoodsRefundStatus.GIVEN] },
        },
        data: input.received
          ? { refundStatus: GoodsRefundStatus.RECEIVED, refundAnsweredAt: new Date(), disputeReason: null, disputedAt: null }
          : {
              refundStatus: GoodsRefundStatus.DISPUTED, refundAnsweredAt: new Date(),
              disputeReason: GoodsDisputeReason.REFUND_DISPUTED, disputedAt: refund.disputedAt ?? new Date(),
            },
      });
      if (count === 0) continue;
      changed.push(refund.id);
      await addGoodsPaymentEvent(tx, refund, {
        type: input.received ? "REFUND_RECEIVED" : "REFUND_NOT_RECEIVED", side: GoodsPaymentSide.DRIVER, actorId: driverId,
      });
      await createAuditLog(tx, {
        organizationId: refund.organizationId, action: AuditAction.UPDATE, entityType: "SalesOrder", entityId: refund.salesOrderId,
        meta: { event: input.received ? "GOODS_REFUND_RECEIVED" : "GOODS_REFUND_DISPUTED", driverId, paymentId: refund.id },
      });
    }
    if (changed.length === 0 && !input.received) {
      const disputed = await tx.goodsPayment.count({ where: { id: { in: refunds.map(({ id }) => id) }, refundStatus: GoodsRefundStatus.DISPUTED } });
      if (disputed === 0) throw conflict("REFUND_ALREADY_RECEIVED", "You already said that you got this money back");
    }
    return changed;
  }, TRANSACTION);

  if (!input.received && answered.length > 0) {
    const rows = await prisma.goodsPayment.findMany({ where: { id: { in: answered } }, include: paymentPeople });
    for (const row of rows) {
      const text = `Order #${row.salesOrder.orderNumber}: ${row.driver.fullName} did not get ${rupees(row.amount)} back from ${shopTitle(row.branch)}.`;
      tellShop(row, "GOODS_REFUND_DISPUTED", `${row.driver.fullName} did not get ${rupees(row.amount)} back`, `Order #${row.salesOrder.orderNumber}. NearCart will check it with you.`);
      tellAdmins(row, "Money was not given back", text);
    }
  }
}

// ───────────────────────────── shop ─────────────────────────────

export interface ShopActor {
  organizationId: string;
  orderId: string;
  userId: string;
}

/** The payment a shop action means: the named one, else the current driver's, else the only one. */
async function pickPayment(actor: ShopActor, paymentId: string | undefined, about: "ANSWER" | "REFUND"): Promise<GoodsPayment | null> {
  const order = await prisma.salesOrder.findFirst({
    where: { id: actor.orderId, organizationId: actor.organizationId },
    include: { goodsPayments: true },
  });
  if (!order) throw ApiError.notFound("Sales order not found");
  if (paymentId) {
    const named = order.goodsPayments.find((payment) => payment.id === paymentId);
    if (!named) throw ApiError.notFound("Payment not found");
    return named;
  }
  if (about === "ANSWER" && order.assignedDriverId) return currentGoodsPayment(order, order.goodsPayments);

  const refunds = order.goodsPayments.filter((payment) => payment.refundStatus);
  const open = refunds.filter((payment) => payment.refundStatus !== GoodsRefundStatus.RECEIVED);
  const choices = about === "ANSWER" ? order.goodsPayments : open.length > 0 ? open : refunds.slice(-1);
  if (choices.length > 1) throw conflict("CHOOSE_PAYMENT", "More than one driver paid for this order. Open it from the money list.");
  return choices[0] ?? null;
}

/**
 * `POST /sales-orders/:id/goods-payment/answer`. Counts for everything paid with that handover. Money
 * a driver owes since delivery can be answered with "received" before the driver taps anything: only
 * the shop loses if that is wrong.
 */
export async function answerGoodsPayment(actor: ShopActor, input: { received: boolean; paymentId?: string }): Promise<void> {
  const target = await pickPayment(actor, input.paymentId, "ANSWER");
  if (!target || (target.status === GoodsPaymentStatus.DUE && !input.received)) throw conflict("GOODS_NOT_PAID", "The driver has not paid yet");
  const batch = target.batchId && target.status !== GoodsPaymentStatus.DUE ? await prisma.goodsPayment.findMany({ where: { batchId: target.batchId } }) : [target];

  const changed = await prisma.$transaction(async (tx) => {
    const changed: Array<Prisma.GoodsPaymentGetPayload<{ include: { salesOrder: true } }>> = [];
    for (const { id } of batch) {
      const now = new Date();
      const { count } = await tx.goodsPayment.updateMany({
        where: input.received
          ? { id, status: { not: GoodsPaymentStatus.RECEIVED } }
          : {
              id, status: GoodsPaymentStatus.PAID,
              OR: [{ refundStatus: null }, { refundStatus: { in: [GoodsRefundStatus.DUE, GoodsRefundStatus.DISPUTED] } }],
            },
        data: {
          status: input.received ? GoodsPaymentStatus.RECEIVED : GoodsPaymentStatus.NOT_RECEIVED,
          answeredAt: now, answeredById: actor.userId,
        },
      });
      if (count === 0) continue;

      const payment = await tx.goodsPayment.findUniqueOrThrow({ where: { id }, include: { salesOrder: true } });
      const type = input.received ? "RECEIVED" : "NOT_RECEIVED";
      await addGoodsPaymentEvent(tx, payment, { type, side: GoodsPaymentSide.SHOP, actorId: actor.userId });
      await createAuditLog(tx, {
        organizationId: actor.organizationId, actorUserId: actor.userId, action: AuditAction.UPDATE,
        entityType: "SalesOrder", entityId: payment.salesOrderId,
        meta: { event: `GOODS_${type}`, paymentId: id, driverId: payment.driverId, amount: payment.amount.toString() },
      });

      if (input.received) {
        // The "no" is taken back: nothing left to check, and an open refund is the shop's again.
        const checked = payment.disputeReason === GoodsDisputeReason.NOT_RECEIVED || payment.disputeReason === GoodsDisputeReason.NO_ANSWER;
        const refundAgain =
          (checked && payment.refundStatus === GoodsRefundStatus.DISPUTED) || (payment.refundReason !== null && payment.refundStatus === null);
        await tx.goodsPayment.update({
          where: { id },
          data: {
            paidAt: payment.paidAt ?? now,
            ...(checked ? { disputeReason: null, disputedAt: null } : {}),
            ...(refundAgain ? { refundStatus: GoodsRefundStatus.DUE, refundDueAt: now } : {}),
          },
        });
      } else if (payment.refundStatus || payment.salesOrder.status !== SalesOrderStatus.READY) {
        // The goods are gone (or the order is over): the driver can't just pay again at the counter.
        await tx.goodsPayment.update({
          where: { id },
          data: {
            disputeReason: GoodsDisputeReason.NOT_RECEIVED, disputedAt: payment.disputedAt ?? now,
            ...(payment.refundStatus ? { refundStatus: GoodsRefundStatus.DISPUTED } : {}),
          },
        });
        await addGoodsPaymentEvent(tx, payment, { type: "SENT_TO_ADMIN", side: GoodsPaymentSide.SYSTEM });
        payment.disputedAt = now;
      }
      changed.push(payment);
    }

    if (changed.length === 0) {
      const current = await tx.goodsPayment.findUniqueOrThrow({ where: { id: target.id } });
      if (!input.received && current.status === GoodsPaymentStatus.RECEIVED) {
        throw conflict("GOODS_ALREADY_RECEIVED", "Your shop already said that it got this money. Ask NearCart if that is wrong.");
      }
    }
    return changed;
  }, TRANSACTION);

  if (changed.length === 0) return;
  const total = rupees(changed.reduce((sum, payment) => sum.plus(payment.amount), toDecimal(0)));
  const branch = await prisma.branch.findUnique({ where: { id: target.branchId }, select: { name: true } });
  const shop = branch?.name ?? "The shop";
  const checked = changed.find((payment) => payment.disputedAt);
  if (input.received) {
    tellDriver(target, "GOODS_RECEIVED", `${shop} got ${total}`, "You can take the order now.");
  } else {
    tellDriver(
      target, "GOODS_NOT_RECEIVED", `${shop} says it did not get ${total}`,
      checked ? "NearCart will check this with you and the shop." : "Pay the shop, then tap Paid again.",
    );
    if (checked) tellAdmins(checked, "Money between a driver and a shop", `${shop} says it did not get ${total} for order ${numbers(changed.map(({ salesOrder }) => salesOrder))}.`);
  }
}

/** `POST /sales-orders/:id/goods-payment/refund-given`. */
export async function giveRefund(actor: ShopActor, input: { paymentId?: string }): Promise<void> {
  const target = await pickPayment(actor, input.paymentId, "REFUND");
  if (!target?.refundStatus) throw conflict("NO_REFUND_DUE", "No money has to go back for this order");

  const given = await prisma.$transaction(async (tx) => {
    const now = new Date();
    const { count } = await tx.goodsPayment.updateMany({
      where: { id: target.id, refundStatus: { in: [GoodsRefundStatus.DUE, GoodsRefundStatus.DISPUTED] } },
      data: { refundStatus: GoodsRefundStatus.GIVEN, refundGivenAt: now, refundGivenById: actor.userId },
    });
    if (count === 0) return null;
    const payment = await tx.goodsPayment.findUniqueOrThrow({ where: { id: target.id }, include: paymentPeople });
    await tx.goodsPayment.update({
      where: { id: payment.id },
      data: {
        // A shop that gives the money back did get it.
        ...(payment.status === GoodsPaymentStatus.RECEIVED
          ? {}
          : { status: GoodsPaymentStatus.RECEIVED, answeredAt: now, answeredById: actor.userId }),
        // Only the driver's own "I did not get it back" stays open until the driver or NearCart ends it.
        ...(payment.disputeReason === GoodsDisputeReason.REFUND_DISPUTED ? {} : { disputeReason: null, disputedAt: null }),
      },
    });
    await addGoodsPaymentEvent(tx, payment, { type: "REFUND_GIVEN", side: GoodsPaymentSide.SHOP, actorId: actor.userId });
    await createAuditLog(tx, {
      organizationId: actor.organizationId, actorUserId: actor.userId, action: AuditAction.UPDATE,
      entityType: "SalesOrder", entityId: payment.salesOrderId,
      meta: { event: "GOODS_REFUND_GIVEN", paymentId: payment.id, driverId: payment.driverId, amount: payment.amount.toString() },
    });
    return payment;
  }, TRANSACTION);

  if (given) {
    tellDriver(given, "GOODS_REFUND_GIVEN", `Did you get ${rupees(given.amount)} back from ${shopTitle(given.branch)}?`, `For order #${given.salesOrder.orderNumber}. Tap to answer.`);
  }
}

/** Drivers who turned this order down only because they had too little cash. */
async function cashDecliners(orderId: string): Promise<string[]> {
  const rows = await prisma.auditLog.findMany({
    where: { action: AuditAction.ORDER_DRIVER_DECLINE, entityType: "SalesOrder", entityId: orderId },
    select: { meta: true },
  });
  return rows.flatMap(({ meta }) => {
    const value = (typeof meta === "string" ? JSON.parse(meta) : meta) as { reason?: string; driverId?: string } | null;
    return value?.reason === NOT_ENOUGH_CASH && value.driverId ? [value.driverId] : [];
  });
}

/** `POST /sales-orders/:id/goods-payment/allow-after-delivery`: the shop trusts the driver with the goods. */
export async function allowPayAfterDelivery(actor: ShopActor): Promise<void> {
  const order = await getSalesOrderById(actor.organizationId, actor.orderId);
  if (order.goodsPaymentMode === GoodsPaymentMode.AFTER_DELIVERY) return;
  const applies =
    env.DRIVER_GOODS_PAYMENT_ENABLED &&
    canPayAtPickup(order) &&
    (order.goodsPaymentMode === GoodsPaymentMode.AT_PICKUP || (!order.goodsPaymentMode && !order.assignedDriverId));
  if (!applies) throw conflict("NOTHING_TO_PAY", "The driver has nothing to pay for this order");
  if (order.status !== SalesOrderStatus.READY) throw conflict("GOODS_ALREADY_PAID", "This order is no longer waiting for its driver");

  // They can take it now, so they may be asked again.
  const again = order.assignedDriverId ? [] : await cashDecliners(order.id);
  await prisma.$transaction(async (tx) => {
    const { count } = await tx.salesOrder.updateMany({
      where: {
        id: order.id, organizationId: actor.organizationId, status: SalesOrderStatus.READY,
        assignedDriverId: order.assignedDriverId, assignedAt: order.assignedAt, goodsPaymentMode: order.goodsPaymentMode,
      },
      data: {
        goodsPaymentMode: GoodsPaymentMode.AFTER_DELIVERY,
        ...(again.length > 0
          ? { declinedByDriverIds: toNullableJsonValue(parseDeclinedDriverIds(order.declinedByDriverIds).filter((id) => !again.includes(id))) }
          : {}),
      },
    });
    if (count === 0) throw ApiError.conflict("This order just changed. Open it again.");
    const payments = await tx.goodsPayment.findMany({ where: { salesOrderId: order.id } });
    if (isGoodsPaid(currentGoodsPayment(order, payments))) throw conflict("GOODS_ALREADY_PAID", "The driver has already paid for this order");
    await createAuditLog(tx, {
      organizationId: actor.organizationId, actorUserId: actor.userId, action: AuditAction.UPDATE,
      entityType: "SalesOrder", entityId: order.id, meta: { event: "GOODS_PAY_AFTER_DELIVERY", amount: goodsAmountOf(order).toString() },
    });
  }, TRANSACTION);

  if (order.assignedDriverId) {
    const branch = await prisma.branch.findUniqueOrThrow({ where: { id: order.branchId }, select: shopTitleSelect });
    tellDriver(
      { salesOrderId: order.id, driverId: order.assignedDriverId }, "GOODS_PAY_LATER", "Pay the shop after delivery",
      `${shopTitle(branch)} lets you take order #${order.orderNumber} now. Pay ${rupees(goodsAmountOf(order))} after you delivered it.`,
    );
  } else if (order.driverDispatchMode !== DriverDispatchMode.OWN_DRIVER) {
    await runDispatch("pay-after-delivery", { orderIds: [order.id] });
  }
}

const listInclude = { ...paymentPeople, salesOrder: { select: { id: true, orderNumber: true, status: true, goodsPaymentMode: true } } } as const;
type ListRow = Prisma.GoodsPaymentGetPayload<{ include: typeof listInclude }>;

/** What the shop should do about a payment. */
function shopTodo(row: ListRow): "ANSWER" | "GIVE_BACK" | "WAIT_FOR_DRIVER" | null {
  if (row.refundStatus) {
    if (row.refundStatus === GoodsRefundStatus.DUE) return "GIVE_BACK";
    return row.refundStatus === GoodsRefundStatus.GIVEN ? "WAIT_FOR_DRIVER" : null;
  }
  if (row.status === GoodsPaymentStatus.PAID) return "ANSWER";
  if (row.status === GoodsPaymentStatus.DUE) return "WAIT_FOR_DRIVER";
  return row.status === GoodsPaymentStatus.NOT_RECEIVED && !row.disputedAt && !row.resolution ? "WAIT_FOR_DRIVER" : null;
}

/** `GET /goods-payments`: the shop's money with drivers. */
export async function listGoodsPayments(
  organizationId: string,
  query: { state: "open" | "all"; page: number; limit: number; branchId?: string | string[] },
) {
  const { page, limit, skip } = getPagination(query.page, query.limit);
  const scope: Prisma.GoodsPaymentWhereInput = {
    organizationId,
    ...(query.branchId ? { branchId: Array.isArray(query.branchId) ? { in: query.branchId } : query.branchId } : {}),
  };
  const waitingForAnswer = { refundStatus: null, status: GoodsPaymentStatus.PAID };
  const owedAfterDelivery = { refundStatus: null, status: GoodsPaymentStatus.DUE };
  const refundsToGive = { refundStatus: GoodsRefundStatus.DUE };
  const where: Prisma.GoodsPaymentWhereInput =
    query.state === "all"
      ? scope
      : {
          ...scope,
          OR: [
            waitingForAnswer,
            owedAfterDelivery,
            { refundStatus: { in: OPEN_REFUND_STATUSES } },
            { disputedAt: { not: null } },
            { refundStatus: null, status: GoodsPaymentStatus.NOT_RECEIVED, resolution: null },
          ],
        };

  // Added up here, not by SQLite: it would add decimals as floating point numbers.
  const total = async (filter: Prisma.GoodsPaymentWhereInput) => {
    const rows = await prisma.goodsPayment.findMany({ where: { ...scope, ...filter }, select: { amount: true } });
    return rows.reduce((sum, row) => sum.plus(row.amount), toDecimal(0)).toNumber();
  };
  const [rows, totalItems, waiting, owed, refunds] = await Promise.all([
    prisma.goodsPayment.findMany({ where, include: listInclude, orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip, take: limit }),
    prisma.goodsPayment.count({ where }),
    total(waitingForAnswer),
    total(owedAfterDelivery),
    total(refundsToGive),
  ]);

  return {
    items: rows.map((row) => ({
      id: row.id,
      order: { id: row.salesOrder.id, orderNumber: row.salesOrder.orderNumber, status: row.salesOrder.status },
      branch: row.branch,
      driver: row.driver,
      mode: row.salesOrder.goodsPaymentMode,
      ...paymentFields(row),
      todo: shopTodo(row),
      withNearCart: row.disputedAt !== null,
      createdAt: row.createdAt.toISOString(),
    })),
    totals: { waitingForAnswer: waiting, owedAfterDelivery: owed, refundsToGive: refunds },
    pagination: buildPagination(page, limit, totalItems),
  };
}

/** `goodsPayment` for the shop's own order responses, which don't load the payments themselves. */
export async function goodsPaymentViews(orders: Array<Parameters<typeof goodsPaymentView>[0]>) {
  const ids = orders.filter((order) => order.goodsPaymentMode).map((order) => order.id);
  const payments = ids.length > 0 ? await prisma.goodsPayment.findMany({ where: { salesOrderId: { in: ids } } }) : [];
  return new Map(orders.map((order) => [order.id, goodsPaymentView(order, payments)]));
}

// ───────────────────────────── the 24 hour check ─────────────────────────────

const SWEEP_LIMIT = 200;

/** Money nobody answered for within a day goes to NearCart. Runs from jobs/goods-payment-sweep.ts. */
export async function sweepGoodsPayments(now = new Date()): Promise<{ sentToAdmin: number }> {
  const before = new Date(now.getTime() - ANSWER_WAIT_MS);
  const checks: Array<{ reason: GoodsDisputeReason; where: Prisma.GoodsPaymentWhereInput }> = [
    { reason: GoodsDisputeReason.NO_ANSWER, where: { refundStatus: null, status: GoodsPaymentStatus.PAID, paidAt: { lte: before } } },
    { reason: GoodsDisputeReason.REFUND_NOT_GIVEN, where: { refundStatus: GoodsRefundStatus.DUE, refundDueAt: { lte: before } } },
    { reason: GoodsDisputeReason.REFUND_NO_ANSWER, where: { refundStatus: GoodsRefundStatus.GIVEN, refundGivenAt: { lte: before } } },
  ];

  let sentToAdmin = 0;
  for (const { reason, where } of checks) {
    const late = await prisma.goodsPayment.findMany({ where: { ...where, disputedAt: null }, take: SWEEP_LIMIT });
    for (const payment of late) {
      try {
        sentToAdmin += await prisma.$transaction(async (tx) => {
          const { count } = await tx.goodsPayment.updateMany({
            where: { ...where, id: payment.id, disputedAt: null },
            data: { disputeReason: reason, disputedAt: now },
          });
          if (count === 1) await addGoodsPaymentEvent(tx, payment, { type: "SENT_TO_ADMIN", side: GoodsPaymentSide.SYSTEM, note: reason });
          return count;
        }, TRANSACTION);
      } catch (error) {
        console.warn(`[goods-payments] Failed to send payment ${payment.id} to NearCart`, error);
      }
    }
  }
  if (sentToAdmin > 0) {
    tellAdmins(null, "Money between drivers and shops", `${sentToAdmin} payment${sentToAdmin === 1 ? " has" : "s have"} had no answer for a day.`);
  }
  return { sentToAdmin };
}
