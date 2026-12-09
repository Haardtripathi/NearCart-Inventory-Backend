import { AuditAction, DriverDispatchMode, NotificationLogType, Prisma, SalesOrderStatus } from "@prisma/client";

import { env } from "../../config/env";
import { prisma } from "../../config/prisma";
import { ApiError } from "../../utils/ApiError";
import { createAuditLog } from "../audit/audit.service";
import { notifyOrderEvent } from "../../services/order-event-webhook.service";
import { sendPushToDriver, sendPushToOrgStaff } from "../../services/push-notification.service";
import { upsertDeviceToken } from "../../services/device-tokens.service";
import { uploadImageToCloudinary } from "../uploads/uploads.service";
import { recordNotificationLog } from "../notifications/notifications.service";
import { buildOrderPaymentView } from "../../utils/orderPayment";
import { refreshTrip, releaseTripSiblings, runDispatch } from "../dispatch/dispatch.service";
import {
  notifyStaffOfAutoAssignFailure,
  notifyStaffOwnDriverNeeded,
  parseDeclinedDriverIds,
} from "../sales-orders/sales-orders.service";

const DRIVER_VISIBLE_STATUSES: SalesOrderStatus[] = [SalesOrderStatus.READY, SalesOrderStatus.OUT_FOR_DELIVERY];

function serializeDriverOrder(order: Awaited<ReturnType<typeof findAssignedOrder>>) {
  return {
    id: order.id,
    orderNumber: order.orderNumber,
    status: order.status,
    notes: order.notes,
    total: order.total,
    // Lets the driver clients tell cash-to-collect (UNPAID/PARTIAL) from prepaid (PAID) — was
    // omitted, so neither app could show a "Collect ₹X cash" prompt at the customer's door.
    paymentStatus: order.paymentStatus,
    // `total` above is GOODS value only. `amountToCollect` is what the driver must actually take
    // from the customer at the door — for a NearCart order that's the customer's full payable
    // amount incl. delivery fee minus discounts (COD), or 0 when prepaid online / paid at the
    // shop. `payment` (nullable: walk-in/phone orders and older pushes have none) carries the
    // method + breakdown behind it. Driver clients must show `amountToCollect`, never `total`.
    // See utils/orderPayment.ts for the exact rules.
    ...buildOrderPaymentView(order),
    // Distance-based driver fare for this specific delivery, computed at mark-ready time (see
    // computeDriverFare/markSalesOrderReady in sales-orders.service.ts). Both null for orders that
    // predate the feature or whose branch/deliveryAddress coordinates were missing — client apps
    // should treat a null driverDeliveryFee as "fare unavailable for this order", not zero.
    estimatedDistanceKm: order.estimatedDistanceKm,
    driverDeliveryFee: order.driverDeliveryFee != null ? Number(order.driverDeliveryFee) : null,
    organization: {
      id: order.organization.id,
      name: order.organization.name,
      phone: order.organization.phone,
    },
    branch: {
      id: order.branch.id,
      name: order.branch.name,
      phone: order.branch.phone,
      addressLine1: order.branch.addressLine1,
      addressLine2: order.branch.addressLine2,
      city: order.branch.city,
      state: order.branch.state,
      postalCode: order.branch.postalCode,
      // Pickup-point coordinates for the driver app's map screen — see Branch.latitude/longitude
      // doc comment. Nullable for branches that predate that column / never had it backfilled.
      latitude: order.branch.latitude,
      longitude: order.branch.longitude,
      // Cloudinary URL from the branch's compulsory shop-photo verification (see
      // Branch.shopPhotoUrl doc comment) — was captured on the shop-owner side but never
      // forwarded to either driver client, so both apps fell back to a generic building icon
      // regardless of whether a real photo existed. Nullable for branches that predate/skipped
      // verification.
      shopPhotoUrl: order.branch.shopPhotoUrl,
    },
    customer: order.customer
      ? {
          name: order.customer.name,
          phone: order.customer.phone,
        }
      : null,
    // Structured `{ addressLine, latitude, longitude }` populated at bridge order-creation time
    // (see marketplace.service.ts createBridgedSalesOrder). Falls back to the customer's generic
    // address only for pre-migration rows where deliveryAddress is still null — the customer's
    // address can be stale/wrong for a repeat customer ordering somewhere new, so this fallback
    // is a courtesy for old data, not the primary source going forward.
    deliveryAddress: order.deliveryAddress ?? order.customer?.address ?? null,
    items: order.items.map((item) => ({
      productName: item.productNameSnapshot,
      variantName: item.variantNameSnapshot,
      sku: item.skuSnapshot,
      quantity: item.quantity,
    })),
    assignedAt: order.assignedAt,
    readyAt: order.readyAt,
    arrivedForPickupAt: order.arrivedForPickupAt,
    pickedUpAt: order.pickedUpAt,
    deliveredAt: order.deliveredAt,
    deliveryProofPhotoUrl: order.deliveryProofPhotoUrl,
    // Delivery batching (2026-09-26). Orders sharing a deliveryTripId are one multi-stop trip —
    // see GET /driver/orders/trip for the ordered stop list. SAVER = customer accepted a slower,
    // shared delivery.
    deliveryTripId: order.deliveryTripId,
    deliverySpeed: order.deliverySpeed,
  };
}

async function findAssignedOrder(driverId: string, orderId: string) {
  const order = await prisma.salesOrder.findFirst({
    where: {
      id: orderId,
      assignedDriverId: driverId,
    },
    include: {
      items: true,
      branch: true,
      customer: true,
      organization: true,
    },
  });

  if (!order) {
    throw ApiError.notFound("Order not found or not assigned to you");
  }

  return order;
}

export async function listDriverOrders(driverId: string) {
  const orders = await prisma.salesOrder.findMany({
    where: {
      assignedDriverId: driverId,
      status: { in: DRIVER_VISIBLE_STATUSES },
    },
    include: {
      items: true,
      branch: true,
      customer: true,
      organization: true,
      deliveryTrip: { select: { stops: true } },
    },
    orderBy: {
      assignedAt: "asc",
    },
  });

  // On a multi-stop trip, list orders in the order the driver should act on them (position of the
  // order's next stop in the plan), so a client that shows "the first order" shows the right one.
  const nextStopIndex = (order: (typeof orders)[number]) => {
    const stops = parseTripStops(order.deliveryTrip?.stops);
    const wanted = order.status === SalesOrderStatus.READY ? "PICKUP" : "DROP";
    const index = stops.findIndex((stop) => stop.kind === wanted && stop.orderIds.includes(order.id));
    return index === -1 ? Number.MAX_SAFE_INTEGER : index;
  };
  const ranked = orders
    .map((order, arrival) => ({ order, rank: nextStopIndex(order), arrival }))
    .sort((a, b) => a.rank - b.rank || a.arrival - b.arrival);
  const accepted = await findAcceptedAssignments(orders);

  return ranked.map(({ order, rank }) => ({
    ...serializeDriverOrder(order),
    tripStopIndex: rank === Number.MAX_SAFE_INTEGER ? null : rank,
    // When the driver accepted this assignment (null = not yet / accepted before this existed).
    acceptedAt: accepted.get(order.id) ?? null,
  }));
}

interface TripStopJson {
  kind: "PICKUP" | "DROP";
  orderIds: string[];
  branchId?: string;
  latitude: number;
  longitude: number;
}

/** DeliveryTrip.stops may come back as a JSON string through the libSQL adapter (see
 *  parseDeclinedDriverIds) — tolerate both, and anything malformed as "no plan". */
function parseTripStops(value: unknown): TripStopJson[] {
  let parsed = value;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(
    (stop): stop is TripStopJson =>
      typeof stop === "object" &&
      stop !== null &&
      (stop.kind === "PICKUP" || stop.kind === "DROP") &&
      Array.isArray(stop.orderIds),
  );
}

