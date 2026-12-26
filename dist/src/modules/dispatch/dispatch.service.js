"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.plannerConfig = plannerConfig;
exports.getDispatchHold = getDispatchHold;
exports.extraPayForAdded = extraPayForAdded;
exports.refreshTrip = refreshTrip;
exports.releaseTripSiblings = releaseTripSiblings;
exports.runDispatch = runDispatch;
/**
 * DELIVERY BATCHING — the side-effecting half of dispatch (see dispatch.planner.ts for the rules).
 *
 * `runDispatch()` loads every READY order that has no driver plus every online driver, asks the
 * planner what to do, and applies each assignment atomically. It is single-flight: concurrent
 * callers share one run, and a call that arrives mid-run schedules exactly one more run.
 *
 * Triggers: an order marked ready, a driver declining / timing out / delivering / coming online,
 * a shop cancelling an assigned order, and a timer every DISPATCH_TICK_SECONDS (which is what
 * releases held orders and picks up drivers who just became free).
 *
 * Kill switch: DISPATCH_BATCHING_ENABLED=false → `runDispatch` only does the old
 * one-order-per-driver nearest-free-driver matching for every waiting order.
 */
const client_1 = require("@prisma/client");
const env_1 = require("../../config/env");
const prisma_1 = require("../../config/prisma");
const orderWeight_1 = require("../../utils/orderWeight");
const decimal_1 = require("../../utils/decimal");
const audit_service_1 = require("../audit/audit.service");
const goods_payments_ledger_1 = require("../goods-payments/goods-payments.ledger");
const goods_payments_rules_1 = require("../goods-payments/goods-payments.rules");
const order_event_webhook_service_1 = require("../../services/order-event-webhook.service");
const push_notification_service_1 = require("../../services/push-notification.service");
const driver_client_caps_1 = require("../driver-orders/driver-client-caps");
const sales_orders_service_1 = require("../sales-orders/sales-orders.service");
const dispatch_planner_1 = require("./dispatch.planner");
const TRANSACTION_OPTIONS = { maxWait: 10_000, timeout: 30_000 };
const OPEN_BEFORE_READY_STATUSES = [
    client_1.SalesOrderStatus.DRAFT,
    client_1.SalesOrderStatus.PENDING,
    client_1.SalesOrderStatus.CONFIRMED,
];
function plannerConfig() {
    return {
        speedKmh: env_1.env.DISPATCH_SPEED_KMH,
        roadFactor: env_1.env.DISPATCH_ROAD_FACTOR,
        pickupDwellMin: env_1.env.DISPATCH_PICKUP_DWELL_MINUTES,
        dropDwellMin: env_1.env.DISPATCH_DROP_DWELL_MINUTES,
        holdMin: env_1.env.DISPATCH_HOLD_MINUTES,
        rushExtraHoldMin: env_1.env.DISPATCH_RUSH_EXTRA_HOLD_MINUTES,
        saverMaxExtraMin: env_1.env.DISPATCH_SAVER_MAX_EXTRA_MINUTES,
        standardMaxExtraMin: env_1.env.DISPATCH_STANDARD_MAX_EXTRA_MINUTES,
        sameCustomerMaxExtraMin: env_1.env.DISPATCH_SAME_CUSTOMER_MAX_EXTRA_MINUTES,
        minSavingRatio: env_1.env.DISPATCH_MIN_SAVING_RATIO,
        matchRadiusKm: env_1.env.DRIVER_MATCH_RADIUS_KM,
        lambdaKmPerMin: 0.02,
    };
}
// ───────────────────────────── hold visibility ─────────────────────────────
/** Latest planner holds, so shop/admin screens can say "waiting to combine" instead of "no driver". */
const currentHolds = new Map();
function getDispatchHold(orderId) {
    const hold = currentHolds.get(orderId);
    if (!hold || hold.releaseAt.getTime() < Date.now())
        return null;
    return hold;
}
// ───────────────────────────── loading state ─────────────────────────────
const orderSelect = {
    id: true,
    organizationId: true,
    branchId: true,
    orderNumber: true,
    status: true,
    readyAt: true,
    createdAt: true,
    checkoutGroupId: true,
    dispatchRecipient: { select: { recipientKey: true } },
    combinedDelivery: true,
    deliverySpeed: true,
    deliveryTripId: true,
    deliveryAddress: true,
    declinedByDriverIds: true,
    estimatedDistanceKm: true,
    driverDeliveryFee: true,
    branch: { select: { latitude: true, longitude: true } },
    items: { select: { productNameSnapshot: true, variantNameSnapshot: true, quantity: true } },
};
function customerKeyOf(order) {
    // Keep known checkout siblings together. With older independent orders there is no verified
    // recipient identity, so keep their handoffs separate even when the pin or phone matches.
    if (order.checkoutGroupId)
        return `g:${order.checkoutGroupId}`;
    return order.dispatchRecipient ? `r:${order.dispatchRecipient.recipientKey}` : `o:${order.id}`;
}
function toPlannerOrder(order, now) {
    const drop = (0, sales_orders_service_1.parseDeliveryAddressCoords)(order.deliveryAddress);
    if (!drop || order.branch.latitude == null || order.branch.longitude == null)
        return null;
    const readyAt = (order.readyAt ?? order.createdAt).getTime();
    return {
        id: order.id,
        branchId: order.branchId,
        pickup: { latitude: order.branch.latitude, longitude: order.branch.longitude },
        drop,
        customerKey: customerKeyOf(order),
        groupId: order.combinedDelivery && order.checkoutGroupId ? order.checkoutGroupId : null,
        speed: order.deliverySpeed === client_1.DeliverySpeed.SAVER ? "SAVER" : "STANDARD",
        readyAgoMin: Math.max(0, (now - readyAt) / 60_000),
        declinedBy: (0, sales_orders_service_1.parseDeclinedDriverIds)(order.declinedByDriverIds),
        weightKg: (0, orderWeight_1.estimateWeightKg)(order.items),
        pickedUp: order.status === client_1.SalesOrderStatus.OUT_FOR_DELIVERY,
    };
}
function standaloneFare(order, planned) {
    const distance = order.estimatedDistanceKm ?? (planned ? (0, dispatch_planner_1.haversineKm)(planned.pickup, planned.drop) : null);
    return distance != null ? (0, sales_orders_service_1.computeDriverFare)(distance) : env_1.env.DRIVER_DELIVERY_FEE;
}
/**
 * Orders a shop explicitly asked to dispatch (mark-ready, "Find a driver"), loaded by the next pass
 * whatever their age — see loadWaitingOrders. Drained by each pass that reads them.
 */
