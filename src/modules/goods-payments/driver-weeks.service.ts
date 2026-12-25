/**
 * What NearCart and a driver owe each other, per week (Monday to Sunday, IST).
 *
 *   delivery part collected = what the customer paid at the door minus the goods the driver paid for
 *   balance = pay earned - delivery part collected   (> 0: NearCart owes the driver)
 *
 * Only orders of the new flow (with a goodsPaymentMode) count. A returned order brought nothing in
 * but is paid; a coupon or Saver discount lowers what came in, so NearCart covers it by itself.
 */
import { AuditAction, GoodsPaymentMode, GoodsPaymentStatus, Prisma, SalesOrderStatus } from "@prisma/client";

import { env } from "../../config/env";
import { prisma } from "../../config/prisma";
import { ApiError } from "../../utils/ApiError";
import { toDecimal } from "../../utils/decimal";
import { isUniqueConstraintError } from "../../utils/prismaErrors";
import { createAuditLog } from "../audit/audit.service";
import { FINISHED_BY_DRIVER_STATUSES } from "../sales-orders/sales-orders.service";
import { goodsAmountOf, OPEN_REFUND_STATUSES } from "./goods-payments.rules";
import { shopTitle, shopTitleSelect } from "../../utils/shopTitle";

const DAY_MS = 24 * 60 * 60_000;
const IST_MS = 5.5 * 60 * 60_000;
const PREVIOUS_WEEKS = 8;

const dayString = (time: number) => new Date(time).toISOString().slice(0, 10);

/** Monday (IST) of the week this moment is in, as YYYY-MM-DD. */
export function weekStartOf(date: Date): string {
  const ist = date.getTime() + IST_MS;
  const daysSinceMonday = (new Date(ist).getUTCDay() + 6) % 7;
  return dayString(ist - daysSinceMonday * DAY_MS);
}

const addDays = (day: string, days: number) => dayString(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS);
/** The moment that day begins in India. */
const startsAt = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) - IST_MS);
const mondayOf = (day: string) => weekStartOf(startsAt(day));

const orderSelect = {
  id: true, status: true, total: true, goodsPaymentMode: true, driverCollectedAmount: true, driverDeliveryFee: true,
  deliveredAt: true, pickedUpAt: true, assignedDriverId: true,
} satisfies Prisma.SalesOrderSelect;
type WeekOrder = Prisma.SalesOrderGetPayload<{ select: typeof orderSelect }>;

const finishedBetween = (from: string, untilExclusive: string): Prisma.SalesOrderWhereInput => ({
  goodsPaymentMode: { not: null },
  status: { in: FINISHED_BY_DRIVER_STATUSES },
  deliveredAt: { gte: startsAt(from), lt: startsAt(untilExclusive) },
});

function deliveryPart(order: WeekOrder): Prisma.Decimal {
  const collected = toDecimal(order.driverCollectedAmount);
  // Returned, or handed over by the shop itself: the driver took no money.
  if (order.status !== SalesOrderStatus.DELIVERED || !order.pickedUpAt) return toDecimal(0);
  // Nothing went through the driver's hands (prepaid, or paid at the counter).
  if (order.goodsPaymentMode === GoodsPaymentMode.NONE && collected.isZero()) return toDecimal(0);
  return collected.minus(goodsAmountOf(order));
}

function sumWeek(orders: WeekOrder[]) {
  let collected = toDecimal(0);
  let earned = toDecimal(0);
  for (const order of orders) {
    collected = collected.plus(deliveryPart(order));
    earned = earned.plus(order.driverDeliveryFee ?? env.DRIVER_DELIVERY_FEE);
  }
  return { collected, earned, balance: earned.minus(collected) };
}

const money = (value: Prisma.Decimal) => value.toDecimalPlaces(2).toNumber();

function weekView(orders: WeekOrder[], settlement: { settledAt: Date } | null | undefined) {
  const { collected, earned, balance } = sumWeek(orders);
  return {
    deliveryCollected: money(collected),
    earned: money(earned),
    balance: money(balance),
    settledAt: settlement?.settledAt.toISOString() ?? null,
  };
}

