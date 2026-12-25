import { AuditAction, NotificationLogType, Prisma, SalesOrderStatus } from "@prisma/client";

import { env } from "../../config/env";
import { prisma } from "../../config/prisma";
import { sendPushToOrgStaff } from "../../services/push-notification.service";
import { isAddingItems, parseAddItems, type AddedLine, type AddItemsInfo } from "../../utils/addItems";
import { ApiError } from "../../utils/ApiError";
import { toDecimal } from "../../utils/decimal";
import { shopNotToldYet } from "../../utils/deliveryWindow";
import { toNullableJsonValue } from "../../utils/json";
import { parseOrderPayment } from "../../utils/orderPayment";
import { parseDeliveryAddressObject, parsePartialFulfilment, withPaymentBlock } from "../../utils/partialFulfilment";
import { parsePhotoItems, resumedShopDeadline } from "../../utils/photoItems";
import { createAuditLog } from "../audit/audit.service";
import { recordNotificationLog } from "../notifications/notifications.service";

type BridgedOrder = NonNullable<Awaited<ReturnType<typeof findOrder>>>;

const json = (value: unknown) => toNullableJsonValue(value) as Prisma.InputJsonValue;

function findOrder(organizationId: string, externalOrderId: string) {
  return prisma.salesOrder.findFirst({ where: { organizationId, externalOrderId }, include: { items: true } });
}

async function requireOrder(organizationId: string, externalOrderId: string): Promise<BridgedOrder> {
  const order = await findOrder(organizationId, externalOrderId);
  if (!order) throw ApiError.notFound("Sales order not found");
  return order;
}

/** `code` is what NearCart words its message from; `status` is the order as it really is now. */
function closed(code: "SHOP_STARTED" | "ALREADY_USED" | "TIME_UP" | "WAITING_FOR_CUSTOMER", order: BridgedOrder) {
  return ApiError.conflict("Items can no longer be added to this order", { code, status: order.status });
}

function tellStaff(order: BridgedOrder, title: string, body: string) {
  if (shopNotToldYet(order)) return;
  const data = { salesOrderId: order.id };
  void sendPushToOrgStaff(
    order.organizationId,
    { title, body, data, channelId: "order_alert" },
    { branchId: order.branchId },
  ).catch((error) => console.warn(`[add-items] Failed to notify staff about order ${order.id}`, error));
}

/** The customer tapped "Add more items": the shop waits. Repeating it changes nothing. */
export async function startAddingItems(organizationId: string, externalOrderId: string) {
  const order = await requireOrder(organizationId, externalOrderId);
  const info = parseAddItems(order.addItems);

  if (order.status !== SalesOrderStatus.PENDING) throw closed("SHOP_STARTED", order);
  if (info) {
    if (info.state === "OPEN" && isAddingItems(order)) return;
    throw closed("ALREADY_USED", order);
  }
  // The shop has already answered with its own question; that has to be settled first.
  if (
    parsePhotoItems(order.photoItems)?.state === "AWAITING_CUSTOMER" ||
    parsePartialFulfilment(order.deliveryAddress)
  ) {
    throw closed("WAITING_FOR_CUSTOMER", order);
  }

  const now = Date.now();
  const until = new Date(now + env.ADD_ITEMS_HOLD_MINUTES * 60_000);
  const shopTimeLeftMs = order.confirmationDeadlineAt
    ? Math.max(0, order.confirmationDeadlineAt.getTime() - now)
    : env.ORDER_CONFIRMATION_TIMEOUT_MINUTES * 60_000;
  const next: AddItemsInfo = {
    state: "OPEN",
    startedAt: new Date(now).toISOString(),
    until: until.toISOString(),
    shopTimeLeftMs,
  };

  const { count } = await prisma.salesOrder.updateMany({
    where: { id: order.id, status: SalesOrderStatus.PENDING, updatedAt: order.updatedAt },
    data: {
      addItemsUntil: until,
      addItems: json(next),
      // Paused, not lost: if the customer never comes back, the shop's clock goes on from `until`.
      confirmationDeadlineAt: resumedShopDeadline(shopTimeLeftMs, until.getTime()),
    },
  });

  if (count === 0) {
    // Someone got there first: the shop confirming, or this same tap sent twice.
    const current = await requireOrder(organizationId, externalOrderId);
    if (current.status === SalesOrderStatus.PENDING && isAddingItems(current)) return;
    throw closed("SHOP_STARTED", current);
  }

  tellStaff(
    order,
    "Please wait — customer is adding items",
    `Order #${order.orderNumber}: the customer is adding more items. You can accept it in ${env.ADD_ITEMS_HOLD_MINUTES} minutes at the latest.`,
  );
}