const requestedOrderIds = new Set();
function takeRequestedOrderIds() {
    const ids = [...requestedOrderIds];
    requestedOrderIds.clear();
    return ids;
}
/**
 * READY orders with no driver that automatic dispatch should still try. The age cap is measured
 * from when the order was packed (readyAt; createdAt for rows that predate it), not from when it
 * was placed: an order confirmed and marked ready more than STALE_READY_ORDER_MAX_AGE_MS after
 * checkout was never dispatched, and "Find a driver" on such an order could never assign it
 * (found on-device 2026-12-11). `includeOrderIds` — orders a person just asked to dispatch — are
 * loaded regardless of age.
 */
async function loadWaitingOrders(includeOrderIds = []) {
    const freshSince = new Date(Date.now() - sales_orders_service_1.STALE_READY_ORDER_MAX_AGE_MS);
    // Packed early for a later hour: `readyAt` is still ahead, and no driver is called yet.
    const now = new Date();
    return prisma_1.prisma.salesOrder.findMany({
        where: {
            status: client_1.SalesOrderStatus.READY,
            assignedDriverId: null,
            // A driver found this shop closed: nobody else rides there until the shop asks again.
            pickupProblem: { equals: client_1.Prisma.DbNull },
            OR: [{ driverDispatchMode: null }, { driverDispatchMode: client_1.DriverDispatchMode.NEARCART }],
            AND: [
                {
                    OR: [
                        { readyAt: { gte: freshSince, lte: now } },
                        { readyAt: null, createdAt: { gte: freshSince } },
                        ...(includeOrderIds.length > 0 ? [{ id: { in: includeOrderIds }, OR: [{ readyAt: null }, { readyAt: { lte: now } }] }] : []),
                    ],
                },
            ],
        },
        select: orderSelect,
        orderBy: { readyAt: "asc" },
    });
}
async function loadDrivers(now) {
    const drivers = await prisma_1.prisma.driver.findMany({
        where: {
            status: client_1.DriverStatus.VERIFIED,
            isAvailableForAssignment: true,
            lastKnownLatitude: { not: null },
            lastKnownLongitude: { not: null },
            lastLocationAt: { gte: new Date(now - env_1.env.DRIVER_LOCATION_STALE_MINUTES * 60_000) },
        },
        select: {
            id: true,
            vehicleType: true,
            shopBranchId: true,
            lastKnownLatitude: true,
            lastKnownLongitude: true,
            assignedOrders: {
                where: { status: { in: sales_orders_service_1.ACTIVE_DRIVER_ORDER_STATUSES } },
                select: { ...orderSelect, deliveryTrip: { select: { stops: true } } },
            },
        },
    });
    return drivers.map((driver) => {
        const active = driver.assignedOrders;
        const tripIds = new Set(active.map((order) => order.deliveryTripId));
        const untracked = active.length > 0 && (tripIds.has(null) || tripIds.size > 1);
        const tripOrders = untracked ? [] : active.map((order) => toPlannerOrder(order, now));
        const tripUnmappable = tripOrders.some((order) => order === null);
        return {
            id: driver.id,
            location: { latitude: driver.lastKnownLatitude, longitude: driver.lastKnownLongitude },
            shopBranchId: driver.shopBranchId,
            capacity: (0, dispatch_planner_1.vehicleCapacity)(driver.vehicleType),
            maxLoadKg: (0, dispatch_planner_1.vehicleLoadKg)(driver.vehicleType),
            hasUntrackedActiveOrders: untracked || tripUnmappable,
            trip: active.length > 0 && !untracked && !tripUnmappable
                ? {
                    id: active[0].deliveryTripId,
                    orders: tripOrders,
                    stops: (0, dispatch_planner_1.remainingTripStops)(active[0].deliveryTrip?.stops, tripOrders),
                }
                : null,
        };
    });
}
// ───────────────────────────── trip money ─────────────────────────────
/**
 * Re-derives a trip's route km, fare and per-order split from the orders it actually carries
 * (delivered + still active; cancelled/declined ones have left it). Delivered orders keep the fee
 * they were already credited; the rest of the fare is split across the undelivered ones.
 */