/**
 * GET /driver/orders/trip — the driver's current trip as an ordered list of stops, each with what
 * to do there (which orders to collect or hand over, where, whom to call). `null` when the driver
 * has no trip (no active orders, or only an order assigned by hand outside the trip system).
 */
export async function getCurrentDriverTrip(driverId: string) {
  const trip = await prisma.deliveryTrip.findFirst({
    where: { driverId, status: "ACTIVE" },
    orderBy: { createdAt: "desc" },
    include: {
      orders: {
        where: { status: { in: DRIVER_VISIBLE_STATUSES }, assignedDriverId: driverId },
        include: { items: true, branch: true, customer: true, organization: true },
      },
    },
  });
  if (!trip || trip.orders.length === 0) return null;

  const byId = new Map(trip.orders.map((order) => [order.id, order]));
  const stops = parseTripStops(trip.stops)
    .map((stop) => {
      // A pickup stop only lists orders still waiting to be collected there; a drop only those
      // still to hand over. Orders that left the trip (cancelled/declined) are gone from both.
      const orders = stop.orderIds
        .map((id) => byId.get(id))
        .filter((order): order is NonNullable<typeof order> => Boolean(order))
        .filter((order) => (stop.kind === "PICKUP" ? order.status === SalesOrderStatus.READY : true));
      if (orders.length === 0) return null;
      const first = orders[0]!;
      const address = first.deliveryAddress as { addressLine?: string } | string | null;
      const addressLine =
        typeof address === "object" && address !== null ? address.addressLine ?? null : null;
      return {
        kind: stop.kind,
        latitude: stop.latitude,
        longitude: stop.longitude,
        orderIds: orders.map((order) => order.id),
        orderNumbers: orders.map((order) => order.orderNumber),
        title: stop.kind === "PICKUP" ? first.branch.name : first.customer?.name ?? "Customer",
        phone: stop.kind === "PICKUP" ? first.branch.phone : first.customer?.phone ?? null,
        address:
          stop.kind === "PICKUP"
            ? [first.branch.addressLine1, first.branch.addressLine2, first.branch.city].filter(Boolean).join(", ")
            : addressLine,
        // Cash to collect at this drop, summed over its orders (0 when prepaid).
        amountToCollect:
          stop.kind === "DROP"
            ? orders.reduce((sum, order) => sum + Number(buildOrderPaymentView(order).amountToCollect ?? 0), 0)
            : 0,
      };
    })
    .filter((stop): stop is NonNullable<typeof stop> => stop !== null);

  return {
    id: trip.id,
    routeKm: Math.round(trip.routeKm * 10) / 10,
    driverFare: Number(trip.driverFare),
    orderCount: trip.orders.length,
    stops,
    orders: trip.orders.map((order) => serializeDriverOrder(order)),
  };
}

/**
 * POST /driver/orders/:id/arrived — new feature (2026-08-07 cross-app fix round, contract locked
 * against a client agent building the corresponding driver-app UI in parallel): the assigned
 * driver confirms they've physically reached the branch/pickup point, before pickup. Only valid
 * from READY (assigned, not yet picked up) and only once per order — a second call (or a call
 * before pickup precondition is met) is a clean 400, not silently ignored, so a retrying client
 * gets an unambiguous signal rather than looking like it worked twice.
 */
export async function arriveDriverOrder(driverId: string, orderId: string) {
  const order = await findAssignedOrder(driverId, orderId);

  if (order.status !== SalesOrderStatus.READY) {
    throw ApiError.badRequest(
      "Only orders that are READY (assigned but not yet picked up) can be marked arrived",
    );
  }

  if (order.arrivedForPickupAt) {
    throw ApiError.badRequest("Arrival for this order has already been recorded");
  }

  const updated = await prisma.$transaction(async (tx) => {
    // Same atomic-updateMany-then-conflict pattern as pickupDriverOrder/deliverDriverOrder above —
    // closes the same "two concurrent calls" race, plus doubles as the re-check against a
    // just-recorded arrival (arrivedForPickupAt: null in the WHERE) so two racing calls can't both
    // "succeed".
    const { count } = await tx.salesOrder.updateMany({
      where: {
        id: orderId,
        assignedDriverId: driverId,
        status: SalesOrderStatus.READY,
        arrivedForPickupAt: null,
      },
      data: {
        arrivedForPickupAt: new Date(),
      },
    });

    if (count === 0) {
      throw ApiError.conflict(
        "Order is no longer eligible for an arrival update — it may have changed state or already been marked arrived",
      );
    }

    const result = await tx.salesOrder.findUniqueOrThrow({
      where: { id: orderId },
      include: {
        items: true,
        branch: true,
        customer: true,
        organization: true,
      },
    });

    await createAuditLog(tx, {
      organizationId: order.organizationId,
      action: AuditAction.ORDER_DRIVER_ARRIVED,
      entityType: "SalesOrder",
      entityId: order.id,
      before: { arrivedForPickupAt: null },
      after: { arrivedForPickupAt: result.arrivedForPickupAt },
      meta: { driverId },
    });

    return result;
  });

  // Staff-facing alert, same record+push pattern as every other org-staff notification in this
  // codebase (see marketplace.service.ts's NEW_ORDER handling / sales-orders.service.ts's
  // notifyStaffOfAutoAssignFailure) — fire-and-forget, a failure here must never fail the arrival
  // update itself, which has already committed by this point.
  const title = "Driver arrived for pickup";
  const body = `Driver has arrived for pickup — Order #${updated.orderNumber}.`;
  const notificationData = { salesOrderId: updated.id, driverId };

  void sendPushToOrgStaff(
    updated.organizationId,
    { title, body, data: notificationData, channelId: "order_alert" },
    { branchId: updated.branchId },
  ).catch((error) => {
    console.warn(
      `[driver-orders] Failed to push driver-arrived alert to org staff for order ${updated.id}`,
      error,
    );
  });

  void recordNotificationLog(prisma, {
    organizationId: updated.organizationId,
    type: NotificationLogType.ORDER_DRIVER_ARRIVED,
    title,
    body,
    data: notificationData,
  }).catch((error) => {
    console.warn(
      `[driver-orders] Failed to record driver-arrived notification log for order ${updated.id}`,
      error,
    );
  });

  return serializeDriverOrder(updated);
}

/**
 * Which of these assignments the driver has accepted — an ORDER_DRIVER_ACCEPT audit row by that
 * driver written after the order's current `assignedAt` (an older row belongs to an earlier
 * assignment of the same order, e.g. before a decline and re-dispatch).
 */
export async function findAcceptedAssignments(
  orders: Array<{ id: string; assignedDriverId: string | null; assignedAt: Date | null }>,
): Promise<Map<string, Date>> {
  const accepted = new Map<string, Date>();
  const assigned = orders.filter((order) => order.assignedDriverId && order.assignedAt);
  if (assigned.length === 0) return accepted;

  const earliest = new Date(Math.min(...assigned.map((order) => order.assignedAt!.getTime())));
  const rows = await prisma.auditLog.findMany({
    where: {
      action: AuditAction.ORDER_DRIVER_ACCEPT,
      entityType: "SalesOrder",
      entityId: { in: assigned.map((order) => order.id) },
      createdAt: { gte: earliest },
    },
    select: { entityId: true, meta: true, createdAt: true },
  });

  const byId = new Map(assigned.map((order) => [order.id, order]));
  for (const row of rows) {
    const order = row.entityId ? byId.get(row.entityId) : undefined;
    if (!order || row.createdAt < order.assignedAt!) continue;
    let meta: unknown = row.meta;
    if (typeof meta === "string") {
      try {
        meta = JSON.parse(meta);
      } catch {
        meta = null;
      }
    }
    const driverId = meta && typeof meta === "object" ? (meta as Record<string, unknown>).driverId : null;
    if (driverId !== order.assignedDriverId) continue;
    const previous = accepted.get(order.id);
    if (!previous || row.createdAt < previous) accepted.set(order.id, row.createdAt);
  }
  return accepted;
}

