import { AuditAction, NotificationLogType, Prisma, SalesOrderStatus } from "@prisma/client";

import { env } from "../../config/env";
import { prisma } from "../../config/prisma";
import { notifyOrderEvent } from "../../services/order-event-webhook.service";
import { sendPushToAdmins, sendPushToDriver, sendPushToOrgStaff } from "../../services/push-notification.service";
import { ApiError } from "../../utils/ApiError";
import { renderNoticeEmail, sendMail } from "../../utils/mailer";
import { computeAmountToCollect } from "../../utils/orderPayment";
import { DELAY_REASONS, type DelayReason, parseDelay, parsePickupProblem, type PickupProblem } from "../../utils/roadReports";
import { createAuditLog } from "../audit/audit.service";
import { refreshTrip, runDispatch } from "../dispatch/dispatch.service";
import { openGoodsRefunds, tellAboutRefunds } from "../goods-payments/goods-payments.ledger";
import { recordNotificationLog } from "../notifications/notifications.service";
import { driverOrderInclude, findAcceptedAssignments, findAssignedOrder, serializeDriverOrder } from "./driver-orders.service";
import { shopTitle, shopTitleSelect } from "../../utils/shopTitle";

/** Everything here is saved before anybody is told: a message that fails must not undo it. */
const warn = (about: string) => (error: unknown) => console.warn(`[driver-road] ${about}`, error);

const driverName = async (driverId: string) =>
  (await prisma.driver.findUnique({ where: { id: driverId }, select: { fullName: true } }))?.fullName ?? "The delivery partner";

/** Same tap twice, or the app's retry of a call whose answer got lost. */
const REPEAT_WINDOW_MS = 60_000;

function tellShop(order: { id: string; organizationId: string; branchId: string }, title: string, body: string, reason: string) {
  const data = { salesOrderId: order.id, reason };
  void sendPushToOrgStaff(order.organizationId, { title, body, data, channelId: "order_alert" }, { branchId: order.branchId }).catch(
    warn(`Could not push "${title}" for order ${order.id}`),
  );
  void recordNotificationLog(prisma, {
    organizationId: order.organizationId, type: NotificationLogType.DELIVERY_PROBLEM, title, body, data,
  }).catch(warn(`Could not record "${title}" for order ${order.id}`));
}

/**
 * POST /driver/orders/:id/at-door — "I'm at the door". Rings the customer's phone, and starts the
 * wait after which "customer not reachable" is accepted. A basket from several shops is one visit:
 * all its orders are marked, and the customer is told once, with the sum to pay.
 */
export async function reportAtDoor(driverId: string, orderId: string) {
  const order = await findAssignedOrder(driverId, orderId);
  if (order.status !== SalesOrderStatus.OUT_FOR_DELIVERY) {
    throw ApiError.badRequest("Only for an order you are bringing to the customer");
  }

  const together = order.checkoutGroupId
    ? await prisma.salesOrder.findMany({
        where: { checkoutGroupId: order.checkoutGroupId, assignedDriverId: driverId, status: SalesOrderStatus.OUT_FOR_DELIVERY },
      })
    : [order];
  const { count } = await prisma.salesOrder.updateMany({
    where: { id: { in: together.map(({ id }) => id) }, assignedDriverId: driverId, status: SalesOrderStatus.OUT_FOR_DELIVERY, arrivedForDropAt: null },
    data: { arrivedForDropAt: new Date() },
  });

  if (count > 0) {
    await createAuditLog(prisma, {
      organizationId: order.organizationId, action: AuditAction.UPDATE, entityType: "SalesOrder", entityId: order.id,
      meta: { driverId, event: "AT_DOOR" },
    });
    const bridged = order.externalOrderId ? order : together.find(({ externalOrderId }) => externalOrderId);
    if (bridged?.externalOrderId) {
      void notifyOrderEvent({
        externalOrderId: bridged.externalOrderId,
        status: bridged.status,
        eventType: "DRIVER_AT_DOOR",
        road: {
          driverName: await driverName(driverId),
          amountToCollect: together.reduce((sum, each) => sum + computeAmountToCollect(each), 0),
        },
      });
    }
  }

  return serializeDriverOrder(await findAssignedOrder(driverId, orderId));
}

/**
 * POST /driver/delay — "I'm running late", once for everything the driver has. Customers see the new
 * time; shops still waiting for the driver hear it too. A driver who says so is not a no-show.
 */