/** `GET /driver/cash/summary`: debts to shops, money to get back, and the weeks with NearCart. */
export async function getDriverCashSummary(driverId: string, now = new Date()) {
  const thisWeek = weekStartOf(now);
  const firstWeek = addDays(thisWeek, -7 * PREVIOUS_WEEKS);
  const [payments, orders, settlements] = await Promise.all([
    prisma.goodsPayment.findMany({
      where: {
        driverId,
        OR: [
          { refundStatus: { in: OPEN_REFUND_STATUSES } },
          { refundStatus: null, status: GoodsPaymentStatus.DUE },
          { refundStatus: null, status: GoodsPaymentStatus.NOT_RECEIVED, resolution: null, salesOrder: { status: SalesOrderStatus.DELIVERED } },
        ],
      },
      include: { branch: { select: shopTitleSelect }, salesOrder: { select: { id: true, orderNumber: true } } },
      orderBy: { createdAt: "asc" },
    }),
    prisma.salesOrder.findMany({
      where: { assignedDriverId: driverId, ...finishedBetween(firstWeek, addDays(thisWeek, 7)) },
      select: orderSelect,
    }),
    prisma.driverWeekSettlement.findMany({ where: { driverId, weekStart: { gte: firstWeek } } }),
  ]);

  const byShop = <TStatus extends string>(rows: typeof payments, statusOf: (row: (typeof payments)[number]) => TStatus, splitByStatus: boolean) => {
    const groups = new Map<string, { branchId: string; shopName: string; status: TStatus; total: Prisma.Decimal; orders: Array<{ id: string; orderNumber: string; amount: number; status: TStatus }> }>();
    for (const row of rows) {
      const status = statusOf(row);
      const key = splitByStatus ? `${row.branchId}:${status}` : row.branchId;
      const group = groups.get(key) ?? { branchId: row.branchId, shopName: shopTitle(row.branch), status, total: toDecimal(0), orders: [] };
      group.total = group.total.plus(row.amount);
      group.orders.push({ id: row.salesOrder.id, orderNumber: row.salesOrder.orderNumber, amount: toDecimal(row.amount).toNumber(), status });
      groups.set(key, group);
    }
    return [...groups.values()].map(({ total, status, ...group }) => ({ ...group, amount: total.toNumber(), ...(splitByStatus ? { status } : {}) }));
  };

  const week = (start: string) => ({
    start,
    end: addDays(start, 6),
    ...weekView(
      orders.filter((order) => order.deliveredAt && weekStartOf(order.deliveredAt) === start),
      settlements.find((row) => row.weekStart === start),
    ),
  });
  const starts = [...new Set(orders.map((order) => weekStartOf(order.deliveredAt!)))].filter((start) => start !== thisWeek).sort().reverse();

  return {
    owedToShops: byShop(payments.filter((row) => !row.refundStatus), (row) => row.status, false),
    refundsDue: byShop(payments.filter((row) => row.refundStatus), (row) => row.refundStatus!, true),
    week: week(thisWeek),
    previousWeeks: starts.map(week),
  };
}

async function weekItems(start: string, driverId?: string) {
  const [orders, settlements] = await Promise.all([
    prisma.salesOrder.findMany({
      where: { assignedDriverId: driverId ?? { not: null }, ...finishedBetween(start, addDays(start, 7)) },
      select: { ...orderSelect, assignedDriver: { select: { id: true, fullName: true, phone: true } } },
    }),
    prisma.driverWeekSettlement.findMany({ where: { weekStart: start, driverId } }),
  ]);
  const byDriver = new Map<string, typeof orders>();
  for (const order of orders) byDriver.set(order.assignedDriverId!, [...(byDriver.get(order.assignedDriverId!) ?? []), order]);
  return [...byDriver.values()]
    .map((own) => {
      const settlement = settlements.find((row) => row.driverId === own[0]!.assignedDriverId);
      return { driver: own[0]!.assignedDriver!, ...weekView(own, settlement), note: settlement?.note ?? null };
    })
    .sort((a, b) => a.driver.fullName.localeCompare(b.driver.fullName));
}

/** `GET /platform/cash/weeks`. */
export async function listDriverWeeks(day?: string) {
  const start = day ? mondayOf(day) : weekStartOf(new Date());
  return { start, end: addDays(start, 6), items: await weekItems(start) };
}

/** `POST /platform/cash/weeks/settle`: the money of that week changed hands. */
export async function settleDriverWeek(actorUserId: string, input: { driverId: string; weekStart: string; note?: string | null }) {
  const start = mondayOf(input.weekStart);
  if (start >= weekStartOf(new Date())) {
    throw ApiError.conflict("This week is not over yet", { code: "WEEK_NOT_OVER" });
  }
  const [item] = await weekItems(start, input.driverId);
  if (!item) throw ApiError.notFound("This driver has no deliveries in that week");
  if (item.settledAt) return item;

  try {
    await prisma.$transaction(async (tx) => {
      const settlement = await tx.driverWeekSettlement.create({
        data: { driverId: input.driverId, weekStart: start, amount: item.balance, note: input.note ?? null, settledById: actorUserId },
      });
      await createAuditLog(tx, {
        actorUserId, action: AuditAction.CREATE, entityType: "DriverWeekSettlement", entityId: settlement.id, after: settlement,
      });
    });
  } catch (error) {
    // Two taps: the first one settled it.
    if (!isUniqueConstraintError(error)) throw error;
  }
  return (await weekItems(start, input.driverId))[0]!;
}