/**
 * POST /driver/orders/:id/accept — the driver took the offer ("I'm on my way"). Until 2026-12-09
 * accepting was purely client-side, so the server could not tell a driver riding to the shop from
 * one who never saw the order: the no-show watchdog took every assignment away after
 * DRIVER_ASSIGNMENT_STALE_MINUTES unless the driver had already reached the shop, and switched the
 * driver offline too. An accepted assignment now gets DRIVER_ACCEPTED_STALE_MINUTES instead.
 * Accepting one order of a multi-stop trip accepts the whole trip (the offer card shows the trip
 * as one). Idempotent.
 */
export async function acceptDriverOrder(driverId: string, orderId: string) {
  const order = await findAssignedOrder(driverId, orderId);

  if (order.status !== SalesOrderStatus.READY) {
    throw ApiError.badRequest("Only orders waiting for pickup can be accepted");
  }

  const orders = order.deliveryTripId
    ? await prisma.salesOrder.findMany({
        where: { deliveryTripId: order.deliveryTripId, assignedDriverId: driverId, status: SalesOrderStatus.READY },
        select: { id: true, organizationId: true, assignedDriverId: true, assignedAt: true },
      })
    : [{ id: order.id, organizationId: order.organizationId, assignedDriverId: order.assignedDriverId, assignedAt: order.assignedAt }];

  const already = await findAcceptedAssignments(orders);
  const now = new Date();
  for (const item of orders) {
    if (already.has(item.id)) continue;
    await createAuditLog(prisma, {
      organizationId: item.organizationId,
      action: AuditAction.ORDER_DRIVER_ACCEPT,
      entityType: "SalesOrder",
      entityId: item.id,
      meta: { driverId, tripId: order.deliveryTripId },
    });
  }

  return {
    acceptedOrderIds: orders.map((item) => item.id),
    acceptedAt: already.get(order.id) ?? now,
  };
}

export async function pickupDriverOrder(driverId: string, orderId: string) {
  const order = await findAssignedOrder(driverId, orderId);

  if (order.status !== SalesOrderStatus.READY) {
    throw ApiError.badRequest("Only orders that are READY can be picked up");
  }

  const updated = await prisma.$transaction(async (tx) => {
    // Guard against two concurrent pickup calls for the same order (e.g. a flaky mobile client
    // retrying the request): the WHERE clause's status + assignedDriverId checks are evaluated
    // atomically as part of the single UPDATE statement (true on SQLite/libSQL just as it was on
    // Postgres pre-migration — see sales-orders.service.ts's assignDriverToSalesOrder for the
    // fuller writeup of why a single atomic UPDATE, not a row lock, is what actually closes this
    // race on this engine), so only the first caller can win.
    const { count } = await tx.salesOrder.updateMany({
      where: { id: orderId, assignedDriverId: driverId, status: SalesOrderStatus.READY },
      data: {
        status: SalesOrderStatus.OUT_FOR_DELIVERY,
        pickedUpAt: new Date(),
      },
    });

    if (count === 0) {
      throw ApiError.conflict("Order is no longer READY — it may have already been picked up");
    }

    const result = await tx.salesOrder.findUniqueOrThrow({
      where: { id: orderId },
      include: {
        items: true,
        branch: true,
        customer: true,
        organization: true,
      },
    });

    await createAuditLog(tx, {
      organizationId: order.organizationId,
      action: AuditAction.ORDER_PICKUP,
      entityType: "SalesOrder",
      entityId: order.id,
      before: { status: order.status },
      after: { status: result.status, pickedUpAt: result.pickedUpAt },
      meta: { driverId },
    });

    return result;
  });

  if (updated.externalOrderId) {
    void notifyOrderEvent({
      externalOrderId: updated.externalOrderId,
      status: updated.status,
      eventType: "OUT_FOR_DELIVERY",
    });
  }

  void refreshTrip(updated.deliveryTripId);

  return serializeDriverOrder(updated);
}

/**
 * `photo`, when provided, is a delivery-proof snapshot captured by the driver app right before
 * confirming drop-off — uploaded to Cloudinary BEFORE the transaction below (an external network
 * call has no business holding a DB transaction open), so a failed upload throws and the order
 * simply stays OUT_FOR_DELIVERY, same as any other pre-transaction failure. Optional: a driver
 * without a working camera/upload still needs to be able to mark an order delivered, so this
 * never blocks the status transition itself.
 */
export async function deliverDriverOrder(
  driverId: string,
  orderId: string,
  photo?: { buffer: Buffer; originalname: string },
) {
  const order = await findAssignedOrder(driverId, orderId);

  if (order.status !== SalesOrderStatus.OUT_FOR_DELIVERY) {
    throw ApiError.badRequest("Only orders that are OUT_FOR_DELIVERY can be marked delivered");
  }

  let deliveryProofPhotoUrl: string | undefined;
  if (photo) {
    const upload = await uploadImageToCloudinary({
      fileBuffer: photo.buffer,
      originalFilename: photo.originalname,
      scope: "general",
      ownerId: `driver-${driverId}`,
    });
    deliveryProofPhotoUrl = upload.url;
  }

  const updated = await prisma.$transaction(async (tx) => {
    // Guard against two concurrent deliver calls for the same order — see pickupDriverOrder
    // above for the same pattern/rationale.
    const { count } = await tx.salesOrder.updateMany({
      where: { id: orderId, assignedDriverId: driverId, status: SalesOrderStatus.OUT_FOR_DELIVERY },
      data: {
        status: SalesOrderStatus.DELIVERED,
        deliveredAt: new Date(),
        ...(deliveryProofPhotoUrl
          ? { deliveryProofPhotoUrl, deliveryProofPhotoAt: new Date() }
          : {}),
      },
    });

    if (count === 0) {
      throw ApiError.conflict("Order is no longer OUT_FOR_DELIVERY — it may have already been delivered");
    }

    const result = await tx.salesOrder.findUniqueOrThrow({
      where: { id: orderId },
      include: {
        items: true,
        branch: true,
        customer: true,
        organization: true,
      },
    });

    await createAuditLog(tx, {
      organizationId: order.organizationId,
      action: AuditAction.ORDER_DELIVER,
      entityType: "SalesOrder",
      entityId: order.id,
      before: { status: order.status },
      after: { status: result.status, deliveredAt: result.deliveredAt },
      meta: { driverId },
    });

    return result;
  });

  if (updated.externalOrderId) {
    void notifyOrderEvent({
      externalOrderId: updated.externalOrderId,
      status: updated.status,
      eventType: "DELIVERED",
      // See NotifyOrderEventInput's doc comment — lets NearCart show the same delivery-proof
      // photo shop staff see, when the driver attached one.
      deliveryProofPhotoUrl: updated.deliveryProofPhotoUrl,
    });
  }

  // Audit fix 2026-09-26: a driver finishing a delivery never triggered any matching, so an order
  // that went READY while every driver was busy sat unassigned until someone toggled online. Close
  // or re-plan the trip, then let the dispatcher use the freed capacity.
  void refreshTrip(updated.deliveryTripId).then(() => runDispatch("driver-delivered"));

  return serializeDriverOrder(updated);
}

/**
 * A driver declining an assignment before pickup — previously had no API-level path at all, only
 * a manager manually re-calling assign-driver with a different driver from the dashboard. Only
 * valid pre-pickup (status READY): once OUT_FOR_DELIVERY the driver already has the goods
 * physically in hand, which is a "return/reassign in person" problem, not a decline.
 *
 * Unassigns the declining driver and puts the order back to a bare READY/unassigned state, then
 * best-effort tries the same nearest-free-driver auto-match `markSalesOrderReady` uses so the
 * order doesn't just sit unassigned until a manager notices — same fire-and-forget posture as
 * that auto-assign call: a failure here must never turn a successful decline into an error
 * response.
 *
 * Bug fixed 2026-08-07 (E2E_SCENARIOS_FAILURE_EDGECASES.md C5): this used to only exclude the
 * CURRENT decliner from the immediate re-match (`findNearestFreeDriver(branchId, driverId)`), with
 * no memory of anyone who'd declined this order previously. With 2+ drivers online, that let an
 * order ping-pong indefinitely between them (A declines -> B; B declines -> A is free again, gets
 * re-matched to the exact order they already turned down). Now appends `driverId` to the order's
 * persisted `declinedByDriverIds` (see schema.prisma) and excludes the FULL accumulated set on
 * every re-match attempt, not just the latest decliner.
 */