async function recomputeTripMoney(tx, tripId, now) {
    const orders = await loadPaidTripOrders(tx, tripId);
    if (orders.length === 0)
        return null;
    const { routeKm, fare, standalone } = tripPay(orders, now);
    const delivered = orders.filter((order) => sales_orders_service_1.FINISHED_BY_DRIVER_STATUSES.includes(order.status));
    const deliveredSum = delivered.reduce((sum, order) => sum + Number(order.driverDeliveryFee ?? 0), 0);
    const open = orders
        .map((order, index) => ({ order, weight: standalone[index] }))
        .filter(({ order }) => !sales_orders_service_1.FINISHED_BY_DRIVER_STATUSES.includes(order.status));
    const split = (0, dispatch_planner_1.allocateFare)(Math.max(0, fare - deliveredSum), open.map(({ order, weight }) => ({ id: order.id, weight })));
    for (const { order } of open) {
        await tx.salesOrder.update({
            where: { id: order.id },
            data: { driverDeliveryFee: (0, decimal_1.toDecimal)(split[order.id] ?? 0) },
        });
    }
    return { routeKm, fare };
}
/** What a trip still pays more for the orders in `addedIds`, compared with going without them. */
async function extraPayForAdded(tripId, addedIds) {
    const orders = await loadPaidTripOrders(prisma_1.prisma, tripId);
    const without = orders.filter((order) => !addedIds.has(order.id));
    if (without.length === 0 || without.length === orders.length)
        return null;
    const now = Date.now();
    return Math.max(0, Math.round((tripPay(orders, now).fare - tripPay(without, now).fare) * 100) / 100);
}
function loadPaidTripOrders(tx, tripId) {
    return tx.salesOrder.findMany({
        where: {
            deliveryTripId: tripId,
            status: { in: [...sales_orders_service_1.ACTIVE_DRIVER_ORDER_STATUSES, ...sales_orders_service_1.FINISHED_BY_DRIVER_STATUSES] },
        },
        select: orderSelect,
    });
}
function tripPay(orders, now) {
    const planned = orders.map((order) => toPlannerOrder(order, now));
    const mappable = planned.filter((order) => order !== null).map((order) => ({ ...order, pickedUp: false }));
    const config = plannerConfig();
    const route = mappable.length > 0 ? (0, dispatch_planner_1.bestRoute)(null, (0, dispatch_planner_1.buildStops)(mappable), {}, config) : null;
    // Paid on straight-line km, exactly like the single-order fare (computeDriverFare) — the planner
    // works in road-adjusted km, so undo that factor. A one-order trip therefore pays the old fare.
    const routeKm = (route?.routeKm ?? 0) / config.roadFactor;
    const stopCount = (0, dispatch_planner_1.buildStops)(mappable).length;
    const standalone = orders.map((order, index) => standaloneFare(order, planned[index] ?? null));
    const fare = (0, dispatch_planner_1.tripFare)(routeKm, stopCount, standalone, {
        base: env_1.env.DRIVER_FARE_BASE,
        perKm: env_1.env.DRIVER_FARE_PER_KM,
        extraStop: env_1.env.DRIVER_FARE_EXTRA_STOP,
        min: env_1.env.DRIVER_FARE_MIN,
        max: env_1.env.DRIVER_FARE_MAX,
    });
    return { routeKm, fare, standalone };
}
// ───────────────────────────── applying one assignment ─────────────────────────────
function describeTrip(stops) {
    const pickups = stops.filter((stop) => stop.kind === "PICKUP").length;
    const drops = stops.filter((stop) => stop.kind === "DROP").length;
    const part = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;
    return `${part(pickups, "pickup")} · ${part(drops, "drop")}`;
}
async function applyAssignment(assignment, now) {
    const orderIds = assignment.addOrderIds;
    const result = await prisma_1.prisma.$transaction(async (tx) => {
        let tripId = assignment.tripId;
        if (tripId) {
            const trip = await tx.deliveryTrip.findFirst({
                where: { id: tripId, driverId: assignment.driverId, status: client_1.DeliveryTripStatus.ACTIVE },
                select: { id: true },
            });
            if (!trip)
                return null;
        }
        else {
            const created = await tx.deliveryTrip.create({
                data: {
                    driverId: assignment.driverId,
                    stops: assignment.stops,
                    routeKm: assignment.routeKm,
                    driverFare: (0, decimal_1.toDecimal)(0),
                },
                select: { id: true },
            });
            tripId = created.id;
        }
        // Same single-statement guard as assignDriverToSalesOrder, widened to allow the driver's
        // other active orders only when they are on THIS trip. All-or-nothing: if any order was taken
        // meanwhile, the whole transaction (including a newly created trip) rolls back.
        const assignedAt = new Date(now);
        const goodsPaymentModes = await (0, goods_payments_rules_1.goodsPaymentModesFor)(tx, orderIds, assignment.driverId);
        const affected = await tx.$executeRaw `
      UPDATE "SalesOrder"
      SET "assignedDriverId" = ${assignment.driverId},
          "assignedById" = NULL,
          "assignedAt" = ${assignedAt},
          "assignmentPhotosRequired" = ${env_1.env.DRIVER_PHOTOS_REQUIRED},
          "assignmentPackageProofRequired" = ${env_1.env.DRIVER_PICKUP_PACKAGE_PROOF_REQUIRED},
          "goodsPaymentMode" = ${(0, goods_payments_rules_1.goodsPaymentModeSql)(goodsPaymentModes)},
          "deliveryTripId" = ${tripId}
      WHERE "id" IN (${client_1.Prisma.join(orderIds)})
        AND "status" = ${client_1.SalesOrderStatus.READY}
        AND "assignedDriverId" IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM "SalesOrder" AS "other"
          WHERE "other"."assignedDriverId" = ${assignment.driverId}
            AND "other"."status" IN (${client_1.SalesOrderStatus.READY}, ${client_1.SalesOrderStatus.OUT_FOR_DELIVERY})
            AND ("other"."deliveryTripId" IS NULL OR "other"."deliveryTripId" != ${tripId})
        )
    `;
        if (affected !== orderIds.length) {
            throw new DispatchRaceError();
        }
        const money = await recomputeTripMoney(tx, tripId, now);
        await tx.deliveryTrip.update({
            where: { id: tripId },
            data: {
                stops: assignment.stops,
                routeKm: money?.routeKm ?? assignment.routeKm,
                driverFare: (0, decimal_1.toDecimal)(money?.fare ?? 0),
            },
        });
        const assigned = await tx.salesOrder.findMany({
            where: { id: { in: orderIds } },
            select: {
                id: true,
                organizationId: true,
                orderNumber: true,
                status: true,
                total: true,
                goodsPaymentMode: true,
                externalOrderId: true,
                assignedDriver: { select: { fullName: true, phone: true, vehicleType: true } },
            },
        });
        for (const order of assigned) {
            await (0, audit_service_1.createAuditLog)(tx, {
                organizationId: order.organizationId,
                actorUserId: null,
                action: client_1.AuditAction.ORDER_ASSIGN_DRIVER,
                entityType: "SalesOrder",
                entityId: order.id,
                before: { assignedDriverId: null },
                after: { assignedDriverId: assignment.driverId, deliveryTripId: tripId },
                meta: { driverId: assignment.driverId, tripId, kind: assignment.kind, tripOrderIds: orderIds },
            });
        }
        return { tripId, assigned };
    }, TRANSACTION_OPTIONS).catch((error) => {
        if (error instanceof DispatchRaceError)
            return null;
        throw error;
    });
    if (!result)
        return false;
    for (const order of result.assigned) {
        if (!order.externalOrderId)
            continue;
        void (0, order_event_webhook_service_1.notifyOrderEvent)({
            externalOrderId: order.externalOrderId,
            status: order.status,
            eventType: "DRIVER_ASSIGNED",
            assignedDriver: order.assignedDriver,
        });
    }
    const numbers = result.assigned.map((order) => `#${order.orderNumber}`).join(", ");
    const push = assignment.kind === "INSERTED"
        ? {
            // An app that can answer is asked; an older one can only be told.
            title: (await (0, driver_client_caps_1.driverSupportsAccept)(assignment.driverId)) ? "One more order for your trip?" : "Order added to your trip",
            body: `${numbers} is on your way. Your trip: ${describeTrip(assignment.stops)}.`,
        }
        : assignment.kind === "SINGLE"
            ? { title: "New delivery assigned", body: `You've been assigned order ${numbers}.` }
            : { title: "New multi-stop trip", body: `${describeTrip(assignment.stops)} — orders ${numbers}.` };
    void (0, push_notification_service_1.sendPushToDriver)(assignment.driverId, {
        ...push,
        body: push.body + (0, goods_payments_rules_1.cashNeededNote)(result.assigned),
        data: { salesOrderId: orderIds[0] ?? "", tripId: result.tripId },
        channelId: "order_alert",
    }).catch((error) => {
        console.warn(`[dispatch] Failed to notify driver ${assignment.driverId} of trip ${result.tripId}`, error);
    });
    return true;
}
class DispatchRaceError extends Error {
}
// ───────────────────────────── trip upkeep ─────────────────────────────
/**
 * Call after any order leaves or finishes on a trip (delivered, cancelled, declined, timed out).
 * Closes the trip when nothing is left; otherwise refreshes the remaining stop plan and the fare.
 */
