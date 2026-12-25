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
import {
  AuditAction,
  DeliverySpeed,
  DeliveryTripStatus,
  DriverDispatchMode,
  DriverStatus,
  GoodsRefundReason,
  Prisma,
  SalesOrderStatus,
} from "@prisma/client";

import { env } from "../../config/env";
import { prisma } from "../../config/prisma";
import { estimateWeightKg } from "../../utils/orderWeight";
import { toDecimal } from "../../utils/decimal";
import { createAuditLog } from "../audit/audit.service";
import { openGoodsRefunds, tellAboutRefunds } from "../goods-payments/goods-payments.ledger";
import { cashNeededNote, goodsPaymentModeSql, goodsPaymentModesFor, NOT_ENOUGH_CASH } from "../goods-payments/goods-payments.rules";
import { notifyOrderEvent } from "../../services/order-event-webhook.service";
import { sendPushToDriver } from "../../services/push-notification.service";
import { driverSupportsAccept } from "../driver-orders/driver-client-caps";
import {
  ACTIVE_DRIVER_ORDER_STATUSES,
  FINISHED_BY_DRIVER_STATUSES,
  STALE_READY_ORDER_MAX_AGE_MS,
  assignDriverToSalesOrder,
  computeDriverFare,
  findNearestFreeDriver,
  parseDeclinedDriverIds,
  parseDeliveryAddressCoords,
} from "../sales-orders/sales-orders.service";
import {
  allocateFare,
  bestRoute,
  buildStops,
  haversineKm,
  evaluateRoute,
  remainingTripStops,
  planDispatch,
  tripFare,
  vehicleCapacity,
  vehicleLoadKg,
  type PlannedAssignment,
  type PlannerConfig,
  type PlannerDriver,
  type PlannerHold,
  type PlannerOrder,
  type PlannerStop,
} from "./dispatch.planner";

const TRANSACTION_OPTIONS = { maxWait: 10_000, timeout: 30_000 } as const;
const OPEN_BEFORE_READY_STATUSES: SalesOrderStatus[] = [
  SalesOrderStatus.DRAFT,
  SalesOrderStatus.PENDING,
  SalesOrderStatus.CONFIRMED,
];

export function plannerConfig(): PlannerConfig {
  return {
    speedKmh: env.DISPATCH_SPEED_KMH,
    roadFactor: env.DISPATCH_ROAD_FACTOR,
    pickupDwellMin: env.DISPATCH_PICKUP_DWELL_MINUTES,
    dropDwellMin: env.DISPATCH_DROP_DWELL_MINUTES,
    holdMin: env.DISPATCH_HOLD_MINUTES,
    rushExtraHoldMin: env.DISPATCH_RUSH_EXTRA_HOLD_MINUTES,
    saverMaxExtraMin: env.DISPATCH_SAVER_MAX_EXTRA_MINUTES,
    standardMaxExtraMin: env.DISPATCH_STANDARD_MAX_EXTRA_MINUTES,
    sameCustomerMaxExtraMin: env.DISPATCH_SAME_CUSTOMER_MAX_EXTRA_MINUTES,
    minSavingRatio: env.DISPATCH_MIN_SAVING_RATIO,
    matchRadiusKm: env.DRIVER_MATCH_RADIUS_KM,
    lambdaKmPerMin: 0.02,
  };
}

// ───────────────────────────── hold visibility ─────────────────────────────

/** Latest planner holds, so shop/admin screens can say "waiting to combine" instead of "no driver". */
const currentHolds = new Map<string, { reason: PlannerHold["reason"]; releaseAt: Date }>();

export function getDispatchHold(orderId: string) {
  const hold = currentHolds.get(orderId);
  if (!hold || hold.releaseAt.getTime() < Date.now()) return null;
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
} satisfies Prisma.SalesOrderSelect;

type LoadedOrder = Prisma.SalesOrderGetPayload<{ select: typeof orderSelect }>;

function customerKeyOf(order: LoadedOrder): string {
  // Keep known checkout siblings together. With older independent orders there is no verified
  // recipient identity, so keep their handoffs separate even when the pin or phone matches.
  if (order.checkoutGroupId) return `g:${order.checkoutGroupId}`;
  return order.dispatchRecipient ? `r:${order.dispatchRecipient.recipientKey}` : `o:${order.id}`;
}