export async function declineDriverOrder(driverId: string, orderId: string) {
  const order = await findAssignedOrder(driverId, orderId);

  if (order.status !== SalesOrderStatus.READY) {
    throw ApiError.badRequest("Only orders that are READY (not yet picked up) can be declined");
  }

  const declinedByDriverIds = Array.from(
    new Set([...parseDeclinedDriverIds(order.declinedByDriverIds), driverId]),
  );

  const updated = await prisma.$transaction(async (tx) => {
    const { count } = await tx.salesOrder.updateMany({
      where: { id: orderId, assignedDriverId: driverId, status: SalesOrderStatus.READY },
      data: {
        assignedDriverId: null,
        assignedById: null,
        assignedAt: null,
        // The arrival belonged to the driver being removed. Left set, the shop's timeline kept
        // showing "Driver at your shop" with no driver assigned, and the NEXT driver's own
        // arrival was swallowed by markArrivedForPickup's already-arrived no-op (found on-device
        // 2026-09-20).
        arrivedForPickupAt: null,
        deliveryTripId: null,
        declinedByDriverIds,
      },
    });

    if (count === 0) {
      throw ApiError.conflict("Order is no longer assigned to you — it may have already changed state");
    }

    const result = await tx.salesOrder.findUniqueOrThrow({
      where: { id: orderId },
      include: { items: true, branch: true, customer: true, organization: true },
    });

    await createAuditLog(tx, {
      organizationId: order.organizationId,
      action: AuditAction.ORDER_DRIVER_DECLINE,
      entityType: "SalesOrder",
      entityId: order.id,
      before: { status: order.status, assignedDriverId: driverId },
      after: { status: result.status, assignedDriverId: null },
      meta: { driverId, declinedByDriverIds },
    });

    return result;
  });

  // The shop chose its own driver for this order: never auto-reassign — the shop picks again.
  if (updated.driverDispatchMode === DriverDispatchMode.OWN_DRIVER) {
    if (updated.externalOrderId) {
      void notifyOrderEvent({
        externalOrderId: updated.externalOrderId,
        status: updated.status,
        eventType: "DRIVER_UNASSIGNED",
      });
    }
    const decliner = await prisma.driver.findUnique({ where: { id: driverId }, select: { fullName: true } });
    void notifyStaffOwnDriverNeeded(updated.organizationId, updated, "DECLINED", decliner?.fullName);
    return serializeDriverOrder(updated);
  }

  // Delivery batching: declining one stop of a trip nothing has been collected on gives up the
  // whole trip (a basket must not end up split between this driver and another). Then the
  // dispatcher re-plans everything that is now waiting, this driver excluded via decline history.
  await releaseTripSiblings(order.deliveryTripId, driverId, "DECLINED");
  await runDispatch("driver-declined");
  const afterDispatch = await prisma.salesOrder.findUniqueOrThrow({
    where: { id: updated.id },
    include: { items: true, branch: true, customer: true, organization: true },
  });
  if (afterDispatch.assignedDriverId || afterDispatch.status !== SalesOrderStatus.READY) {
    return serializeDriverOrder(afterDispatch);
  }

  // No replacement driver found (or re-assignment attempt failed) — the order is back to
  // unassigned READY. Without this, NearCart never learns the assignment was reversed and keeps
  // showing the declining driver's stale name/phone on the order until some later event
  // overwrites it (see the matching DRIVER_UNASSIGNED branch added to NearCart's
  // applyInventoryOrderEvent). Fire-and-forget, same resilience posture as every other call here.
  if (updated.externalOrderId) {
    void notifyOrderEvent({
      externalOrderId: updated.externalOrderId,
      status: updated.status,
      eventType: "DRIVER_UNASSIGNED",
    });
  }

  // Bug fixed 2026-08-08 (bug-hunt sweep): this fallthrough — a decline whose re-match also found
  // no replacement driver — used to leave the order READY-and-unassigned with zero staff-facing
  // trace, same blind spot `notifyStaffOfAutoAssignFailure` was written to close for
  // `markSalesOrderReady`'s auto-assign path (see sales-orders.service.ts). That fix never got
  // wired up here even though a decline landing an order back in this exact state is arguably more
  // common in practice than the ready-time case. Same best-effort/never-throws posture as every
  // other call site — this must never turn a successful decline into an error response.
  void notifyStaffOfAutoAssignFailure(updated.organizationId, updated);

  return serializeDriverOrder(updated);
}

/**
 * Toggles a driver's own "online/offline" availability for nearest-free-driver auto-assignment
 * (see sales-orders.service.ts's findNearestFreeDriver). Going offline does NOT unassign any
 * order already in progress — it only takes the driver out of consideration for *future*
 * auto-matches.
 *
 * Fix (2026-08-07, E2E_SCENARIOS_FAILURE_EDGECASES.md C4): coming back online used to be a pure
 * no-op beyond the flag flip itself — any order that went READY while this driver (and every
 * other driver) was offline stayed unassigned forever unless a manager manually intervened, even
 * after a driver who could have taken it came back online. Now, on a false -> true transition
 * only, best-effort tries to match this driver to the single nearest eligible unassigned READY
 * order (see `findNearestUnassignedOrderForDriver`) — same fire-and-forget resilience posture as
 * every other auto-assign call site in this file: a failure here must never turn a successful
 * availability update into an error response.
 */
export async function updateDriverAvailability(driverId: string, isAvailableForAssignment: boolean) {
  const updated = await prisma.driver.update({
    where: { id: driverId },
    data: { isAvailableForAssignment },
    select: {
      id: true,
      isAvailableForAssignment: true,
      lastKnownLatitude: true,
      lastKnownLongitude: true,
      lastLocationAt: true,
    },
  });

  // Bug found live 2026-08-09 (companion to the same fix in findNearestFreeDriver): a driver
  // toggling back online after their location ping went stale (app was dead/backgrounded for a
  // while, then they flip the switch without a fresh GPS fix landing first) used to still get
  // matched here off whatever coordinates were last recorded, however old. Skip the auto-match
  // attempt entirely when the location itself is stale — the driver stays online and eligible for
  // ordinary matching the moment their next location ping lands, same as any other online driver.
  const isLocationFresh =
    updated.lastLocationAt != null &&
    updated.lastLocationAt.getTime() >= Date.now() - env.DRIVER_LOCATION_STALE_MINUTES * 60_000;

  if (
    isAvailableForAssignment &&
    isLocationFresh &&
    updated.lastKnownLatitude != null &&
    updated.lastKnownLongitude != null
  ) {
    // The dispatcher considers every waiting order (not just the nearest one) and may give this
    // driver a basket or stacked trip. Fire-and-forget: never fails the toggle itself.
    void runDispatch("driver-online");
  }

  return { id: updated.id, isAvailableForAssignment: updated.isAvailableForAssignment };
}

/**
 * Records a driver's current position for nearest-free-driver matching. Called roughly once a
 * minute by the driver app's foreground `setInterval`, only while the driver is toggled online —
 * deliberately NOT continuous background tracking (Phase 1 explicitly defers live tracking, see
 * root plan doc).
 */