async function refreshTrip(tripId) {
    if (!tripId)
        return;
    const now = Date.now();
    try {
        await prisma_1.prisma.$transaction(async (tx) => {
            const trip = await tx.deliveryTrip.findUnique({
                where: { id: tripId },
                select: { id: true, status: true, stops: true, driver: { select: { lastKnownLatitude: true, lastKnownLongitude: true } } },
            });
            if (!trip || trip.status !== client_1.DeliveryTripStatus.ACTIVE)
                return;
            const active = await tx.salesOrder.findMany({
                where: { deliveryTripId: tripId, status: { in: sales_orders_service_1.ACTIVE_DRIVER_ORDER_STATUSES } },
                select: orderSelect,
            });
            if (active.length === 0) {
                const delivered = await tx.salesOrder.count({ where: { deliveryTripId: tripId, status: { in: sales_orders_service_1.FINISHED_BY_DRIVER_STATUSES } } });
                await tx.deliveryTrip.update({
                    where: { id: tripId },
                    data: {
                        status: delivered > 0 ? client_1.DeliveryTripStatus.COMPLETED : client_1.DeliveryTripStatus.CANCELLED,
                        completedAt: new Date(now),
                        stops: [],
                    },
                });
                return;
            }
            const remaining = active.map((order) => toPlannerOrder(order, now)).filter((order) => order !== null);
            const start = trip.driver.lastKnownLatitude != null && trip.driver.lastKnownLongitude != null
                ? { latitude: trip.driver.lastKnownLatitude, longitude: trip.driver.lastKnownLongitude }
                : null;
            const config = plannerConfig();
            const stops = (0, dispatch_planner_1.remainingTripStops)(trip.stops, remaining);
            const route = (stops && (0, dispatch_planner_1.evaluateRoute)(start, stops, {}, config))
                || (0, dispatch_planner_1.bestRoute)(start, (0, dispatch_planner_1.buildStops)(remaining), {}, config);
            const money = await recomputeTripMoney(tx, tripId, now);
            await tx.deliveryTrip.update({
                where: { id: tripId },
                data: {
                    ...(route ? { stops: route.stops } : {}),
                    ...(money ? { routeKm: money.routeKm, driverFare: (0, decimal_1.toDecimal)(money.fare) } : {}),
                },
            });
        }, TRANSACTION_OPTIONS);
    }
    catch (error) {
        console.warn(`[dispatch] Failed to refresh trip ${tripId}`, error);
    }
}
/**
 * A driver gave up an order before pickup (declined, timed out, or the shop asked for another). If nothing on the trip has
 * been collected or paid for yet, the whole trip is given up — a basket must not end up half with this
 * driver and half with someone else. Returns every order id that was released.
 *
 * `keep`: orders that stay with the driver whatever happens to the others (see keptOnTrip in
 * driver-orders.service.ts) — saying no to an order added on the way must not cost them the one
 * they accepted and are riding to.
 */