function toPlannerOrder(order: LoadedOrder, now: number): PlannerOrder | null {
  const drop = parseDeliveryAddressCoords(order.deliveryAddress);
  if (!drop || order.branch.latitude == null || order.branch.longitude == null) return null;
  const readyAt = (order.readyAt ?? order.createdAt).getTime();
  return {
    id: order.id,
    branchId: order.branchId,
    pickup: { latitude: order.branch.latitude, longitude: order.branch.longitude },
    drop,
    customerKey: customerKeyOf(order),
    groupId: order.combinedDelivery && order.checkoutGroupId ? order.checkoutGroupId : null,
    speed: order.deliverySpeed === DeliverySpeed.SAVER ? "SAVER" : "STANDARD",
    readyAgoMin: Math.max(0, (now - readyAt) / 60_000),
    declinedBy: parseDeclinedDriverIds(order.declinedByDriverIds),
    weightKg: estimateWeightKg(order.items),
    pickedUp: order.status === SalesOrderStatus.OUT_FOR_DELIVERY,
  };
}

function standaloneFare(order: LoadedOrder, planned: PlannerOrder | null): number {
  const distance =
    order.estimatedDistanceKm ?? (planned ? haversineKm(planned.pickup, planned.drop) : null);
  return distance != null ? computeDriverFare(distance) : env.DRIVER_DELIVERY_FEE;
}

/**
 * Orders a shop explicitly asked to dispatch (mark-ready, "Find a driver"), loaded by the next pass
 * whatever their age — see loadWaitingOrders. Drained by each pass that reads them.
 */
const requestedOrderIds = new Set<string>();