export async function updateDriverLocation(driverId: string, latitude: number, longitude: number) {
  return prisma.driver.update({
    where: { id: driverId },
    data: {
      lastKnownLatitude: latitude,
      lastKnownLongitude: longitude,
      lastLocationAt: new Date(),
    },
    select: { id: true, lastKnownLatitude: true, lastKnownLongitude: true, lastLocationAt: true },
  });
}

/**
 * The server's view of this driver's online state. The app used to trust only its own cached copy
 * from login, so a driver switched offline server-side (logout elsewhere, a missed order, a long
 * silence — see sweepUnreachableOnlineDrivers) still saw "You're online" and waited for nothing.
 */
export async function getDriverAvailability(driverId: string) {
  const driver = await prisma.driver.findUniqueOrThrow({
    where: { id: driverId },
    select: { isAvailableForAssignment: true, lastLocationAt: true },
  });
  const isLocationFresh =
    driver.lastLocationAt != null &&
    driver.lastLocationAt.getTime() >= Date.now() - env.DRIVER_LOCATION_STALE_MINUTES * 60_000;

  return {
    isAvailableForAssignment: driver.isAvailableForAssignment,
    lastLocationAt: driver.lastLocationAt,
    // Online but not matchable: dispatch skips drivers without a fresh location.
    isMatchable: driver.isAvailableForAssignment && isLocationFresh,
  };
}

/**
 * Takes a driver offline on the server's initiative and tells them why. Only flips a driver who
 * is still online, so a repeat call (or a driver who already went offline) sends nothing.
 */
async function forceDriverOffline(driverId: string, body: string): Promise<boolean> {
  const { count } = await prisma.driver.updateMany({
    where: { id: driverId, isAvailableForAssignment: true },
    data: { isAvailableForAssignment: false },
  });
  if (count === 0) return false;

  void sendPushToDriver(driverId, {
    title: "You're offline now",
    body,
    data: { type: "DRIVER_SET_OFFLINE" },
    channelId: "order_alert",
  }).catch(() => undefined);
  return true;
}

/**
 * Online drivers whose phone has gone quiet are switched offline. The app only reports location
 * while it is open, so a locked/killed phone stops pinging; dispatch then skips the driver after
 * DRIVER_LOCATION_STALE_MINUTES while their app still says "online" — found on-device 2026-12-09.
 * Drivers with an order in hand are left alone: they are working, and going offline would not
 * release the order anyway.
 */
export async function sweepUnreachableOnlineDrivers(): Promise<{ wentOffline: number }> {
  const cutoff = new Date(Date.now() - env.DRIVER_AUTO_OFFLINE_MINUTES * 60_000);
  let wentOffline = 0;

  try {
    const quiet = await prisma.driver.findMany({
      where: {
        isAvailableForAssignment: true,
        // No location at all since going online: the toggle itself bumped updatedAt.
        OR: [{ lastLocationAt: { lt: cutoff } }, { lastLocationAt: null, updatedAt: { lt: cutoff } }],
        assignedOrders: { none: { status: { in: DRIVER_VISIBLE_STATUSES } } },
      },
      select: { id: true },
      take: 200,
    });

    for (const driver of quiet) {
      if (
        await forceDriverOffline(
          driver.id,
          "We haven't heard from your phone for a while, so we stopped sending you orders. Open the app and go online when you're ready.",
        )
      ) {
        wentOffline += 1;
      }
    }
  } catch (error) {
    console.warn("[driver-assignment-watchdog] Failed to sweep unreachable online drivers", error);
  }

  if (wentOffline > 0) {
    console.log(`[driver-assignment-watchdog] Switched ${wentOffline} unreachable driver(s) offline.`);
  }
  return { wentOffline };
}

/**
 * A driver who can no longer work (suspended by an admin) must not keep orders they haven't
 * collected: their app is locked out, so they can't decline, and an order whose pickup they had
 * already marked "arrived" is exempt from the no-show watchdog — it sat with them forever. Each
 * READY order goes through the normal decline path (OWN_DRIVER → back to the shop, otherwise
 * re-dispatched, trip siblings released with it). Orders already in their hands are left for the
 * shop/admin to resolve in person. Never throws.
 */
export async function releaseDriverPrePickupOrders(driverId: string): Promise<{ released: number }> {
  let released = 0;
  try {
    await prisma.driver.update({ where: { id: driverId }, data: { isAvailableForAssignment: false } });
    const orders = await prisma.salesOrder.findMany({
      where: { assignedDriverId: driverId, status: SalesOrderStatus.READY },
      select: { id: true },
      orderBy: { assignedAt: "asc" },
    });
    for (const order of orders) {
      try {
        await declineDriverOrder(driverId, order.id);
        released += 1;
      } catch {
        // Already released with a trip sibling, or its state changed meanwhile.
      }
    }
  } catch (error) {
    console.warn(`[driver-orders] Failed to release orders of driver ${driverId}`, error);
  }
  return { released };
}

export async function registerDriverDeviceTokenForDriver(
  driverId: string,
  input: { expoPushToken: string; platform?: string },
) {
  return upsertDeviceToken("DRIVER", driverId, input);
}

const DRIVER_HISTORY_PAGE_SIZE = 20;

/**
 * GET /driver/orders/history — DELIVERED orders assigned to the calling driver, newest first.
 * A separate call from GET /driver/orders (which only ever returns READY/OUT_FOR_DELIVERY, see
 * DRIVER_VISIBLE_STATUSES above) rather than widening that one, since the "active deliveries"
 * list and a "past deliveries" history feed have different UX needs (pagination here, none there).
 */
export async function listDriverOrderHistory(driverId: string, page: number) {
  const safePage = Math.max(1, page);
  const skip = (safePage - 1) * DRIVER_HISTORY_PAGE_SIZE;

  const [orders, total] = await Promise.all([
    prisma.salesOrder.findMany({
      where: { assignedDriverId: driverId, status: SalesOrderStatus.DELIVERED },
      include: { items: true, branch: true, customer: true, organization: true },
      orderBy: { deliveredAt: "desc" },
      skip,
      take: DRIVER_HISTORY_PAGE_SIZE,
    }),
    prisma.salesOrder.count({
      where: { assignedDriverId: driverId, status: SalesOrderStatus.DELIVERED },
    }),
  ]);

  return {
    orders: orders.map((order) => serializeDriverOrder(order)),
    page: safePage,
    pageSize: DRIVER_HISTORY_PAGE_SIZE,
    total,
    hasMore: skip + orders.length < total,
  };
}

export type DriverEarningsRange = "today" | "week" | "month" | "all";

/** Midnight in the server's local timezone — good enough for a "today so far" cutoff without
 *  pulling in a timezone library for a single driver-facing dashboard. */
function startOfLocalDay(reference: Date): Date {
  const start = new Date(reference);
  start.setHours(0, 0, 0, 0);
  return start;
}

function rangeStartDate(range: DriverEarningsRange, now: Date): Date | null {
  const startOfToday = startOfLocalDay(now);
  switch (range) {
    case "today":
      return startOfToday;
    case "week": {
      // ISO-ish "last 7 days including today" rather than calendar-week-so-far — simpler and
      // matches what a driver actually wants to see ("how did the last week go").
      const start = new Date(startOfToday);
      start.setDate(start.getDate() - 6);
      return start;
    }
    case "month": {
      const start = new Date(startOfToday);
      start.setDate(start.getDate() - 29);
      return start;
    }
    case "all":
    default:
      return null;
  }
}

/**
 * Resolves a delivered order's actual driver payout: the real per-order `driverDeliveryFee`
 * persisted at mark-ready time (see computeDriverFare/markSalesOrderReady in
 * sales-orders.service.ts) when present, falling back to the flat `DRIVER_DELIVERY_FEE` env rate
 * for orders that predate that column or whose branch/deliveryAddress coordinates were missing so
 * no distance-based fare could be computed. Preserves historical earnings for those rows instead
 * of silently costing them at 0.
 */