async function releaseTripSiblings(tripId, driverId, reason, keep = new Set()) {
    if (!tripId)
        return [];
    const siblings = (await prisma_1.prisma.salesOrder.findMany({
        where: { deliveryTripId: tripId, assignedDriverId: driverId, status: { in: sales_orders_service_1.ACTIVE_DRIVER_ORDER_STATUSES } },
        select: { id: true, organizationId: true, status: true, declinedByDriverIds: true, externalOrderId: true, pickedUpAt: true, goodsPaymentMode: true,
            goodsPayments: { where: { driverId, refundStatus: null }, select: { id: true } } },
    })).filter((order) => !keep.has(order.id));
    if (siblings.some((order) => order.status === client_1.SalesOrderStatus.OUT_FOR_DELIVERY || order.pickedUpAt || order.goodsPayments.length > 0)) {
        await refreshTrip(tripId);
        return [];
    }
    const released = [];
    for (const order of siblings) {
        const declinedByDriverIds = Array.from(new Set([...(0, sales_orders_service_1.parseDeclinedDriverIds)(order.declinedByDriverIds), driverId]));
        const refunds = await prisma_1.prisma.$transaction(async (tx) => {
            const { count } = await tx.salesOrder.updateMany({
                where: { id: order.id, assignedDriverId: driverId, status: client_1.SalesOrderStatus.READY },
                data: {
                    assignedDriverId: null,
                    assignedById: null,
                    assignedAt: null,
                    arrivedForPickupAt: null,
                    pickupProblem: client_1.Prisma.DbNull,
                    deliveryDelay: client_1.Prisma.DbNull,
                    deliveryTripId: null,
                    declinedByDriverIds,
                },
            });
            // Only for a payment made at this very moment: a paid trip isn't given up (see above).
            return count === 0 ? null : (0, goods_payments_ledger_1.openGoodsRefunds)(tx, driverId, [order], client_1.GoodsRefundReason.DRIVER_CHANGED);
        }, TRANSACTION_OPTIONS);
        if (!refunds)
            continue;
        void (0, goods_payments_ledger_1.tellAboutRefunds)(refunds);
        released.push(order.id);
        void (0, audit_service_1.createAuditLog)(prisma_1.prisma, {
            organizationId: order.organizationId,
            action: client_1.AuditAction.ORDER_DRIVER_DECLINE,
            entityType: "SalesOrder",
            entityId: order.id,
            before: { assignedDriverId: driverId, deliveryTripId: tripId },
            after: { assignedDriverId: null },
            meta: { driverId, declinedByDriverIds, reason, releasedWithTrip: tripId },
        }).catch(() => undefined);
        if (order.externalOrderId) {
            void (0, order_event_webhook_service_1.notifyOrderEvent)({ externalOrderId: order.externalOrderId, status: client_1.SalesOrderStatus.READY, eventType: "DRIVER_UNASSIGNED" });
        }
    }
    await refreshTrip(tripId);
    return released;
}
let running = null;
let rerunRequested = false;
/**
 * Single-flight entry point. Never throws. `orderIds`: orders a person explicitly asked to
 * dispatch — the run considers them even past the staleness cap (see loadWaitingOrders).
 */