/** Ends the wait without any change: the customer changed their mind, or the time ran out. */
async function release(order: BridgedOrder, info: AddItemsInfo, reason: "CUSTOMER" | "TIME_UP"): Promise<boolean> {
  const { count } = await prisma.salesOrder.updateMany({
    where: { id: order.id, status: SalesOrderStatus.PENDING, updatedAt: order.updatedAt },
    data: {
      addItemsUntil: null,
      addItems: json({ ...info, state: "CLOSED" } satisfies AddItemsInfo),
      confirmationDeadlineAt: resumedShopDeadline(info.shopTimeLeftMs),
    },
  });
  if (count === 0) return false;

  tellStaff(
    order,
    "You can accept the order now",
    reason === "CUSTOMER"
      ? `Order #${order.orderNumber}: the customer is done and added nothing.`
      : `Order #${order.orderNumber}: the customer didn't add anything in time.`,
  );
  return true;
}

export async function cancelAddingItems(organizationId: string, externalOrderId: string) {
  const order = await requireOrder(organizationId, externalOrderId);
  const info = parseAddItems(order.addItems);
  if (info?.state === "OPEN" && order.status === SalesOrderStatus.PENDING) await release(order, info, "CUSTOMER");
}

/** Every-minute job: tells the shop it can go on when a customer left without finishing. */
export async function releaseExpiredAddItems(now = new Date()): Promise<{ released: number }> {
  let released = 0;
  try {
    const due = await prisma.salesOrder.findMany({
      where: { status: SalesOrderStatus.PENDING, addItemsUntil: { lte: now } },
      include: { items: true },
      take: 200,
    });
    for (const order of due) {
      const info = parseAddItems(order.addItems);
      if (info && (await release(order, info, "TIME_UP"))) released += 1;
    }
  } catch (error) {
    console.warn("[add-items] Failed to release expired orders", error);
  }
  return { released };
}

/**
 * The customer placed the extra items: they go onto the same order, the bill grows by exactly their
 * price (the delivery fee stays), and the shop is told. One time per order; sending the same
 * request again changes nothing.
 */