export async function reportDelay(driverId: string, input: { minutes: number; reason: DelayReason }) {
  const assigned = await prisma.salesOrder.findMany({
    where: { assignedDriverId: driverId, status: { in: [SalesOrderStatus.READY, SalesOrderStatus.OUT_FOR_DELIVERY] } },
    include: { branch: { select: shopTitleSelect } },
  });
  const accepted = await findAcceptedAssignments(assigned);
  const orders = assigned.filter(
    (order) => order.status === SalesOrderStatus.OUT_FOR_DELIVERY || order.arrivedForPickupAt || accepted.has(order.id),
  );
  if (orders.length === 0) throw ApiError.badRequest("You have no orders on the way right now");

  const now = new Date();
  const until = new Date(now.getTime() + input.minutes * 60_000);
  const last = parseDelay(orders[0]!.deliveryDelay);
  if (last && last.minutes === input.minutes && last.reason === input.reason && now.getTime() - last.at.getTime() < REPEAT_WINDOW_MS) {
    return { ...last, orders: orders.length };
  }

  const deliveryDelay = { reason: input.reason, minutes: input.minutes, at: now.toISOString(), until: until.toISOString() };
  await prisma.salesOrder.updateMany({
    where: { id: { in: orders.map(({ id }) => id) }, assignedDriverId: driverId },
    // The late warning starts over from the new time.
    data: { deliveryDelay, lateAlertLevel: 0 },
  });

  const name = await driverName(driverId);
  const why = DELAY_REASONS[input.reason];
  const told = new Set<string>();
  for (const order of orders) {
    await createAuditLog(prisma, {
      organizationId: order.organizationId, action: AuditAction.UPDATE, entityType: "SalesOrder", entityId: order.id,
      meta: { driverId, event: "RUNNING_LATE", minutes: input.minutes, reason: input.reason },
    });
    const customer = order.checkoutGroupId ?? order.id;
    if (order.externalOrderId && !told.has(customer)) {
      told.add(customer);
      void notifyOrderEvent({
        externalOrderId: order.externalOrderId,
        status: order.status,
        eventType: "DRIVER_DELAYED",
        road: { driverName: name, minutes: input.minutes, reason: input.reason },
      });
    }
    if (order.status === SalesOrderStatus.READY && !order.arrivedForPickupAt) {
      tellShop(order, `${name} is running late`, `About ${input.minutes} minutes later for order #${order.orderNumber}: ${why}.`, "DRIVER_DELAYED");
    }
  }

  return { reason: input.reason, minutes: input.minutes, at: now, until, orders: orders.length };
}

/**
 * POST /driver/orders/:id/pickup-problem — the driver is at the shop and can't get the order.
 * NOT_READY rings the shop. CLOSED takes the order off the driver (nothing against them), stops
 * sending drivers there until the shop asks again, and lets the customer cancel right away.
 */
