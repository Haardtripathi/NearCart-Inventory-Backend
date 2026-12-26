import { SalesOrderStatus } from "@prisma/client";

import { prisma } from "../../config/prisma";
import { ApiError } from "../../utils/ApiError";
import { toDecimal } from "../../utils/decimal";
import { REVENUE_STATUSES, addDays, branchWhere, dayKey, startOfDay, type BranchFilter } from "./analytics.shared";

const MAX_DAYS = 366;
const DEFAULT_DAYS = 30;
const MAX_ITEMS = 1000;
const MAX_NOT_SELLING = 50;

const NOT_COMPLETED = [SalesOrderStatus.REJECTED, SalesOrderStatus.CANCELLED, SalesOrderStatus.RETURNED] as const;

/** "2026-12-24" as midnight here (config/env.ts sets the server's clock to India time). */
function parseDay(value: string): Date {
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(year!, month! - 1, day!);
  if (dayKey(date) !== value) throw ApiError.badRequest("Choose a real date.");
  return date;
}

function readRange(from?: string, to?: string) {
  const last = to ? parseDay(to) : startOfDay(new Date());
  const first = from ? parseDay(from) : addDays(last, -(DEFAULT_DAYS - 1));
  if (first > last) throw ApiError.badRequest("The first day must be before the last day.");
  const days = Math.round((last.getTime() - first.getTime()) / 86_400_000) + 1;
  if (days > MAX_DAYS) throw ApiError.badRequest("Choose at most one year.");
  return { first, last, days, end: addDays(last, 1) };
}

/** In stock, but not one sold in the period: the most money lying on the shelf first. */
async function getNotSelling(organizationId: string, branch: BranchFilter, soldVariantIds: string[]) {
  const branchIds = branch === undefined ? null : JSON.stringify([branch].flat());
  const rows = await prisma.$queryRawUnsafe<
    Array<{ productId: string; variantId: string; productName: string; variantName: string; onHand: number | string; value: number | string; total: number | bigint }>
  >(
    `WITH sold AS (SELECT value FROM json_each(?))
     SELECT p."id" AS "productId", v."id" AS "variantId", p."name" AS "productName", v."name" AS "variantName",
            SUM(ib."onHand") AS "onHand", SUM(ib."onHand") * v."sellingPrice" AS "value", COUNT(*) OVER () AS "total"
       FROM "InventoryBalance" ib
       JOIN "ProductVariant" v ON v."id" = ib."variantId" AND v."deletedAt" IS NULL AND v."isActive" = 1
       JOIN "Product" p ON p."id" = ib."productId" AND p."deletedAt" IS NULL AND p."status" = 'ACTIVE'
      WHERE ib."organizationId" = ?
        ${branchIds ? `AND ib."branchId" IN (SELECT value FROM json_each(?))` : ""}
        AND v."stockVariantId" IS NULL
        AND v."id" NOT IN (SELECT value FROM sold)
        AND NOT EXISTS (SELECT 1 FROM "ProductVariant" size WHERE size."stockVariantId" = v."id" AND size."id" IN (SELECT value FROM sold))
      GROUP BY v."id"
     HAVING SUM(ib."onHand") > 0
      ORDER BY "value" DESC, p."name"
      LIMIT ${MAX_NOT_SELLING}`,
    ...[JSON.stringify(soldVariantIds), organizationId, ...(branchIds ? [branchIds] : [])],
  );

  return {
    total: Number(rows[0]?.total ?? 0),
    items: rows.map(({ total: _total, onHand, value, ...row }) => ({ ...row, onHand: Number(onHand), value: toDecimal(Number(value)).toFixed(2) })),
  };
}

