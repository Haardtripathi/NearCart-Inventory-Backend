import { AuditAction, NotificationLogType, Prisma, SalesOrderStatus } from "@prisma/client";

import { env } from "../../config/env";
import { prisma } from "../../config/prisma";
import { notifyOrderEvent } from "../../services/order-event-webhook.service";
import { sendPushToOrgStaff } from "../../services/push-notification.service";
import { ApiError } from "../../utils/ApiError";
import { toDecimal } from "../../utils/decimal";
import { toNullableJsonValue } from "../../utils/json";
import { parseOrderPayment } from "../../utils/orderPayment";
import { parseDeliveryAddressObject, withPaymentBlock } from "../../utils/partialFulfilment";
import { parsePhotoItems, resumedShopDeadline, type PhotoItems } from "../../utils/photoItems";
import { createAuditLog } from "../audit/audit.service";
import { recordNotificationLog } from "../notifications/notifications.service";
import { assertCustomerNotAddingItems } from "./add-items.service";
import { getSalesOrderById } from "./sales-orders.service";

export interface PhotoLinePriceInput {
  lineId: string;
  /** Whole rupees per unit; null = the shop doesn't have it. */
  unitPrice: number | null;
}

const minutesFromNow = (minutes: number) => new Date(Date.now() + minutes * 60_000);
const fullShopWindowMs = () => env.ORDER_CONFIRMATION_TIMEOUT_MINUTES * 60_000;

/** `POST /api/sales-orders/:id/photo-items/price` — the shop prices every photo line at once. */
export async function pricePhotoItems(
  organizationId: string,
  orderId: string,
  actorUserId: string,
  input: { lines: PhotoLinePriceInput[] },
) {
  const order = await getSalesOrderById(organizationId, orderId);
  const photoItems = parsePhotoItems(order.photoItems);

  if (!photoItems) {
    throw ApiError.badRequest("This order has no photo items");
  }
  if (order.status !== SalesOrderStatus.PENDING) {
    throw ApiError.conflict("This order can no longer be changed");
  }
  assertCustomerNotAddingItems(order);
  if (photoItems.state !== "AWAITING_SHOP") {
    throw ApiError.conflict("Prices for this order have already been sent");
  }

  const prices = new Map(input.lines.map((line) => [line.lineId, line.unitPrice]));

  if (prices.size !== photoItems.lines.length || photoItems.lines.some((line) => !prices.has(line.lineId))) {
    throw ApiError.badRequest("Give a price, or mark as not available, for every photo item");
  }

  const lines: PhotoItems["lines"] = photoItems.lines.map((line) => {
    const unitPrice = prices.get(line.lineId) ?? null;
    return { ...line, unitPrice, status: unitPrice == null ? "UNAVAILABLE" : "PRICED" };
  });
  const somethingToApprove = lines.some((line) => line.status === "PRICED");

  if (!somethingToApprove && order.items.length === 0) {
    throw ApiError.badRequest("You can't supply anything on this order — reject the order instead");
  }

  const shopTimeLeftMs = order.confirmationDeadlineAt
    ? Math.max(0, order.confirmationDeadlineAt.getTime() - Date.now())
    : fullShopWindowMs();
  const next: PhotoItems = somethingToApprove
    ? { state: "AWAITING_CUSTOMER", lines, shopTimeLeftMs }
    : { state: "ANSWERED", lines };

  const { count } = await prisma.salesOrder.updateMany({
    where: { id: orderId, organizationId, status: SalesOrderStatus.PENDING, updatedAt: order.updatedAt },
    data: {
      photoItems: toNullableJsonValue(next),
      // While the customer decides, the deadline is theirs and the shop's clock is paused
      // (`shopTimeLeftMs`); with nothing to decide the shop's clock just keeps running.
      confirmationDeadlineAt: somethingToApprove
        ? minutesFromNow(env.PARTIAL_FULFILMENT_TIMEOUT_MINUTES)
        : resumedShopDeadline(shopTimeLeftMs),
    },
  });

  if (count === 0) {
    throw ApiError.conflict("This order changed while you were pricing it — open it again");
  }

  const updated = await getSalesOrderById(organizationId, orderId);

  await createAuditLog(prisma, {
    organizationId,
    actorUserId,
    action: AuditAction.UPDATE,
    entityType: "SalesOrder",
    entityId: orderId,
    before: order,
    after: updated,
  });

  if (updated.externalOrderId) {
    void notifyOrderEvent({
      externalOrderId: updated.externalOrderId,
      status: updated.status,
      eventType: "PHOTO_ITEMS_PRICED",
      photoItems: next,
    });
  }

  return updated;
}