function runDispatch(reason, options = {}) {
    const orderIds = options.orderIds ?? [];
    orderIds.forEach((id) => requestedOrderIds.add(id));
    if (running) {
        rerunRequested = true;
        if (orderIds.length === 0)
            return running;
        // The run in progress may be on its last pass, already past reading the requested ids: then
        // they get a run of their own once it ends, so the caller's answer covers its orders.
        return running.then((summary) => orderIds.some((id) => requestedOrderIds.has(id)) ? runDispatch(reason, { orderIds }) : summary);
    }
    running = (async () => {
        let summary = { assigned: [], held: [], unassigned: [] };
        let passes = 0;
        do {
            rerunRequested = false;
            passes += 1;
            try {
                summary = env_1.env.DISPATCH_BATCHING_ENABLED ? await dispatchOnce() : await legacyDispatchOnce();
            }
            catch (error) {
                console.warn(`[dispatch] Run failed (${reason})`, error);
            }
        } while (rerunRequested && passes < 3);
        return summary;
    })().finally(() => {
        running = null;
    });
    return running;
}
async function legacyAssign(order) {
    try {
        const driver = await (0, sales_orders_service_1.findNearestFreeDriver)(order.branchId, (0, sales_orders_service_1.parseDeclinedDriverIds)(order.declinedByDriverIds));
        if (!driver)
            return false;
        await (0, sales_orders_service_1.assignDriverToSalesOrder)(order.organizationId, order.id, null, driver.id);
        return true;
    }
    catch (error) {
        console.warn(`[dispatch] Nearest-free-driver fallback failed for order ${order.id}`, error);
        return false;
    }
}
async function legacyDispatchOnce() {
    const summary = { assigned: [], held: [], unassigned: [] };
    for (const order of await loadWaitingOrders(takeRequestedOrderIds())) {
        (await legacyAssign(order) ? summary.assigned : summary.unassigned).push(order.id);
    }
    return summary;
}
async function dispatchOnce() {
    const now = Date.now();
    const summary = { assigned: [], held: [], unassigned: [] };
    const waiting = await loadWaitingOrders(takeRequestedOrderIds());
    if (waiting.length === 0) {
        currentHolds.clear();
        return summary;
    }
    const plannable = [];
    for (const order of waiting) {
        const planned = toPlannerOrder(order, now);
        if (planned)
            plannable.push(planned);
        // No coordinates on the branch or the drop: nothing to route, keep the old behaviour.
        else
            (await legacyAssign(order) ? summary.assigned : summary.unassigned).push(order.id);
    }
    if (plannable.length === 0)
        return summary;
    const groupIds = [...new Set(plannable.map((order) => order.groupId).filter((id) => id !== null))];
    const pendingGroupSiblings = {};
    if (groupIds.length > 0) {
        const siblings = await prisma_1.prisma.salesOrder.groupBy({
            by: ["checkoutGroupId"],
            where: { checkoutGroupId: { in: groupIds }, status: { in: OPEN_BEFORE_READY_STATUSES } },
            _count: { _all: true },
        });
        siblings.forEach((row) => {
            if (row.checkoutGroupId)
                pendingGroupSiblings[row.checkoutGroupId] = row._count._all;
        });
    }
    const drivers = await loadDrivers(now);
    const plan = (0, dispatch_planner_1.planDispatch)({ orders: plannable, drivers, pendingGroupSiblings, config: plannerConfig() });
    currentHolds.clear();
    for (const hold of plan.holds) {
        const releaseAt = new Date(now + hold.releaseInMin * 60_000);
        hold.orderIds.forEach((id) => currentHolds.set(id, { reason: hold.reason, releaseAt }));
        summary.held.push(...hold.orderIds);
    }
    for (const assignment of plan.assignments) {
        try {
            const applied = await applyAssignment(assignment, now);
            (applied ? summary.assigned : summary.unassigned).push(...assignment.addOrderIds);
            if (!applied)
                rerunRequested = true;
        }
        catch (error) {
            console.warn(`[dispatch] Applying assignment to driver ${assignment.driverId} failed`, error);
            summary.unassigned.push(...assignment.addOrderIds);
        }
    }
    summary.unassigned.push(...plan.unassignedOrderIds);
    if (plan.assignments.length > 0 || plan.rush) {
        console.log(`[dispatch] ${plan.assignments.map((a) => `${a.kind}:${a.addOrderIds.length}→${a.driverId.slice(-6)}`).join(" ") || "no assignments"}` +
            ` | held ${summary.held.length} | waiting ${summary.unassigned.length}${plan.rush ? " | RUSH" : ""}`);
    }
    return summary;
}