export async function getSalesReport(organizationId: string, branch: BranchFilter, input: { from?: string; to?: string }) {
  const { first, last, days, end } = readRange(input.from, input.to);
  const previousStart = addDays(first, -days);
  // Today isn't over yet, so the period before stops at the same time of day. Otherwise every
  // morning would look like a bad day.
  const elapsed = Math.min(Date.now(), end.getTime()) - first.getTime();
  const previousEnd = elapsed > 0 ? new Date(previousStart.getTime() + elapsed) : first;
  const where = { organizationId, ...branchWhere(branch) };
  const inPeriod = { gte: first, lt: end };

  const [orders, previous, itemSums] = await Promise.all([
    prisma.salesOrder.findMany({ where: { ...where, createdAt: inPeriod }, select: { status: true, source: true, total: true, createdAt: true } }),
    prisma.salesOrder.aggregate({
      where: { ...where, status: { in: REVENUE_STATUSES }, createdAt: { gte: previousStart, lt: previousEnd } },
      _count: { _all: true },
      _sum: { total: true },
    }),
    prisma.salesOrderItem.groupBy({
      by: ["variantId"],
      where: { salesOrder: { ...where, status: { in: REVENUE_STATUSES }, createdAt: inPeriod } },
      _sum: { quantity: true, lineTotal: true },
    }),
  ]);

  const soldIds = itemSums.map((item) => item.variantId);
  const best = itemSums.sort((a, b) => toDecimal(b._sum.lineTotal ?? 0).comparedTo(toDecimal(a._sum.lineTotal ?? 0))).slice(0, MAX_ITEMS);
  const [variants, notSelling] = await Promise.all([
    prisma.productVariant.findMany({
      where: { organizationId, id: { in: best.map((item) => item.variantId) } },
      select: { id: true, name: true, sku: true, product: { select: { id: true, name: true } } },
    }),
    getNotSelling(organizationId, branch, soldIds),
  ]);
  const variantById = new Map(variants.map((variant) => [variant.id, variant]));

  const zero = () => ({ sales: 0, revenue: toDecimal(0) });
  const byDay = new Map(Array.from({ length: days }, (_, index) => [dayKey(addDays(first, index)), zero()]));
  const byHour = Array.from({ length: 24 }, () => 0);
  const bySource = new Map<string, ReturnType<typeof zero>>();
  const total = zero();

  for (const order of orders) {
    if (!REVENUE_STATUSES.includes(order.status)) continue;
    const source = bySource.get(order.source) ?? zero();
    bySource.set(order.source, source);
    for (const sum of [total, source, byDay.get(dayKey(order.createdAt))!]) {
      sum.sales += 1;
      sum.revenue = sum.revenue.plus(order.total);
    }
    byHour[order.createdAt.getHours()]! += 1;
  }

  const money = ({ sales, revenue }: ReturnType<typeof zero>) => ({ sales, revenue: revenue.toFixed(2) });
  const count = (status: SalesOrderStatus) => orders.filter((order) => order.status === status).length;

  return {
    from: dayKey(first),
    to: dayKey(last),
    totals: { ...money(total), averageOrder: total.sales ? total.revenue.div(total.sales).toFixed(2) : null },
    previous: { from: dayKey(previousStart), to: dayKey(addDays(first, -1)), sales: previous._count._all, revenue: toDecimal(previous._sum.total ?? 0).toFixed(2) },
    notCompleted: Object.fromEntries(NOT_COMPLETED.map((status) => [status, count(status)])) as Record<(typeof NOT_COMPLETED)[number], number>,
    byDay: [...byDay].map(([date, sum]) => ({ date, ...money(sum) })),
    byHour,
    bySource: [...bySource].map(([source, sum]) => ({ source, ...money(sum) })).sort((a, b) => b.sales - a.sales),
    items: best.flatMap(({ variantId, _sum }) => {
      const variant = variantById.get(variantId);
      if (!variant) return [];
      return [{
        productId: variant.product.id,
        variantId,
        productName: variant.product.name,
        variantName: variant.name,
        sku: variant.sku,
        quantity: toDecimal(_sum.quantity ?? 0).toNumber(),
        revenue: toDecimal(_sum.lineTotal ?? 0).toFixed(2),
      }];
    }),
    itemsTotal: soldIds.length,
    notSelling,
  };
}
