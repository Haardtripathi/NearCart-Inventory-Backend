"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.weekStartOf = weekStartOf;
exports.getDriverCashSummary = getDriverCashSummary;
exports.listDriverWeeks = listDriverWeeks;
exports.settleDriverWeek = settleDriverWeek;
/**
 * What NearCart and a driver owe each other, per week (Monday to Sunday, IST).
 *
 *   delivery part collected = what the customer paid at the door minus the goods the driver paid for
 *   balance = pay earned - delivery part collected   (> 0: NearCart owes the driver)
 *
 * Only orders of the new flow (with a goodsPaymentMode) count. A returned order brought nothing in
 * but is paid; a coupon or Saver discount lowers what came in, so NearCart covers it by itself.
 */
const client_1 = require("@prisma/client");
const env_1 = require("../../config/env");
const prisma_1 = require("../../config/prisma");
const ApiError_1 = require("../../utils/ApiError");
const decimal_1 = require("../../utils/decimal");
const prismaErrors_1 = require("../../utils/prismaErrors");
const audit_service_1 = require("../audit/audit.service");
const sales_orders_service_1 = require("../sales-orders/sales-orders.service");
const goods_payments_rules_1 = require("./goods-payments.rules");
const shopTitle_1 = require("../../utils/shopTitle");
const DAY_MS = 24 * 60 * 60_000;
const IST_MS = 5.5 * 60 * 60_000;
const PREVIOUS_WEEKS = 8;
const dayString = (time) => new Date(time).toISOString().slice(0, 10);
/** Monday (IST) of the week this moment is in, as YYYY-MM-DD. */
function weekStartOf(date) {
    const ist = date.getTime() + IST_MS;
    const daysSinceMonday = (new Date(ist).getUTCDay() + 6) % 7;
    return dayString(ist - daysSinceMonday * DAY_MS);
}
const addDays = (day, days) => dayString(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS);
/** The moment that day begins in India. */
const startsAt = (day) => new Date(Date.parse(`${day}T00:00:00Z`) - IST_MS);
const mondayOf = (day) => weekStartOf(startsAt(day));
const orderSelect = {
    id: true, status: true, total: true, goodsPaymentMode: true, driverCollectedAmount: true, driverDeliveryFee: true,
    deliveredAt: true, pickedUpAt: true, assignedDriverId: true,
};
const finishedBetween = (from, untilExclusive) => ({
    goodsPaymentMode: { not: null },
    status: { in: sales_orders_service_1.FINISHED_BY_DRIVER_STATUSES },
    deliveredAt: { gte: startsAt(from), lt: startsAt(untilExclusive) },
});
function deliveryPart(order) {
    const collected = (0, decimal_1.toDecimal)(order.driverCollectedAmount);
    // Returned, or handed over by the shop itself: the driver took no money.
    if (order.status !== client_1.SalesOrderStatus.DELIVERED || !order.pickedUpAt)
        return (0, decimal_1.toDecimal)(0);
    // Nothing went through the driver's hands (prepaid, or paid at the counter).
    if (order.goodsPaymentMode === client_1.GoodsPaymentMode.NONE && collected.isZero())
        return (0, decimal_1.toDecimal)(0);
    return collected.minus((0, goods_payments_rules_1.goodsAmountOf)(order));
}
function sumWeek(orders) {
    let collected = (0, decimal_1.toDecimal)(0);
    let earned = (0, decimal_1.toDecimal)(0);
    for (const order of orders) {
        collected = collected.plus(deliveryPart(order));
        earned = earned.plus(order.driverDeliveryFee ?? env_1.env.DRIVER_DELIVERY_FEE);
    }
    return { collected, earned, balance: earned.minus(collected) };
}
const money = (value) => value.toDecimalPlaces(2).toNumber();
function weekView(orders, settlement) {
    const { collected, earned, balance } = sumWeek(orders);
    return {
        deliveryCollected: money(collected),
        earned: money(earned),
        balance: money(balance),
        settledAt: settlement?.settledAt.toISOString() ?? null,
    };
}
/** `GET /driver/cash/summary`: debts to shops, money to get back, and the weeks with NearCart. */
async function getDriverCashSummary(driverId, now = new Date()) {
    const thisWeek = weekStartOf(now);
    const firstWeek = addDays(thisWeek, -7 * PREVIOUS_WEEKS);
    const [payments, orders, settlements] = await Promise.all([
        prisma_1.prisma.goodsPayment.findMany({
            where: {
                driverId,
                OR: [
                    { refundStatus: { in: goods_payments_rules_1.OPEN_REFUND_STATUSES } },
                    { refundStatus: null, status: client_1.GoodsPaymentStatus.DUE },
                    { refundStatus: null, status: client_1.GoodsPaymentStatus.NOT_RECEIVED, resolution: null, salesOrder: { status: client_1.SalesOrderStatus.DELIVERED } },
                ],
            },
            include: { branch: { select: shopTitle_1.shopTitleSelect }, salesOrder: { select: { id: true, orderNumber: true } } },
            orderBy: { createdAt: "asc" },
        }),
        prisma_1.prisma.salesOrder.findMany({
            where: { assignedDriverId: driverId, ...finishedBetween(firstWeek, addDays(thisWeek, 7)) },
            select: orderSelect,
        }),
        prisma_1.prisma.driverWeekSettlement.findMany({ where: { driverId, weekStart: { gte: firstWeek } } }),
    ]);
    const byShop = (rows, statusOf, splitByStatus) => {
        const groups = new Map();
        for (const row of rows) {
            const status = statusOf(row);
            const key = splitByStatus ? `${row.branchId}:${status}` : row.branchId;
            const group = groups.get(key) ?? { branchId: row.branchId, shopName: (0, shopTitle_1.shopTitle)(row.branch), status, total: (0, decimal_1.toDecimal)(0), orders: [] };
            group.total = group.total.plus(row.amount);
            group.orders.push({ id: row.salesOrder.id, orderNumber: row.salesOrder.orderNumber, amount: (0, decimal_1.toDecimal)(row.amount).toNumber(), status });
            groups.set(key, group);
        }
        return [...groups.values()].map(({ total, status, ...group }) => ({ ...group, amount: total.toNumber(), ...(splitByStatus ? { status } : {}) }));
    };
    const week = (start) => ({
        start,
        end: addDays(start, 6),
        ...weekView(orders.filter((order) => order.deliveredAt && weekStartOf(order.deliveredAt) === start), settlements.find((row) => row.weekStart === start)),
    });
    const starts = [...new Set(orders.map((order) => weekStartOf(order.deliveredAt)))].filter((start) => start !== thisWeek).sort().reverse();
    return {
        owedToShops: byShop(payments.filter((row) => !row.refundStatus), (row) => row.status, false),
        refundsDue: byShop(payments.filter((row) => row.refundStatus), (row) => row.refundStatus, true),
        week: week(thisWeek),
        previousWeeks: starts.map(week),
    };
}
async function weekItems(start, driverId) {
    const [orders, settlements] = await Promise.all([
        prisma_1.prisma.salesOrder.findMany({
            where: { assignedDriverId: driverId ?? { not: null }, ...finishedBetween(start, addDays(start, 7)) },
            select: { ...orderSelect, assignedDriver: { select: { id: true, fullName: true, phone: true } } },
        }),
        prisma_1.prisma.driverWeekSettlement.findMany({ where: { weekStart: start, driverId } }),
    ]);
    const byDriver = new Map();
    for (const order of orders)
        byDriver.set(order.assignedDriverId, [...(byDriver.get(order.assignedDriverId) ?? []), order]);
    return [...byDriver.values()]
        .map((own) => {
        const settlement = settlements.find((row) => row.driverId === own[0].assignedDriverId);
        return { driver: own[0].assignedDriver, ...weekView(own, settlement), note: settlement?.note ?? null };
    })
        .sort((a, b) => a.driver.fullName.localeCompare(b.driver.fullName));
}
/** `GET /platform/cash/weeks`. */
async function listDriverWeeks(day) {
    const start = day ? mondayOf(day) : weekStartOf(new Date());
    return { start, end: addDays(start, 6), items: await weekItems(start) };
}
/** `POST /platform/cash/weeks/settle`: the money of that week changed hands. */
async function settleDriverWeek(actorUserId, input) {
    const start = mondayOf(input.weekStart);
    if (start >= weekStartOf(new Date())) {
        throw ApiError_1.ApiError.conflict("This week is not over yet", { code: "WEEK_NOT_OVER" });
    }
    const [item] = await weekItems(start, input.driverId);
    if (!item)
        throw ApiError_1.ApiError.notFound("This driver has no deliveries in that week");
    if (item.settledAt)
        return item;
    try {
        await prisma_1.prisma.$transaction(async (tx) => {
            const settlement = await tx.driverWeekSettlement.create({
                data: { driverId: input.driverId, weekStart: start, amount: item.balance, note: input.note ?? null, settledById: actorUserId },
            });
            await (0, audit_service_1.createAuditLog)(tx, {
                actorUserId, action: client_1.AuditAction.CREATE, entityType: "DriverWeekSettlement", entityId: settlement.id, after: settlement,
            });
        });
    }
    catch (error) {
        // Two taps: the first one settled it.
        if (!(0, prismaErrors_1.isUniqueConstraintError)(error))
            throw error;
    }
    return (await weekItems(start, input.driverId))[0];
}