function resolveDeliveryEarning(driverDeliveryFee: Prisma.Decimal | number | null): number {
  return driverDeliveryFee != null ? Number(driverDeliveryFee) : env.DRIVER_DELIVERY_FEE;
}

/**
 * GET /driver/earnings/summary?range=today|week|month|all — computed entirely from data already
 * on hand (DELIVERED SalesOrder rows assigned to this driver), now using each order's real
 * persisted `driverDeliveryFee` (see resolveDeliveryEarning above) rather than a single flat rate
 * for every delivery. `perDay` is a small array (at most 30 entries for `month`) suitable for a
 * sparkline/bar chart on the driver app's earnings screen.
 */
export async function getDriverEarningsSummary(driverId: string, range: DriverEarningsRange) {
  const now = new Date();
  const startDate = rangeStartDate(range, now);

  const deliveredOrders = await prisma.salesOrder.findMany({
    where: {
      assignedDriverId: driverId,
      status: SalesOrderStatus.DELIVERED,
      ...(startDate ? { deliveredAt: { gte: startDate } } : {}),
    },
    select: {
      id: true,
      orderNumber: true,
      deliveredAt: true,
      driverDeliveryFee: true,
      branch: { select: { name: true } },
    },
    orderBy: { deliveredAt: "desc" },
  });

  const perDayMap = new Map<string, { date: string; deliveries: number; earnings: number }>();
  let totalEarnings = 0;
  for (const order of deliveredOrders) {
    if (!order.deliveredAt) continue;
    const earning = resolveDeliveryEarning(order.driverDeliveryFee);
    totalEarnings += earning;
    const dateKey = order.deliveredAt.toISOString().slice(0, 10);
    const existing = perDayMap.get(dateKey) ?? { date: dateKey, deliveries: 0, earnings: 0 };
    existing.deliveries += 1;
    existing.earnings += earning;
    perDayMap.set(dateKey, existing);
  }

  const perDay = Array.from(perDayMap.values()).sort((a, b) => a.date.localeCompare(b.date));

  // Lifetime totals are summed from each order's real fee (same as the range totals above) rather
  // than kept as a lighter `count * flat-rate` query — the entire point of this feature is that
  // earnings reflect real per-order fares, and a lifetime figure that silently reverted to the old
  // flat-rate approximation would be a confusing inconsistency on the same screen as the accurate
  // range totals right above it. A driver's lifetime delivered-order count is small enough (one
  // person's real-world delivery history) that this findMany is not a performance concern; if that
  // ever changes, a raw-SQL `SUM(COALESCE(driverDeliveryFee, :fallback))` aggregate would be the
  // next step rather than reverting to the inaccurate count*constant shortcut.
  const lifetimeOrders = await prisma.salesOrder.findMany({
    where: { assignedDriverId: driverId, status: SalesOrderStatus.DELIVERED },
    select: { driverDeliveryFee: true },
  });
  const lifetimeTotalEarnings = lifetimeOrders.reduce(
    (sum, order) => sum + resolveDeliveryEarning(order.driverDeliveryFee),
    0,
  );

  return {
    range,
    averageFeePerDelivery: deliveredOrders.length > 0 ? totalEarnings / deliveredOrders.length : 0,
    totalDeliveries: deliveredOrders.length,
    totalEarnings,
    perDay,
    recentDeliveries: deliveredOrders.slice(0, 10).map((order) => ({
      id: order.id,
      orderNumber: order.orderNumber,
      branchName: order.branch.name,
      deliveredAt: order.deliveredAt,
      earning: resolveDeliveryEarning(order.driverDeliveryFee),
    })),
    lifetime: {
      totalDeliveries: lifetimeOrders.length,
      totalEarnings: lifetimeTotalEarnings,
    },
  };
}

const WEEKDAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/**
 * GET /driver/performance/summary?range=today|week|month|all — added for the driver app's Round 2
 * "weekly/monthly performance" screen. Deliberately does NOT report a rating: confirmed by reading
 * this file's schema (Driver/SalesOrder) that no rating field exists anywhere yet, so this sticks
 * to metrics derivable from timestamps already on SalesOrder (assignedAt/pickedUpAt/deliveredAt) —
 * average pickup-to-drop-off duration, a weekday breakdown, and a "days with at least one delivery"
 * streak — rather than inventing a fake rating number.
 *
 * `avgDeliveryMinutes`/`fastestDeliveryMinutes` are computed only from orders that have both
 * pickedUpAt and deliveredAt set (true for every order delivered through the normal pickup->deliver
 * flow; excludes any pre-migration or manually-edited row missing one of those). Streaks are
 * intentionally computed over the driver's ENTIRE delivery history, not clipped to `range` — a
 * "your current streak" stat that resets to 0 just because you picked "This week" would be
 * confusing, not useful.
 */
export async function getDriverPerformanceSummary(driverId: string, range: DriverEarningsRange) {
  const now = new Date();
  const startDate = rangeStartDate(range, now);

  const [rangeOrders, allDeliveredDates] = await Promise.all([
    prisma.salesOrder.findMany({
      where: {
        assignedDriverId: driverId,
        status: SalesOrderStatus.DELIVERED,
        ...(startDate ? { deliveredAt: { gte: startDate } } : {}),
      },
      select: { pickedUpAt: true, deliveredAt: true },
    }),
    prisma.salesOrder.findMany({
      where: { assignedDriverId: driverId, status: SalesOrderStatus.DELIVERED, deliveredAt: { not: null } },
      select: { deliveredAt: true },
      orderBy: { deliveredAt: "desc" },
    }),
  ]);

  const durationsMinutes: number[] = [];
  const perWeekdayCounts = new Array(7).fill(0) as number[];

  for (const order of rangeOrders) {
    if (order.deliveredAt) {
      const weekdayIndex = order.deliveredAt.getDay();
      perWeekdayCounts[weekdayIndex] = (perWeekdayCounts[weekdayIndex] ?? 0) + 1;
    }
    if (order.pickedUpAt && order.deliveredAt) {
      const minutes = (order.deliveredAt.getTime() - order.pickedUpAt.getTime()) / 60_000;
      if (minutes >= 0) {
        durationsMinutes.push(minutes);
      }
    }
  }

  const avgDeliveryMinutes =
    durationsMinutes.length > 0
      ? Math.round(durationsMinutes.reduce((sum, value) => sum + value, 0) / durationsMinutes.length)
      : null;
  const fastestDeliveryMinutes = durationsMinutes.length > 0 ? Math.round(Math.min(...durationsMinutes)) : null;

  const perWeekday = WEEKDAY_LABELS.map((label, index) => ({
    weekday: index,
    label,
    deliveries: perWeekdayCounts[index] ?? 0,
  }));

  // Distinct local-day keys (YYYY-MM-DD) with >=1 delivery, across all-time history, newest first —
  // used to walk backward day-by-day for both streak stats below.
  const deliveryDayKeys = new Set(
    allDeliveredDates
      .map((order) => order.deliveredAt)
      .filter((date): date is Date => date !== null)
      .map((date) => date.toISOString().slice(0, 10)),
  );
  const sortedDayKeys = Array.from(deliveryDayKeys).sort((a, b) => b.localeCompare(a));

  function dayKey(date: Date): string {
    return date.toISOString().slice(0, 10);
  }

  let currentStreakDays = 0;
  {
    const cursor = new Date(now);
    cursor.setHours(0, 0, 0, 0);
    // A streak "counts" today even with zero deliveries yet today (a driver checking mid-shift
    // shouldn't see their streak drop to 0 before the day is over) — only walks back from
    // yesterday if today itself has no delivery on file.
    if (!deliveryDayKeys.has(dayKey(cursor))) {
      cursor.setDate(cursor.getDate() - 1);
    }
    while (deliveryDayKeys.has(dayKey(cursor))) {
      currentStreakDays += 1;
      cursor.setDate(cursor.getDate() - 1);
    }
  }

  let bestStreakDays = 0;
  {
    let running = 0;
    let previousKey: string | null = null;
    for (let i = sortedDayKeys.length - 1; i >= 0; i -= 1) {
      const key = sortedDayKeys[i]!;
      if (previousKey === null) {
        running = 1;
      } else {
        const previousDate = new Date(`${previousKey}T00:00:00`);
        previousDate.setDate(previousDate.getDate() + 1);
        running = dayKey(previousDate) === key ? running + 1 : 1;
      }
      bestStreakDays = Math.max(bestStreakDays, running);
      previousKey = key;
    }
  }

  return {
    range,
    totalDeliveries: rangeOrders.length,
    avgDeliveryMinutes,
    fastestDeliveryMinutes,
    perWeekday,
    currentStreakDays,
    bestStreakDays,
  };
}

