"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.getSalesReport = getSalesReport;
const client_1 = require("@prisma/client");
const prisma_1 = require("../../config/prisma");
const ApiError_1 = require("../../utils/ApiError");
const decimal_1 = require("../../utils/decimal");
const analytics_shared_1 = require("./analytics.shared");
const MAX_DAYS = 366;
const DEFAULT_DAYS = 30;
const MAX_ITEMS = 1000;
const MAX_NOT_SELLING = 50;
const NOT_COMPLETED = [client_1.SalesOrderStatus.REJECTED, client_1.SalesOrderStatus.CANCELLED, client_1.SalesOrderStatus.RETURNED];
/** "2026-12-24" as midnight here (config/env.ts sets the server's clock to India time). */
function parseDay(value) {
    const [year, month, day] = value.split("-").map(Number);
    const date = new Date(year, month - 1, day);
    if ((0, analytics_shared_1.dayKey)(date) !== value)
        throw ApiError_1.ApiError.badRequest("Choose a real date.");
    return date;
}
function readRange(from, to) {
    const last = to ? parseDay(to) : (0, analytics_shared_1.startOfDay)(new Date());
    const first = from ? parseDay(from) : (0, analytics_shared_1.addDays)(last, -(DEFAULT_DAYS - 1));
    if (first > last)
        throw ApiError_1.ApiError.badRequest("The first day must be before the last day.");
    const days = Math.round((last.getTime() - first.getTime()) / 86_400_000) + 1;
    if (days > MAX_DAYS)
        throw ApiError_1.ApiError.badRequest("Choose at most one year.");
    return { first, last, days, end: (0, analytics_shared_1.addDays)(last, 1) };
}
/** In stock, but not one sold in the period: the most money lying on the shelf first. */
async function getNotSelling(organizationId, branch, soldVariantIds) {
    const branchIds = branch === undefined ? null : JSON.stringify([branch].flat());
    const rows = await prisma_1.prisma.$queryRawUnsafe(`WITH sold AS (SELECT value FROM json_each(?))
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
      LIMIT ${MAX_NOT_SELLING}`, ...[JSON.stringify(soldVariantIds), organizationId, ...(branchIds ? [branchIds] : [])]);
    return {
        total: Number(rows[0]?.total ?? 0),
        items: rows.map(({ total: _total, onHand, value, ...row }) => ({ ...row, onHand: Number(onHand), value: (0, decimal_1.toDecimal)(Number(value)).toFixed(2) })),
    };
}
async function getSalesReport(organizationId, branch, input) {
    const { first, last, days, end } = readRange(input.from, input.to);
    const previousStart = (0, analytics_shared_1.addDays)(first, -days);
    // Today isn't over yet, so the period before stops at the same time of day. Otherwise every
    // morning would look like a bad day.
    const elapsed = Math.min(Date.now(), end.getTime()) - first.getTime();
    const previousEnd = elapsed > 0 ? new Date(previousStart.getTime() + elapsed) : first;
    const where = { organizationId, ...(0, analytics_shared_1.branchWhere)(branch) };
    const inPeriod = { gte: first, lt: end };
    const [orders, previous, itemSums] = await Promise.all([
        prisma_1.prisma.salesOrder.findMany({ where: { ...where, createdAt: inPeriod }, select: { status: true, source: true, total: true, createdAt: true } }),
        prisma_1.prisma.salesOrder.aggregate({
            where: { ...where, status: { in: analytics_shared_1.REVENUE_STATUSES }, createdAt: { gte: previousStart, lt: previousEnd } },
            _count: { _all: true },
            _sum: { total: true },
        }),
        prisma_1.prisma.salesOrderItem.groupBy({
            by: ["variantId"],
            where: { salesOrder: { ...where, status: { in: analytics_shared_1.REVENUE_STATUSES }, createdAt: inPeriod } },
            _sum: { quantity: true, lineTotal: true },
        }),
    ]);
    const soldIds = itemSums.map((item) => item.variantId);
    const best = itemSums.sort((a, b) => (0, decimal_1.toDecimal)(b._sum.lineTotal ?? 0).comparedTo((0, decimal_1.toDecimal)(a._sum.lineTotal ?? 0))).slice(0, MAX_ITEMS);
    const [variants, notSelling] = await Promise.all([
        prisma_1.prisma.productVariant.findMany({
            where: { organizationId, id: { in: best.map((item) => item.variantId) } },
            select: { id: true, name: true, sku: true, product: { select: { id: true, name: true } } },
        }),
        getNotSelling(organizationId, branch, soldIds),
    ]);
    const variantById = new Map(variants.map((variant) => [variant.id, variant]));
    const zero = () => ({ sales: 0, revenue: (0, decimal_1.toDecimal)(0) });
    const byDay = new Map(Array.from({ length: days }, (_, index) => [(0, analytics_shared_1.dayKey)((0, analytics_shared_1.addDays)(first, index)), zero()]));
    const byHour = Array.from({ length: 24 }, () => 0);
    const bySource = new Map();
    const total = zero();
    for (const order of orders) {
        if (!analytics_shared_1.REVENUE_STATUSES.includes(order.status))
            continue;
        const source = bySource.get(order.source) ?? zero();
        bySource.set(order.source, source);
        for (const sum of [total, source, byDay.get((0, analytics_shared_1.dayKey)(order.createdAt))]) {
            sum.sales += 1;
            sum.revenue = sum.revenue.plus(order.total);
        }
        byHour[order.createdAt.getHours()] += 1;
    }
    const money = ({ sales, revenue }) => ({ sales, revenue: revenue.toFixed(2) });
    const count = (status) => orders.filter((order) => order.status === status).length;
    return {
        from: (0, analytics_shared_1.dayKey)(first),
        to: (0, analytics_shared_1.dayKey)(last),
        totals: { ...money(total), averageOrder: total.sales ? total.revenue.div(total.sales).toFixed(2) : null },
        previous: { from: (0, analytics_shared_1.dayKey)(previousStart), to: (0, analytics_shared_1.dayKey)((0, analytics_shared_1.addDays)(first, -1)), sales: previous._count._all, revenue: (0, decimal_1.toDecimal)(previous._sum.total ?? 0).toFixed(2) },
        notCompleted: Object.fromEntries(NOT_COMPLETED.map((status) => [status, count(status)])),
        byDay: [...byDay].map(([date, sum]) => ({ date, ...money(sum) })),
        byHour,
        bySource: [...bySource].map(([source, sum]) => ({ source, ...money(sum) })).sort((a, b) => b.sales - a.sales),
        items: best.flatMap(({ variantId, _sum }) => {
            const variant = variantById.get(variantId);
            if (!variant)
                return [];
            return [{
                    productId: variant.product.id,
                    variantId,
                    productName: variant.product.name,
                    variantName: variant.name,
                    sku: variant.sku,
                    quantity: (0, decimal_1.toDecimal)(_sum.quantity ?? 0).toNumber(),
                    revenue: (0, decimal_1.toDecimal)(_sum.lineTotal ?? 0).toFixed(2),
                }];
        }),
        itemsTotal: soldIds.length,
        notSelling,
    };
}