/**
 * The customer's answer, relayed by NearCart: the ids they accepted; every other priced line is
 * removed. Idempotent — a repeat (or a late answer to a closed order) changes nothing and reports
 * the current state.
 */
export async function answerPhotoItems(
  organizationId: string,
  orderId: string,
  acceptedLineIds: string[],
): Promise<{ applied: boolean }> {
  const order = await getSalesOrderById(organizationId, orderId);
  const photoItems = parsePhotoItems(order.photoItems);

  if (!photoItems || photoItems.state !== "AWAITING_CUSTOMER" || order.status !== SalesOrderStatus.PENDING) {
    return { applied: false };
  }

  const accepted = new Set(acceptedLineIds);
  const lines: PhotoItems["lines"] = photoItems.lines.map((line) =>
    line.status === "PRICED" ? { ...line, status: accepted.has(line.lineId) ? "ACCEPTED" : "DECLINED" } : line,
  );
  const next: PhotoItems = { state: "ANSWERED", lines };
  const added = lines
    .filter((line) => line.status === "ACCEPTED")
    .reduce((sum, line) => sum + (line.unitPrice ?? 0) * line.quantity, 0);
  const nothingLeft = order.items.length === 0 && !lines.some((line) => line.status === "ACCEPTED");

  const payment = parseOrderPayment(order.deliveryAddress);
  const rawPayment = parseDeliveryAddressObject(order.deliveryAddress)?.payment as Record<string, unknown> | undefined;
  const deliveryAddress =
    payment && rawPayment && added > 0
      ? withPaymentBlock(order.deliveryAddress, {
          ...rawPayment,
          itemTotal: (payment.itemTotal ?? 0) + added,
          ...(payment.amountPayable != null ? { amountPayable: payment.amountPayable + added } : {}),
        })
      : null;

  const { count } = await prisma.salesOrder.updateMany({
    where: { id: orderId, organizationId, status: SalesOrderStatus.PENDING, updatedAt: order.updatedAt },
    data: {
      photoItems: toNullableJsonValue(next),
      subtotal: toDecimal(order.subtotal).plus(added),
      total: toDecimal(order.total).plus(added),
      confirmationDeadlineAt: resumedShopDeadline(photoItems.shopTimeLeftMs ?? fullShopWindowMs()),
      ...(deliveryAddress ? { deliveryAddress: toNullableJsonValue(deliveryAddress) as Prisma.InputJsonValue } : {}),
      // Declined everything and there was nothing else on the order. Written here (not through
      // cancelSalesOrder) so no "the shop cancelled" webhook goes back to the customer who did it.
      // A PENDING order has no stock or driver to release.
      ...(nothingLeft ? { status: SalesOrderStatus.CANCELLED } : {}),
    },
  });

  if (count === 0) {
    throw ApiError.conflict("This order changed while you were answering — try again");
  }

  const title = nothingLeft ? "Customer declined — order cancelled" : "Customer answered — confirm the order";
  const body = nothingLeft
    ? `Order #${order.orderNumber} was cancelled because the customer did not accept your prices.`
    : `Order #${order.orderNumber}: the customer answered your prices. Confirm the order to start packing.`;
  const data = { salesOrderId: orderId };

  void sendPushToOrgStaff(
    organizationId,
    { title, body, data, channelId: "order_alert" },
    { branchId: order.branchId },
  ).catch((error) => console.warn(`[photo-items] Failed to push the customer's answer for order ${orderId}`, error));
  void recordNotificationLog(prisma, {
    organizationId,
    branchId: order.branchId,
    type: NotificationLogType.ORDER_PARTIAL_RESPONSE,
    title,
    body,
    data,
  }).catch((error) => console.warn(`[photo-items] Failed to log the customer's answer for order ${orderId}`, error));

  return { applied: true };
}