export async function addItemsToOrder(
  organizationId: string,
  externalOrderId: string,
  input: { requestId: string; lines: AddedLine[] },
) {
  const order = await requireOrder(organizationId, externalOrderId);
  const info = parseAddItems(order.addItems);

  if (info?.state === "ADDED" && info.requestId === input.requestId) return;
  if (order.status !== SalesOrderStatus.PENDING) throw closed("SHOP_STARTED", order);
  if (!info || info.state !== "OPEN" || !isAddingItems(order)) {
    throw closed(info?.state === "ADDED" ? "ALREADY_USED" : "TIME_UP", order);
  }

  const variants = await prisma.productVariant.findMany({
    where: {
      organizationId,
      deletedAt: null,
      productId: { in: input.lines.map((line) => line.inventoryProductId) },
      product: { deletedAt: null },
    },
    include: { product: { select: { name: true } } },
    orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
  });

  let added = toDecimal(0);
  const lines = input.lines.map((line) => {
    const variant = variants.find(
      (item) =>
        item.productId === line.inventoryProductId &&
        (!line.inventoryVariantId || item.id === line.inventoryVariantId),
    );
    if (!variant) throw ApiError.badRequest("One of the items is no longer sold by this shop");

    const unitPrice = toDecimal(Math.round(Number(variant.sellingPrice)));
    // The customer agreed to a total built from NearCart's price: never charge a different one.
    if (!unitPrice.equals(toDecimal(line.unitPrice)) || unitPrice.lessThanOrEqualTo(0)) {
      throw ApiError.conflict("A price changed", { code: "PRICE_CHANGED", status: order.status });
    }
    const quantity = toDecimal(line.quantity);
    added = added.plus(quantity.mul(unitPrice));
    return { variant, quantity, unitPrice };
  });

  const rawPayment = parseDeliveryAddressObject(order.deliveryAddress)?.payment as Record<string, unknown> | undefined;
  const payment = parseOrderPayment(order.deliveryAddress);
  const deliveryAddress =
    payment && rawPayment
      ? withPaymentBlock(order.deliveryAddress, {
          ...rawPayment,
          itemTotal: (payment.itemTotal ?? 0) + added.toNumber(),
          ...(payment.amountPayable != null ? { amountPayable: payment.amountPayable + added.toNumber() } : {}),
        })
      : null;

  const applied = await prisma.$transaction(async (tx) => {
    const { count } = await tx.salesOrder.updateMany({
      where: { id: order.id, status: SalesOrderStatus.PENDING, updatedAt: order.updatedAt },
      data: {
        addItemsUntil: null,
        addItems: json({
          ...info,
          state: "ADDED",
          requestId: input.requestId,
          lines: input.lines,
          addedTotal: added.toNumber(),
        } satisfies AddItemsInfo),
        subtotal: toDecimal(order.subtotal).plus(added),
        total: toDecimal(order.total).plus(added),
        confirmationDeadlineAt: resumedShopDeadline(info.shopTimeLeftMs),
        ...(deliveryAddress ? { deliveryAddress: json(deliveryAddress) } : {}),
      },
    });
    if (count === 0) return false;

    const items = order.items.map((item) => ({ ...item }));
    for (const { variant, quantity, unitPrice } of lines) {
      const same = items.find((item) => item.variantId === variant.id && toDecimal(item.unitPrice).equals(unitPrice));
      if (same) {
        // "2 more of the same" is one line of 4, so the shop packs the right number.
        same.quantity = toDecimal(same.quantity).plus(quantity);
        same.lineTotal = toDecimal(same.lineTotal).plus(quantity.mul(unitPrice));
        await tx.salesOrderItem.update({
          where: { id: same.id },
          data: { quantity: same.quantity, lineTotal: same.lineTotal },
        });
        continue;
      }
      await tx.salesOrderItem.create({
        data: {
          salesOrderId: order.id,
          productId: variant.productId,
          variantId: variant.id,
          productNameSnapshot: variant.product.name,
          variantNameSnapshot: variant.name,
          skuSnapshot: variant.sku,
          quantity,
          unitPrice,
          taxRate: toDecimal(0),
          taxAmount: toDecimal(0),
          discountAmount: toDecimal(0),
          lineTotal: quantity.mul(unitPrice),
        },
      });
    }

    await createAuditLog(tx, {
      organizationId,
      action: AuditAction.UPDATE,
      entityType: "SalesOrder",
      entityId: order.id,
      before: order,
      meta: { source: "customer-added-items", requestId: input.requestId, lines: input.lines },
    });
    return true;
  });

  if (!applied) {
    const current = await requireOrder(organizationId, externalOrderId);
    const currentInfo = parseAddItems(current.addItems);
    if (currentInfo?.state === "ADDED" && currentInfo.requestId === input.requestId) return;
    throw closed(current.status === SalesOrderStatus.PENDING ? "TIME_UP" : "SHOP_STARTED", current);
  }

  const units = input.lines.reduce((sum, line) => sum + line.quantity, 0);
  const total = payment?.amountPayable != null ? payment.amountPayable + added.toNumber() : null;
  const title = "Customer added items";
  const body = `Order #${order.orderNumber}: ${units} more item${units === 1 ? "" : "s"}${total != null ? `, customer now pays ₹${total}` : ""}. You can accept it now.`;
  tellStaff(order, title, body);
  void recordNotificationLog(prisma, {
    organizationId,
    branchId: order.branchId,
    type: NotificationLogType.NEW_ORDER,
    title,
    body,
    data: { salesOrderId: order.id },
  }).catch((error) => console.warn(`[add-items] Failed to log added items for order ${order.id}`, error));
}

/** For every shop action that would act on an order the customer is still changing. */
export function assertCustomerNotAddingItems(order: { addItemsUntil: Date | null }) {
  if (!isAddingItems(order)) return;
  throw ApiError.conflict("Please wait — the customer is adding more items to this order", {
    code: "CUSTOMER_ADDING_ITEMS",
    until: order.addItemsUntil!.toISOString(),
  });
}