function takeRequestedOrderIds(): string[] {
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
async function loadWaitingOrders(includeOrderIds: string[] = []) {
  const freshSince = new Date(Date.now() - STALE_READY_ORDER_MAX_AGE_MS);
  // Packed early for a later hour: `readyAt` is still ahead, and no driver is called yet.
  const now = new Date();
  return prisma.salesOrder.findMany({
    where: {
      status: SalesOrderStatus.READY,
      assignedDriverId: null,
      // A driver found this shop closed: nobody else rides there until the shop asks again.
      pickupProblem: { equals: Prisma.DbNull },
      OR: [{ driverDispatchMode: null }, { driverDispatchMode: DriverDispatchMode.NEARCART }],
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

async function loadDrivers(now: number) {
  const drivers = await prisma.driver.findMany({
    where: {
      status: DriverStatus.VERIFIED,
      isAvailableForAssignment: true,
      lastKnownLatitude: { not: null },
      lastKnownLongitude: { not: null },
      lastLocationAt: { gte: new Date(now - env.DRIVER_LOCATION_STALE_MINUTES * 60_000) },
    },
    select: {
      id: true,
      vehicleType: true,
      shopBranchId: true,
      lastKnownLatitude: true,
      lastKnownLongitude: true,
      assignedOrders: {
        where: { status: { in: ACTIVE_DRIVER_ORDER_STATUSES } },
        select: { ...orderSelect, deliveryTrip: { select: { stops: true } } },
      },
    },
  });

  return drivers.map((driver): PlannerDriver => {
    const active = driver.assignedOrders;
    const tripIds = new Set(active.map((order) => order.deliveryTripId));
    const untracked = active.length > 0 && (tripIds.has(null) || tripIds.size > 1);
    const tripOrders = untracked ? [] : active.map((order) => toPlannerOrder(order, now));
    const tripUnmappable = tripOrders.some((order) => order === null);
    return {
      id: driver.id,
      location: { latitude: driver.lastKnownLatitude as number, longitude: driver.lastKnownLongitude as number },
      shopBranchId: driver.shopBranchId,
      capacity: vehicleCapacity(driver.vehicleType),
      maxLoadKg: vehicleLoadKg(driver.vehicleType),
      hasUntrackedActiveOrders: untracked || tripUnmappable,
      trip:
        active.length > 0 && !untracked && !tripUnmappable
          ? {
              id: active[0]!.deliveryTripId as string,
              orders: tripOrders as PlannerOrder[],
              stops: remainingTripStops(active[0]!.deliveryTrip?.stops, tripOrders as PlannerOrder[]),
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
async function recomputeTripMoney(tx: Prisma.TransactionClient, tripId: string, now: number) {
  const orders = await loadPaidTripOrders(tx, tripId);
  if (orders.length === 0) return null;
  const { routeKm, fare, standalone } = tripPay(orders, now);

  const delivered = orders.filter((order) => FINISHED_BY_DRIVER_STATUSES.includes(order.status));
  const deliveredSum = delivered.reduce((sum, order) => sum + Number(order.driverDeliveryFee ?? 0), 0);
  const open = orders
    .map((order, index) => ({ order, weight: standalone[index]! }))
    .filter(({ order }) => !FINISHED_BY_DRIVER_STATUSES.includes(order.status));
  const split = allocateFare(Math.max(0, fare - deliveredSum), open.map(({ order, weight }) => ({ id: order.id, weight })));

  for (const { order } of open) {
    await tx.salesOrder.update({
      where: { id: order.id },
      data: { driverDeliveryFee: toDecimal(split[order.id] ?? 0) },
    });
  }

  return { routeKm, fare };
}

/** What a trip still pays more for the orders in `addedIds`, compared with going without them. */
export async function extraPayForAdded(tripId: string, addedIds: ReadonlySet<string>): Promise<number | null> {
  const orders = await loadPaidTripOrders(prisma, tripId);
  const without = orders.filter((order) => !addedIds.has(order.id));
  if (without.length === 0 || without.length === orders.length) return null;
  const now = Date.now();
  return Math.max(0, Math.round((tripPay(orders, now).fare - tripPay(without, now).fare) * 100) / 100);
}

function loadPaidTripOrders(tx: Prisma.TransactionClient, tripId: string) {
  return tx.salesOrder.findMany({
    where: {
      deliveryTripId: tripId,
      status: { in: [...ACTIVE_DRIVER_ORDER_STATUSES, ...FINISHED_BY_DRIVER_STATUSES] },
    },
    select: orderSelect,
  });
}

function tripPay(orders: LoadedOrder[], now: number) {
  const planned = orders.map((order) => toPlannerOrder(order, now));
  const mappable = planned.filter((order): order is PlannerOrder => order !== null).map((order) => ({ ...order, pickedUp: false }));
  const config = plannerConfig();
  const route = mappable.length > 0 ? bestRoute(null, buildStops(mappable), {}, config) : null;
  // Paid on straight-line km, exactly like the single-order fare (computeDriverFare) — the planner
  // works in road-adjusted km, so undo that factor. A one-order trip therefore pays the old fare.
  const routeKm = (route?.routeKm ?? 0) / config.roadFactor;
  const stopCount = buildStops(mappable).length;
  const standalone = orders.map((order, index) => standaloneFare(order, planned[index] ?? null));
  const fare = tripFare(routeKm, stopCount, standalone, {
    base: env.DRIVER_FARE_BASE,
    perKm: env.DRIVER_FARE_PER_KM,
    extraStop: env.DRIVER_FARE_EXTRA_STOP,
    min: env.DRIVER_FARE_MIN,
    max: env.DRIVER_FARE_MAX,
  });

  return { routeKm, fare, standalone };
}

// ───────────────────────────── applying one assignment ─────────────────────────────

function describeTrip(stops: PlannerStop[]) {
  const pickups = stops.filter((stop) => stop.kind === "PICKUP").length;
  const drops = stops.filter((stop) => stop.kind === "DROP").length;
  const part = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
  return `${part(pickups, "pickup")} · ${part(drops, "drop")}`;
}

async function applyAssignment(assignment: PlannedAssignment, now: number): Promise<boolean> {
  const orderIds = assignment.addOrderIds;
  const result = await prisma.$transaction(async (tx) => {
    let tripId = assignment.tripId;
    if (tripId) {
      const trip = await tx.deliveryTrip.findFirst({
        where: { id: tripId, driverId: assignment.driverId, status: DeliveryTripStatus.ACTIVE },
        select: { id: true },
      });
      if (!trip) return null;
    } else {
      const created = await tx.deliveryTrip.create({
        data: {
          driverId: assignment.driverId,
          stops: assignment.stops as unknown as Prisma.InputJsonValue,
          routeKm: assignment.routeKm,
          driverFare: toDecimal(0),
        },
        select: { id: true },
      });
      tripId = created.id;
    }

    // Same single-statement guard as assignDriverToSalesOrder, widened to allow the driver's
    // other active orders only when they are on THIS trip. All-or-nothing: if any order was taken
    // meanwhile, the whole transaction (including a newly created trip) rolls back.
    const assignedAt = new Date(now);
    const goodsPaymentModes = await goodsPaymentModesFor(tx, orderIds, assignment.driverId);
    const affected = await tx.$executeRaw`
      UPDATE "SalesOrder"
      SET "assignedDriverId" = ${assignment.driverId},
          "assignedById" = NULL,
          "assignedAt" = ${assignedAt},
          "assignmentPhotosRequired" = ${env.DRIVER_PHOTOS_REQUIRED},
          "assignmentPackageProofRequired" = ${env.DRIVER_PICKUP_PACKAGE_PROOF_REQUIRED},
          "goodsPaymentMode" = ${goodsPaymentModeSql(goodsPaymentModes)},
          "deliveryTripId" = ${tripId}
      WHERE "id" IN (${Prisma.join(orderIds)})
        AND "status" = ${SalesOrderStatus.READY}
        AND "assignedDriverId" IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM "SalesOrder" AS "other"
          WHERE "other"."assignedDriverId" = ${assignment.driverId}
            AND "other"."status" IN (${SalesOrderStatus.READY}, ${SalesOrderStatus.OUT_FOR_DELIVERY})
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
        stops: assignment.stops as unknown as Prisma.InputJsonValue,
        routeKm: money?.routeKm ?? assignment.routeKm,
        driverFare: toDecimal(money?.fare ?? 0),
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
      await createAuditLog(tx, {
        organizationId: order.organizationId,
        actorUserId: null,
        action: AuditAction.ORDER_ASSIGN_DRIVER,
        entityType: "SalesOrder",
        entityId: order.id,
        before: { assignedDriverId: null },
        after: { assignedDriverId: assignment.driverId, deliveryTripId: tripId },
        meta: { driverId: assignment.driverId, tripId, kind: assignment.kind, tripOrderIds: orderIds },
      });
    }
    return { tripId, assigned };
  }, TRANSACTION_OPTIONS).catch((error) => {
    if (error instanceof DispatchRaceError) return null;
    throw error;
  });

  if (!result) return false;

  for (const order of result.assigned) {
    if (!order.externalOrderId) continue;
    void notifyOrderEvent({
      externalOrderId: order.externalOrderId,
      status: order.status,
      eventType: "DRIVER_ASSIGNED",
      assignedDriver: order.assignedDriver,
    });
  }

  const numbers = result.assigned.map((order) => `#${order.orderNumber}`).join(", ");
  const push =
    assignment.kind === "INSERTED"
      ? {
          // An app that can answer is asked; an older one can only be told.
          title: (await driverSupportsAccept(assignment.driverId)) ? "One more order for your trip?" : "Order added to your trip",
          body: `${numbers} is on your way. Your trip: ${describeTrip(assignment.stops)}.`,
        }
      : assignment.kind === "SINGLE"
        ? { title: "New delivery assigned", body: `You've been assigned order ${numbers}.` }
        : { title: "New multi-stop trip", body: `${describeTrip(assignment.stops)} — orders ${numbers}.` };
  void sendPushToDriver(assignment.driverId, {
    ...push,
    body: push.body + cashNeededNote(result.assigned),
    data: { salesOrderId: orderIds[0] ?? "", tripId: result.tripId },
    channelId: "order_alert",
  }).catch((error) => {
    console.warn(`[dispatch] Failed to notify driver ${assignment.driverId} of trip ${result.tripId}`, error);
  });

  return true;
}

class DispatchRaceError extends Error {}

// ───────────────────────────── trip upkeep ─────────────────────────────

/**
 * Call after any order leaves or finishes on a trip (delivered, cancelled, declined, timed out).
 * Closes the trip when nothing is left; otherwise refreshes the remaining stop plan and the fare.
 */
export async function refreshTrip(tripId: string | null | undefined): Promise<void> {
  if (!tripId) return;
  const now = Date.now();
  try {
    await prisma.$transaction(async (tx) => {
      const trip = await tx.deliveryTrip.findUnique({
        where: { id: tripId },
        select: { id: true, status: true, stops: true, driver: { select: { lastKnownLatitude: true, lastKnownLongitude: true } } },
      });
      if (!trip || trip.status !== DeliveryTripStatus.ACTIVE) return;

      const active = await tx.salesOrder.findMany({
        where: { deliveryTripId: tripId, status: { in: ACTIVE_DRIVER_ORDER_STATUSES } },
        select: orderSelect,
      });
      if (active.length === 0) {
        const delivered = await tx.salesOrder.count({ where: { deliveryTripId: tripId, status: { in: FINISHED_BY_DRIVER_STATUSES } } });
        await tx.deliveryTrip.update({
          where: { id: tripId },
          data: {
            status: delivered > 0 ? DeliveryTripStatus.COMPLETED : DeliveryTripStatus.CANCELLED,
            completedAt: new Date(now),
            stops: [],
          },
        });
        return;
      }

      const remaining = active.map((order) => toPlannerOrder(order, now)).filter((order): order is PlannerOrder => order !== null);
      const start =
        trip.driver.lastKnownLatitude != null && trip.driver.lastKnownLongitude != null
          ? { latitude: trip.driver.lastKnownLatitude, longitude: trip.driver.lastKnownLongitude }
          : null;
      const config = plannerConfig();
      const stops = remainingTripStops(trip.stops, remaining);
      const route = (stops && evaluateRoute(start, stops, {}, config))
        || bestRoute(start, buildStops(remaining), {}, config);
      const money = await recomputeTripMoney(tx, tripId, now);
      await tx.deliveryTrip.update({
        where: { id: tripId },
        data: {
          ...(route ? { stops: route.stops as unknown as Prisma.InputJsonValue } : {}),
          ...(money ? { routeKm: money.routeKm, driverFare: toDecimal(money.fare) } : {}),
        },
      });
    }, TRANSACTION_OPTIONS);
  } catch (error) {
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
export async function releaseTripSiblings(
  tripId: string | null | undefined,
  driverId: string,
  reason: "DECLINED" | "WATCHDOG_TIMEOUT" | "OFFER_EXPIRED" | "STAFF_REPLACED" | typeof NOT_ENOUGH_CASH,
  keep: ReadonlySet<string> = new Set(),
): Promise<string[]> {
  if (!tripId) return [];
  const siblings = (await prisma.salesOrder.findMany({
    where: { deliveryTripId: tripId, assignedDriverId: driverId, status: { in: ACTIVE_DRIVER_ORDER_STATUSES } },
    select: { id: true, organizationId: true, status: true, declinedByDriverIds: true, externalOrderId: true, pickedUpAt: true, goodsPaymentMode: true,
      goodsPayments: { where: { driverId, refundStatus: null }, select: { id: true } } },
  })).filter((order) => !keep.has(order.id));
  if (siblings.some((order) => order.status === SalesOrderStatus.OUT_FOR_DELIVERY || order.pickedUpAt || order.goodsPayments.length > 0)) {
    await refreshTrip(tripId);
    return [];
  }

  const released: string[] = [];
  for (const order of siblings) {
    const declinedByDriverIds = Array.from(new Set([...parseDeclinedDriverIds(order.declinedByDriverIds), driverId]));
    const refunds = await prisma.$transaction(async (tx) => {
      const { count } = await tx.salesOrder.updateMany({
        where: { id: order.id, assignedDriverId: driverId, status: SalesOrderStatus.READY },
        data: {
          assignedDriverId: null,
          assignedById: null,
          assignedAt: null,
          arrivedForPickupAt: null,
          pickupProblem: Prisma.DbNull,
          deliveryDelay: Prisma.DbNull,
          deliveryTripId: null,
          declinedByDriverIds,
        },
      });
      // Only for a payment made at this very moment: a paid trip isn't given up (see above).
      return count === 0 ? null : openGoodsRefunds(tx, driverId, [order], GoodsRefundReason.DRIVER_CHANGED);
    }, TRANSACTION_OPTIONS);
    if (!refunds) continue;
    void tellAboutRefunds(refunds);
    released.push(order.id);
    void createAuditLog(prisma, {
      organizationId: order.organizationId,
      action: AuditAction.ORDER_DRIVER_DECLINE,
      entityType: "SalesOrder",
      entityId: order.id,
      before: { assignedDriverId: driverId, deliveryTripId: tripId },
      after: { assignedDriverId: null },
      meta: { driverId, declinedByDriverIds, reason, releasedWithTrip: tripId },
    }).catch(() => undefined);
    if (order.externalOrderId) {
      void notifyOrderEvent({ externalOrderId: order.externalOrderId, status: SalesOrderStatus.READY, eventType: "DRIVER_UNASSIGNED" });
    }
  }
  await refreshTrip(tripId);
  return released;
}

// ───────────────────────────── the run ─────────────────────────────

export interface DispatchRunSummary {
  assigned: string[];
  held: string[];
  unassigned: string[];
}

let running: Promise<DispatchRunSummary> | null = null;
let rerunRequested = false;

/**
 * Single-flight entry point. Never throws. `orderIds`: orders a person explicitly asked to
 * dispatch — the run considers them even past the staleness cap (see loadWaitingOrders).
 */
export function runDispatch(reason: string, options: { orderIds?: string[] } = {}): Promise<DispatchRunSummary> {
  const orderIds = options.orderIds ?? [];
  orderIds.forEach((id) => requestedOrderIds.add(id));
  if (running) {
    rerunRequested = true;
    if (orderIds.length === 0) return running;
    // The run in progress may be on its last pass, already past reading the requested ids: then
    // they get a run of their own once it ends, so the caller's answer covers its orders.
    return running.then((summary) =>
      orderIds.some((id) => requestedOrderIds.has(id)) ? runDispatch(reason, { orderIds }) : summary,
    );
  }
  running = (async () => {
    let summary: DispatchRunSummary = { assigned: [], held: [], unassigned: [] };
    let passes = 0;
    do {
      rerunRequested = false;
      passes += 1;
      try {
        summary = env.DISPATCH_BATCHING_ENABLED ? await dispatchOnce() : await legacyDispatchOnce();
      } catch (error) {
        console.warn(`[dispatch] Run failed (${reason})`, error);
      }
    } while (rerunRequested && passes < 3);
    return summary;
  })().finally(() => {
    running = null;
  });
  return running;
}

async function legacyAssign(order: LoadedOrder): Promise<boolean> {
  try {
    const driver = await findNearestFreeDriver(order.branchId, parseDeclinedDriverIds(order.declinedByDriverIds));
    if (!driver) return false;
    await assignDriverToSalesOrder(order.organizationId, order.id, null, driver.id);
    return true;
  } catch (error) {
    console.warn(`[dispatch] Nearest-free-driver fallback failed for order ${order.id}`, error);
    return false;
  }
}

async function legacyDispatchOnce(): Promise<DispatchRunSummary> {
  const summary: DispatchRunSummary = { assigned: [], held: [], unassigned: [] };
  for (const order of await loadWaitingOrders(takeRequestedOrderIds())) {
    (await legacyAssign(order) ? summary.assigned : summary.unassigned).push(order.id);
  }
  return summary;
}

async function dispatchOnce(): Promise<DispatchRunSummary> {
  const now = Date.now();
  const summary: DispatchRunSummary = { assigned: [], held: [], unassigned: [] };
  const waiting = await loadWaitingOrders(takeRequestedOrderIds());
  if (waiting.length === 0) {
    currentHolds.clear();
    return summary;
  }

  const plannable: PlannerOrder[] = [];
  for (const order of waiting) {
    const planned = toPlannerOrder(order, now);
    if (planned) plannable.push(planned);
    // No coordinates on the branch or the drop: nothing to route, keep the old behaviour.
    else (await legacyAssign(order) ? summary.assigned : summary.unassigned).push(order.id);
  }
  if (plannable.length === 0) return summary;

  const groupIds = [...new Set(plannable.map((order) => order.groupId).filter((id): id is string => id !== null))];
  const pendingGroupSiblings: Record<string, number> = {};
  if (groupIds.length > 0) {
    const siblings = await prisma.salesOrder.groupBy({
      by: ["checkoutGroupId"],
      where: { checkoutGroupId: { in: groupIds }, status: { in: OPEN_BEFORE_READY_STATUSES } },
      _count: { _all: true },
    });
    siblings.forEach((row) => {
      if (row.checkoutGroupId) pendingGroupSiblings[row.checkoutGroupId] = row._count._all;
    });
  }

  const drivers = await loadDrivers(now);
  const plan = planDispatch({ orders: plannable, drivers, pendingGroupSiblings, config: plannerConfig() });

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
      if (!applied) rerunRequested = true;
    } catch (error) {
      console.warn(`[dispatch] Applying assignment to driver ${assignment.driverId} failed`, error);
      summary.unassigned.push(...assignment.addOrderIds);
    }
  }
  summary.unassigned.push(...plan.unassignedOrderIds);

  if (plan.assignments.length > 0 || plan.rush) {
    console.log(
      `[dispatch] ${plan.assignments.map((a) => `${a.kind}:${a.addOrderIds.length}→${a.driverId.slice(-6)}`).join(" ") || "no assignments"}` +
        ` | held ${summary.held.length} | waiting ${summary.unassigned.length}${plan.rush ? " | RUSH" : ""}`,
    );
  }
  return summary;
}