export async function reportPickupProblem(driverId: string, orderId: string, reason: PickupProblem["reason"]) {
  const order = await findAssignedOrder(driverId, orderId);
  if (order.status !== SalesOrderStatus.READY || !order.arrivedForPickupAt) {
    throw ApiError.badRequest("Slide \"I've reached the shop\" first");
  }

  const name = await driverName(driverId);
  const at = new Date();
  if (reason === "NOT_READY") {
    const last = parsePickupProblem(order.pickupProblem);
    if (!last || at.getTime() - last.at.getTime() >= REPEAT_WINDOW_MS) {
      await prisma.salesOrder.updateMany({
        where: { id: order.id, assignedDriverId: driverId, status: SalesOrderStatus.READY },
        data: { pickupProblem: { reason, at: at.toISOString() } },
      });
      const minutes = Math.max(1, Math.round((at.getTime() - order.arrivedForPickupAt.getTime()) / 60_000));
      tellShop(order, `${name} is waiting for order #${order.orderNumber}`, `At your counter for ${minutes} min. Please hand the order over now.`, "DRIVER_WAITING");
    }
    return serializeDriverOrder(await findAssignedOrder(driverId, orderId));
  }

  let refunds: string[] = [];
  const updated = await prisma.$transaction(async (tx) => {
    const { count } = await tx.salesOrder.updateMany({
      where: { id: order.id, assignedDriverId: driverId, status: SalesOrderStatus.READY },
      data: {
        assignedDriverId: null, assignedById: null, assignedAt: null, arrivedForPickupAt: null, deliveryTripId: null,
        deliveryDelay: Prisma.DbNull,
        pickupProblem: { reason, at: at.toISOString() },
      },
    });
    if (count === 0) throw ApiError.conflict("This order isn't yours any more");
    refunds = await openGoodsRefunds(tx, driverId, [order], "DRIVER_CHANGED");
    await createAuditLog(tx, {
      organizationId: order.organizationId, action: AuditAction.ORDER_DRIVER_DECLINE, entityType: "SalesOrder", entityId: order.id,
      before: { assignedDriverId: driverId }, after: { assignedDriverId: null },
      meta: { driverId, reason: "SHOP_CLOSED" },
    });
    return tx.salesOrder.findUniqueOrThrow({ where: { id: order.id }, include: driverOrderInclude });
  });
  void tellAboutRefunds(refunds);

  tellShop(
    order,
    `${name} found your shop closed`,
    `Order #${order.orderNumber} is packed but nobody was there to hand it over. Open the order and ask for a driver again, or the customer may cancel.`,
    "SHOP_CLOSED",
  );
  void sendPushToAdmins({
    title: `Shop closed at pickup: ${shopTitle({ name: order.branch.name, organization: order.organization })}`,
    body: `${name} could not collect order #${order.orderNumber}. Call the shop${order.branch.phone ? `: ${order.branch.phone}` : ""}.`,
    data: { type: "SHOP_CLOSED", salesOrderId: order.id },
  }).catch(warn(`Could not tell admins about the closed shop of order ${order.id}`));
  if (order.externalOrderId) {
    void notifyOrderEvent({ externalOrderId: order.externalOrderId, status: updated.status, eventType: "PICKUP_FAILED" });
  }
  void refreshTrip(order.deliveryTripId).then(() => runDispatch("shop-closed")).catch(warn("Dispatch after a closed shop failed"));

  return serializeDriverOrder(updated);
}

const SOS_KINDS = { ACCIDENT: "Accident", UNSAFE: "Doesn't feel safe", OTHER: "Needs help" } as const;
export type SosKind = keyof typeof SOS_KINDS;
/** Pressing again within this time updates the place of the same alert. */
const SOS_REPEAT_MS = 15 * 60_000;

/** POST /driver/sos — tells every NearCart admin (push and email) and the shops of the driver's orders. */
export async function raiseSos(driverId: string, input: { kind: SosKind; latitude?: number; longitude?: number }) {
  const driver = await prisma.driver.findUniqueOrThrow({ where: { id: driverId } });
  const orders = await prisma.salesOrder.findMany({
    where: { assignedDriverId: driverId, status: { in: [SalesOrderStatus.READY, SalesOrderStatus.OUT_FOR_DELIVERY] } },
    select: { id: true, organizationId: true, branchId: true, orderNumber: true },
  });
  const place = input.latitude != null && input.longitude != null
    ? { latitude: input.latitude, longitude: input.longitude }
    : { latitude: driver.lastKnownLatitude, longitude: driver.lastKnownLongitude };

  const open = await prisma.driverSosAlert.findFirst({
    where: { driverId, resolvedAt: null, createdAt: { gte: new Date(Date.now() - SOS_REPEAT_MS) } },
    orderBy: { createdAt: "desc" },
  });
  if (open) {
    const alert = await prisma.driverSosAlert.update({ where: { id: open.id }, data: { kind: input.kind, ...place } });
    return { id: alert.id, createdAt: alert.createdAt };
  }

  const alert = await prisma.driverSosAlert.create({
    data: { driverId, kind: input.kind, ...place, orderNumbers: orders.map(({ orderNumber }) => orderNumber).join(", ") || null },
  });

  const title = `SOS from driver ${driver.fullName}: ${SOS_KINDS[input.kind]}`;
  const map = place.latitude != null ? `https://www.google.com/maps/search/?api=1&query=${place.latitude},${place.longitude}` : null;
  void sendPushToAdmins({ title, body: `Call ${driver.phone} now.`, data: { type: "DRIVER_SOS", alertId: alert.id } }).catch(
    warn(`Could not push SOS ${alert.id}`),
  );
  void (async () => {
    const admins = await prisma.user.findMany({ where: { platformRole: "SUPER_ADMIN", isActive: true }, select: { email: true } });
    const lines = [
      `Call ${driver.fullName} now: ${driver.phone}`,
      `Vehicle: ${driver.vehicleType}, ${driver.vehicleNumber}`,
      map ? `Where: ${map}` : "The phone did not send a place.",
      orders.length > 0 ? `Orders with the driver: ${orders.map(({ orderNumber }) => orderNumber).join(", ")}` : "No orders with the driver.",
    ];
    for (const { email } of admins) await sendMail({ to: email, subject: title, ...renderNoticeEmail({ heading: title, lines }) });
  })().catch(warn(`Could not email SOS ${alert.id}`));
  const seen = new Set<string>();
  for (const order of orders) {
    if (seen.has(order.branchId)) continue;
    seen.add(order.branchId);
    tellShop(order, `${driver.fullName} needs help on the road`, `Order #${order.orderNumber} may come late or come back. Call ${driver.phone}.`, "DRIVER_SOS");
  }

  return { id: alert.id, createdAt: alert.createdAt };
}

