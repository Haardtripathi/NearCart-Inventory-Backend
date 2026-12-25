import { AuditAction, SalesOrderStatus } from "@prisma/client";

import { prisma } from "../../config/prisma";
import { notifyOrderEvent } from "../../services/order-event-webhook.service";
import { ApiError } from "../../utils/ApiError";
import { formatClock, parseDelay } from "../../utils/roadReports";
import { createAuditLog } from "../audit/audit.service";

const MOST_TIMES = 2;

/** A rush at the counter, or something is still in the store room: the customer gets the new time instead of wondering. */
export async function askForMoreTime(organizationId: string, orderId: string, actorUserId: string, minutes: number) {
  const order = await prisma.salesOrder.findFirst({
    where: { id: orderId, organizationId },
    include: { branch: { select: { name: true } }, organization: { select: { name: true } } },
  });
  if (!order) throw ApiError.notFound("Sales order not found");
  if (order.status !== SalesOrderStatus.CONFIRMED || !order.externalOrderId || order.deliverFrom) {
    throw ApiError.badRequest("You can ask for more time only while you pack a NearCart order");
  }
  const last = parseDelay(order.deliveryDelay);
  const times = last?.times ?? 0;
  if (times >= MOST_TIMES) throw ApiError.badRequest("You asked for more time twice already. Write to the customer in the chat instead");

  const now = new Date();
  // Counted on from the time already promised, if that is still ahead.
  const from = Math.max(now.getTime(), last?.until.getTime() ?? 0);
  const until = new Date(from + minutes * 60_000);
  const total = Math.round((until.getTime() - now.getTime()) / 60_000);
  const { count } = await prisma.salesOrder.updateMany({
    // The old value too, so that two taps don't count twice.
    where: { id: orderId, status: SalesOrderStatus.CONFIRMED, updatedAt: order.updatedAt },
    data: { deliveryDelay: { reason: "PACKING", minutes: total, at: now.toISOString(), until: until.toISOString(), times: times + 1 } },
  });
  if (count === 0) throw ApiError.conflict("This order has just changed. Look at it again");

  await createAuditLog(prisma, {
    organizationId, actorUserId, action: AuditAction.UPDATE, entityType: "SalesOrder", entityId: orderId,
    meta: { event: "MORE_TIME", minutes, until: formatClock(until) },
  });
  void notifyOrderEvent({
    externalOrderId: order.externalOrderId,
    status: order.status,
    eventType: "DRIVER_DELAYED",
    // A NearCart backend from before this puts the name in "… is still bringing it".
    road: { driverName: order.organization.name, minutes: total, reason: "PACKING" },
  });
}
