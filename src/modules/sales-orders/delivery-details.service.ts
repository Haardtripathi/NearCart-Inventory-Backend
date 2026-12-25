import { AuditAction, SalesOrderStatus } from "@prisma/client";

import { prisma } from "../../config/prisma";
import { sendPushToDriver } from "../../services/push-notification.service";
import { ApiError } from "../../utils/ApiError";
import { toNullableJsonValue } from "../../utils/json";
import { parseDeliveryAddressObject } from "../../utils/partialFulfilment";
import { createAuditLog } from "../audit/audit.service";
import { findOrCreateBridgeCustomer } from "../marketplace/marketplace.service";

const RUNNING: SalesOrderStatus[] = [
  SalesOrderStatus.PENDING, SalesOrderStatus.CONFIRMED, SalesOrderStatus.READY, SalesOrderStatus.OUT_FOR_DELIVERY,
];

/**
 * The customer typed the wrong flat, landmark or phone and corrects it while the order runs. Only
 * the words change: the place on the map, and with it the fee and the route, stays as ordered.
 */
export async function updateDeliveryDetails(
  organizationId: string,
  externalOrderId: string,
  input: { addressLine: string; phone: string; notes?: string | null },
) {
  const order = await prisma.salesOrder.findUnique({ where: { externalOrderId }, include: { customer: true } });
  if (!order || order.organizationId !== organizationId) throw ApiError.notFound("No sales order found for this externalOrderId");
  if (!RUNNING.includes(order.status)) throw ApiError.conflict("This order is already finished", { code: "ORDER_FINISHED" });

  const address = parseDeliveryAddressObject(order.deliveryAddress) ?? {};
  const notes = input.notes ?? null;
  if (address.addressLine === input.addressLine && order.customer?.phone === input.phone && order.notes === notes) return;

  const customer = order.customer?.phone === input.phone
    ? order.customer
    : await findOrCreateBridgeCustomer(organizationId, { name: order.customer?.name ?? "Customer", phone: input.phone, addressLine: input.addressLine });
  const { count } = await prisma.salesOrder.updateMany({
    // updatedAt: the same column holds the bill and the shop's changes to the order.
    where: { id: order.id, status: { in: RUNNING }, updatedAt: order.updatedAt },
    data: { deliveryAddress: toNullableJsonValue({ ...address, addressLine: input.addressLine }), customerId: customer?.id ?? null, notes },
  });
  if (count === 0) throw ApiError.conflict("This order has just changed. Please try again");

  await createAuditLog(prisma, {
    organizationId, action: AuditAction.UPDATE, entityType: "SalesOrder", entityId: order.id,
    before: { addressLine: address.addressLine, phone: order.customer?.phone, notes: order.notes },
    after: { addressLine: input.addressLine, phone: input.phone, notes },
    meta: { event: "DELIVERY_DETAILS_CHANGED" },
  });

  if (order.assignedDriverId) {
    void sendPushToDriver(order.assignedDriverId, {
      title: `Address changed: #${order.orderNumber}`,
      body: `${input.addressLine}. Phone ${input.phone}.${notes ? ` Note: ${notes}` : ""}`,
      data: { type: "ADDRESS_CHANGED", orderId: order.id },
      channelId: "order_alert",
    }).catch((error) => console.warn(`[delivery-details] Could not tell the driver of order ${order.id}`, error));
  }
}