export async function getDriverUpi(driverId: string) {
  const driver = await prisma.driver.findUniqueOrThrow({ where: { id: driverId }, select: { upiId: true, fullName: true } });
  return { upiId: driver.upiId, payeeName: driver.fullName };
}

export async function updateDriverUpi(driverId: string, upiId: string | null) {
  await prisma.driver.update({ where: { id: driverId }, data: { upiId } });
  return getDriverUpi(driverId);
}

const LATE_SWEEP_BATCH = 200;
const SECOND_WARNING_MS = 30 * 60_000;

/**
 * Orders that have been on the road too long, counted from pickup or from the time a "running late"
 * driver promised. First the driver and the shop hear about it, half an hour later the admins too:
 * before, an order a driver forgot (or walked away with) stayed "on its way" and nobody noticed.
 */
export async function sweepLateDeliveries(now = Date.now()): Promise<{ warned: number }> {
  const lateMs = env.DELIVERY_LATE_MINUTES * 60_000;
  const orders = await prisma.salesOrder.findMany({
    where: { status: SalesOrderStatus.OUT_FOR_DELIVERY, assignedDriverId: { not: null }, pickedUpAt: { lt: new Date(now - lateMs) }, lateAlertLevel: { lt: 2 } },
    include: { assignedDriver: { select: { id: true, fullName: true, phone: true } }, branch: { select: shopTitleSelect } },
    orderBy: { pickedUpAt: "asc" },
    take: LATE_SWEEP_BATCH,
  });

  let warned = 0;
  for (const order of orders) {
    const driver = order.assignedDriver!;
    const lateFrom = Math.max(order.pickedUpAt!.getTime() + lateMs, parseDelay(order.deliveryDelay)?.until.getTime() ?? 0);
    const level = now >= lateFrom + SECOND_WARNING_MS ? 2 : now >= lateFrom ? 1 : 0;
    if (level <= order.lateAlertLevel) continue;
    const { count } = await prisma.salesOrder.updateMany({
      where: { id: order.id, status: SalesOrderStatus.OUT_FOR_DELIVERY, lateAlertLevel: order.lateAlertLevel },
      data: { lateAlertLevel: level },
    });
    if (count === 0) continue;
    warned += 1;

    const minutes = Math.round((now - order.pickedUpAt!.getTime()) / 60_000);
    void sendPushToDriver(driver.id, {
      title: `Order #${order.orderNumber} is still open`,
      body: "Delivered? Slide to finish it. Still on the way? Tap \"I'm late\" so the customer knows.",
      data: { type: "ORDER_LATE", orderId: order.id },
      channelId: "order_alert",
    }).catch(warn(`Could not nudge the driver of order ${order.id}`));
    tellShop(
      order,
      `Order #${order.orderNumber} is not delivered yet`,
      `${driver.fullName} picked it up ${minutes} minutes ago. Call ${driver.phone} to ask.`,
      "ORDER_LATE",
    );
    if (level === 2) {
      void sendPushToAdmins({
        title: `Order #${order.orderNumber} is ${minutes} min on the road`,
        body: `${driver.fullName} (${driver.phone}) has it, from ${shopTitle(order.branch)}.`,
        data: { type: "ORDER_LATE", salesOrderId: order.id },
      }).catch(warn(`Could not tell admins about late order ${order.id}`));
    }
  }
  return { warned };
}