/**
 * Periodic watchdog for a non-responsive driver — previously a confirmed, unaddressed gap: once
 * `assignDriverToSalesOrder` sets a READY order's `assignedDriverId`, the ONLY thing that can move
 * it off that driver pre-pickup is the driver's own explicit decline (`declineDriverOrder` above).
 * If a driver never engages at all after being assigned — app killed, push never arrived/was
 * silently swallowed, phone off, no signal — nothing, client or server, ever reassigned the order;
 * it could sit assigned to that one non-responsive driver forever with no fallback.
 *
 * This sweep finds every READY order whose `assignedAt` is older than
 * `env.DRIVER_ASSIGNMENT_STALE_MINUTES` and treats it exactly like a driver-initiated decline:
 * unassigns the stale driver (recording them in `declinedByDriverIds` so they aren't immediately
 * re-matched to the same order they just timed out on), then best-effort tries the same
 * nearest-free-driver re-match `declineDriverOrder` uses. If a replacement is found, the order is
 * reassigned and NearCart is notified of the new driver via `assignDriverToSalesOrder`'s own
 * DRIVER_ASSIGNED webhook (unchanged). If not, the order is left unassigned-but-READY, NearCart is
 * told via a DRIVER_UNASSIGNED event (so a stale driver's name/phone don't linger on the customer's
 * order), and org staff get the same "needs manual attention" alert `markSalesOrderReady`'s
 * auto-assign-failure path and `declineDriverOrder`'s own no-replacement fallback already use
 * (`notifyStaffOfAutoAssignFailure`) — so a stuck order is escalated to a human either way, not
 * left silent.
 *
 * Reuses the existing `ORDER_DRIVER_DECLINE` audit action (with `meta.reason: "WATCHDOG_TIMEOUT"`
 * to distinguish it from a real driver decline) rather than adding a new `AuditAction` enum member
 * — Prisma migrate/db push are known broken against this project's libsql:// connection, and this
 * project's SQLite/Turso schema has no dedicated migration path available for a quick enum add, so
 * reusing the closest existing, semantically-accurate value avoids a schema change entirely for
 * what is functionally the same action (unassign-and-attempt-rematch), just triggered by a timeout
 * instead of an explicit driver tap.
 *
 * Exported as a plain function (mirroring NearCart-Inventory's own order-confirmation-sweep
 * pattern) so it can be invoked directly outside the schedule (manual runs, tests) as well as from
 * the registered cron in jobs/driver-assignment-watchdog.ts.
 */
// Per-tick caps for the two watchdog sweeps below. Both are indexed lookups (SalesOrder
// [status, assignedAt]) so finding the rows stays cheap at any table size, but each row then costs
// a transaction and an outbound push. Unbounded, a backlog — the process was down, a deploy paused
// the cron — would make one tick run for minutes and the next tick start on top of it. The caps
// turn that into steady drainage per two-minute tick, well above any real assignment rate.
const STALE_ASSIGNMENT_SWEEP_BATCH_SIZE = 100;
const NEAR_TIMEOUT_REMINDER_BATCH_SIZE = 200;

export async function sweepStaleDriverAssignments(): Promise<{
  reassigned: number;
  unassigned: number;
  failed: number;
}> {
  let reassigned = 0;
  let unassigned = 0;
  let failed = 0;

  const staleThreshold = new Date(Date.now() - env.DRIVER_ASSIGNMENT_STALE_MINUTES * 60_000);

  let staleOrders: Array<{
    id: string;
    organizationId: string;
    branchId: string;
    orderNumber: string;
    assignedDriverId: string | null;
    assignedAt: Date | null;
    declinedByDriverIds: Prisma.JsonValue;
    externalOrderId: string | null;
    deliveryTripId: string | null;
  }>;
  let acceptedAt = new Map<string, Date>();

  try {
    // A DB error here must never crash the process — this job runs unattended on a schedule,
    // forever (same reasoning as NearCart-Inventory's order-confirmation-sweep).
    staleOrders = await prisma.salesOrder.findMany({
      where: {
        status: SalesOrderStatus.READY,
        assignedDriverId: { not: null },
        assignedAt: { lt: staleThreshold },
        // A driver who has swiped "arrived at the shop" is demonstrably on the job — typically
        // waiting at the counter while the shop packs. Timing them out here (seen on-device
        // 2026-09-20: the delivery vanished from the driver's screen mid-pickup) punishes the
        // driver for the shop's delay. Only a no-show (never arrived) assignment is stale.
        arrivedForPickupAt: null,
      },
      select: {
        id: true,
        organizationId: true,
        branchId: true,
        orderNumber: true,
        assignedDriverId: true,
        assignedAt: true,
        declinedByDriverIds: true,
        externalOrderId: true,
        deliveryTripId: true,
      },
      // Longest-stale first: those are the customers who have been waiting on a no-show driver
      // the longest, so they are the ones to rematch first if a backlog ever forms.
      orderBy: { assignedAt: "asc" },
      take: STALE_ASSIGNMENT_SWEEP_BATCH_SIZE,
    });
    acceptedAt = await findAcceptedAssignments(staleOrders);
  } catch (error) {
    console.warn(
      "[driver-assignment-watchdog] Failed to query stale assignments — skipping this tick",
      error,
    );
    return { reassigned: 0, unassigned: 0, failed: 0 };
  }

  for (const order of staleOrders) {
    const staleDriverId = order.assignedDriverId;

    if (!staleDriverId) {
      // Can't happen given the WHERE clause above — defensive only.
      continue;
    }

    // Accepted ("on my way"): the driver is riding to the shop — allow for that ride.
    const acceptedCutoff = Date.now() - env.DRIVER_ACCEPTED_STALE_MINUTES * 60_000;
    if (acceptedAt.has(order.id) && order.assignedAt && order.assignedAt.getTime() >= acceptedCutoff) {
      continue;
    }

    try {
      // Delivery batching: on a multi-stop trip the driver may be at (or past) another stop while
      // this one waits its turn — that driver is working, not a no-show. Only a trip nothing has
      // happened on yet can time out.
      if (order.deliveryTripId) {
        const tripActivity = await prisma.salesOrder.count({
          where: {
            deliveryTripId: order.deliveryTripId,
            OR: [
              { arrivedForPickupAt: { not: null } },
              { status: { in: [SalesOrderStatus.OUT_FOR_DELIVERY, SalesOrderStatus.DELIVERED] } },
            ],
          },
        });
        if (tripActivity > 0) continue;
      }

      const declinedByDriverIds = Array.from(
        new Set([...parseDeclinedDriverIds(order.declinedByDriverIds), staleDriverId]),
      );

      const updated = await prisma.$transaction(async (tx) => {
        // Same atomic guard shape as declineDriverOrder above: only unassign if this exact
        // driver is still the one assigned and the order is still READY — a genuine pickup or a
        // real decline racing this same tick must win over the watchdog, not get clobbered by it.
        const { count } = await tx.salesOrder.updateMany({
          where: { id: order.id, assignedDriverId: staleDriverId, status: SalesOrderStatus.READY },
          data: {
            assignedDriverId: null,
            assignedById: null,
            assignedAt: null,
            // See declineDriverOrder — a timed-out driver's arrival must not outlive them.
            arrivedForPickupAt: null,
            deliveryTripId: null,
            declinedByDriverIds,
          },
        });

        if (count === 0) {
          return null;
        }

        const result = await tx.salesOrder.findUniqueOrThrow({
          where: { id: order.id },
          include: { items: true, branch: true, customer: true, organization: true },
        });

        await createAuditLog(tx, {
          organizationId: order.organizationId,
          action: AuditAction.ORDER_DRIVER_DECLINE,
          entityType: "SalesOrder",
          entityId: order.id,
          before: { status: SalesOrderStatus.READY, assignedDriverId: staleDriverId },
          after: { status: result.status, assignedDriverId: null },
          meta: { driverId: staleDriverId, declinedByDriverIds, reason: "WATCHDOG_TIMEOUT" },
        });

        return result;
      });

      if (!updated) {
        // Raced with a genuine pickup/decline/cancel between the query above and this
        // transaction — nothing to do, the order is no longer in the stale state this tick
        // detected.
        continue;
      }

      // A no-show driver left online is simply the first pick for the next order too, which then
      // waits out another full timeout. Take them offline before re-dispatching.
      const tookOffline = await forceDriverOffline(
        staleDriverId,
        `Order #${updated.orderNumber} went to another driver because it wasn't picked up in time. Go online again when you're ready.`,
      );
      if (!tookOffline) {
        // Already offline (they switched off after accepting, e.g. "no new orders, I'll finish
        // this one"): the order still vanished from their app, so say why instead of silently.
        // No `salesOrderId` in data on purpose — the apps treat that key as "new assignment".
        void sendPushToDriver(staleDriverId, {
          title: "Order given to another driver",
          body: `Order #${updated.orderNumber} went to another driver because it wasn't picked up in time.`,
          data: { type: "ORDER_UNASSIGNED", orderId: updated.id },
          channelId: "order_alert",
        }).catch(() => undefined);
      }

      // Own-driver orders go back to the shop to pick again, never to the pool.
      if (updated.driverDispatchMode === DriverDispatchMode.OWN_DRIVER) {
        unassigned += 1;
        if (updated.externalOrderId) {
          void notifyOrderEvent({
            externalOrderId: updated.externalOrderId,
            status: updated.status,
            eventType: "DRIVER_UNASSIGNED",
          });
        }
        const staleDriver = await prisma.driver.findUnique({ where: { id: staleDriverId }, select: { fullName: true } });
        void notifyStaffOwnDriverNeeded(updated.organizationId, updated, "TIMED_OUT", staleDriver?.fullName);
        continue;
      }

      try {
        // The no-show driver's other stops on the same trip go back to the pool with this one.
        await releaseTripSiblings(order.deliveryTripId, staleDriverId, "WATCHDOG_TIMEOUT");
        await runDispatch("watchdog-timeout");
        const current = await prisma.salesOrder.findUnique({
          where: { id: updated.id },
          select: { assignedDriverId: true },
        });
        if (current?.assignedDriverId) {
          reassigned += 1;
          continue;
        }
      } catch (error) {
        console.warn(
          `[driver-assignment-watchdog] Re-assignment after timeout failed for order ${updated.id}`,
          error,
        );
      }

      unassigned += 1;

      // Without this, NearCart never learns the assignment was reversed and keeps showing the
      // timed-out driver's stale name/phone on the order — same reasoning as the matching branch
      // in declineDriverOrder above.
      if (updated.externalOrderId) {
        void notifyOrderEvent({
          externalOrderId: updated.externalOrderId,
          status: updated.status,
          eventType: "DRIVER_UNASSIGNED",
        });
      }

      // No replacement driver found — escalate to org staff, same as markSalesOrderReady's
      // auto-assign-failure path and declineDriverOrder's own no-replacement fallback, so a stuck
      // order is never silent.
      void notifyStaffOfAutoAssignFailure(updated.organizationId, updated);
    } catch (error) {
      failed += 1;
      console.warn(
        `[driver-assignment-watchdog] Failed to process stale assignment for order ${order.orderNumber}`,
        error,
      );
    }
  }

  if (reassigned || unassigned || failed) {
    console.log(
      `[driver-assignment-watchdog] reassigned: ${reassigned}, unassigned (no replacement): ${unassigned}, failed: ${failed}.`,
    );
  }

  return { reassigned, unassigned, failed };
}

/**
 * NEW FEATURE: best-effort reminder push for a driver whose assignment is approaching — but
 * hasn't yet hit — the watchdog's staleness threshold above. A driver who genuinely just forgot
 * about a pickup benefits from a nudge before losing the order to reassignment, rather than only
 * finding out after the fact. Fires once per order, at roughly the halfway point of
 * `DRIVER_ASSIGNMENT_STALE_MINUTES`, using a time-window check (`assignedAt` falling inside a
 * slice sized to this job's own tick interval) instead of a persisted "already reminded" flag —
 * deliberately avoiding a schema change for a nice-to-have notification. A missed tick just means
 * a driver doesn't get a reminder for that one order (silent degradation, not a resend/spam
 * risk); the window is sized a little wider than the tick interval so an occasional delayed tick
 * doesn't cause a false negative, at the cost of a rare, harmless double-send.
 *
 * Registered on the same schedule as `sweepStaleDriverAssignments` (see
 * jobs/driver-assignment-watchdog.ts) — the coupling between `windowMinutes` below and that job's
 * actual tick interval is real and intentional; if that schedule ever changes, this window should
 * move with it.
 */
export async function sendNearTimeoutReminders(): Promise<{ reminded: number }> {
  const halfwayMinutes = env.DRIVER_ASSIGNMENT_STALE_MINUTES / 2;
  const windowMinutes = 3; // comfortably straddles the every-2-minutes tick interval
  const windowStart = new Date(Date.now() - (halfwayMinutes + windowMinutes) * 60_000);
  const windowEnd = new Date(Date.now() - halfwayMinutes * 60_000);

  let candidates: Array<{ id: string; orderNumber: string; assignedDriverId: string | null; assignedAt: Date | null }>;

  try {
    candidates = await prisma.salesOrder.findMany({
      where: {
        status: SalesOrderStatus.READY,
        assignedDriverId: { not: null },
        assignedAt: { gte: windowStart, lt: windowEnd },
        // Same exemption as the unassign sweep above: no "you're about to lose this order" nag
        // for a driver already standing at the shop.
        arrivedForPickupAt: null,
      },
      select: { id: true, orderNumber: true, assignedDriverId: true, assignedAt: true },
      orderBy: { assignedAt: "asc" },
      take: NEAR_TIMEOUT_REMINDER_BATCH_SIZE,
    });
    // A driver who already accepted is on the way; "confirm you're on your way" would be noise.
    const accepted = await findAcceptedAssignments(candidates);
    candidates = candidates.filter((order) => !accepted.has(order.id));
  } catch (error) {
    console.warn(
      "[driver-assignment-watchdog] Failed to query near-timeout reminders — skipping this tick",
      error,
    );
    return { reminded: 0 };
  }

  let reminded = 0;

  for (const order of candidates) {
    if (!order.assignedDriverId) {
      continue;
    }

    try {
      await sendPushToDriver(order.assignedDriverId, {
        title: "Don't forget this pickup",
        body: `Order #${order.orderNumber} is still waiting for pickup — open it and accept if you're on your way, or decline so someone else can take it.`,
        data: { salesOrderId: order.id },
        channelId: "order_alert",
      });
      reminded += 1;
    } catch (error) {
      console.warn(
        `[driver-assignment-watchdog] Failed to send near-timeout reminder for order ${order.orderNumber}`,
        error,
      );
    }
  }

  if (reminded > 0) {
    console.log(`[driver-assignment-watchdog] Sent ${reminded} near-timeout reminder(s).`);
  }

  return { reminded };
}
