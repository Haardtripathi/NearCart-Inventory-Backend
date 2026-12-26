/** "Something is missing" on an order the shop already accepted (rules: utils/takenOff.ts). */
import { AuditAction, type Prisma, ReferenceType, SalesOrderStatus, StockMovementType } from "@prisma/client";

import { prisma } from "../../config/prisma";
import { notifyOrderEvent } from "../../services/order-event-webhook.service";
import { sendPushToDriver } from "../../services/push-notification.service";
import { ApiError } from "../../utils/ApiError";
import { toDecimal } from "../../utils/decimal";
import { toNullableJsonValue } from "../../utils/json";
import { parseOrderPayment } from "../../utils/orderPayment";
import { parseOrderWishes } from "../../utils/orderWishes";
import { parseDeliveryAddressObject, parsePartialFulfilment } from "../../utils/partialFulfilment";
import { acceptedPhotoTotal } from "../../utils/photoItems";
import { isBeforePickup, parseTakenOff, type TakenOffInfo, type TakenOffItem } from "../../utils/takenOff";
import { createAuditLog } from "../audit/audit.service";
import { currentGoodsPayment, owedAtPickup, rupees } from "../goods-payments/goods-payments.rules";
import { applyStockMovement, runStockTransaction } from "../inventory/inventory.service";
import { computeProposedAmountPayable, getSalesOrderById, recomputeLine, roundMoney, sumLines } from "./sales-orders.service";
import { shopTitle, shopTitleSelect } from "../../utils/shopTitle";

interface TakeOffInput {
  /** What is there after all, per item; items not named are complete. */
  items: Array<{ salesOrderItemId: string; availableQuantity: number }>;
  /** The shelf is empty: set the stock to zero so the next customer can't order it either. */
  soldOut?: boolean;
}

const CHANGED = "This order has just changed. Open it again to see where it is now";

function assertCanTakeOff(order: { status: SalesOrderStatus; pickedUpAt: Date | null }) {
  if (isBeforePickup(order)) return;
  if (order.status === SalesOrderStatus.DRAFT || order.status === SalesOrderStatus.PENDING) {
    throw ApiError.badRequest("You haven't accepted this order yet. Choose what you have and send it to the customer");
  }
  throw ApiError.conflict(
    order.pickedUpAt || order.status === SalesOrderStatus.OUT_FOR_DELIVERY
      ? "The driver already took this order. The customer can report what is missing"
      : CHANGED,
  );
}

/**
 * The missing pieces were counted as sold. They go back on the order's own books (so a later cancel
 * returns only what is still in it) and straight out again as missing: nothing is on the shelf.
 */
async function correctStock(
  tx: Prisma.TransactionClient,
  order: { id: string; organizationId: string; branchId: string; orderNumber: string },
  items: TakenOffItem[],
  input: { actorUserId: string; soldOut: boolean },
) {
  for (const item of items) {
    if (!item.variantId) continue;
    const base = {
      organizationId: order.organizationId, branchId: order.branchId, variantId: item.variantId,
      allowUntracked: true, createdById: input.actorUserId,
    };
    const { stockVariantId, stockFactor } = (await tx.productVariant.findUnique({ where: { id: item.variantId }, select: { stockVariantId: true, stockFactor: true } })) ?? {};
    const sold = await tx.inventoryLedger.aggregate({
      where: {
        organizationId: order.organizationId, referenceType: ReferenceType.SALES_ORDER, referenceId: order.id, variantId: stockVariantId ?? item.variantId,
        variant: { deletedAt: null, product: { deletedAt: null } },
      },
      _sum: { quantityDelta: true },
    });
    const missing = toDecimal(item.fromQuantity).minus(item.toQuantity);
    // Not counted when it was sold, or deleted since.
    if (toDecimal(sold._sum.quantityDelta).negated().lessThan(missing.times(stockFactor ?? 1))) continue;

    await applyStockMovement(tx, {
      ...base, movementType: StockMovementType.SALE_CANCEL, referenceType: ReferenceType.SALES_ORDER, referenceId: order.id,
      quantityDelta: missing, note: "Missing while packing",
    });
    const balance = await tx.inventoryBalance.findFirst({
      where: { branchId: order.branchId, variantId: item.variantId }, select: { onHand: true, reserved: true },
    });
    const left = toDecimal(balance?.onHand).minus(balance?.reserved ?? 0);
    await applyStockMovement(tx, {
      ...base, movementType: StockMovementType.ADJUSTMENT_OUT, referenceType: ReferenceType.MANUAL,
      quantityDelta: (input.soldOut && left.greaterThan(missing) ? left : missing).negated(),
      note: `Missing while packing order #${order.orderNumber}`,
    });
  }
}

/** Later steps read these too, and must not bring back what is gone (see NearCart's settle). */
function correctedProposal(deliveryAddress: unknown, items: TakenOffItem[]) {
  const proposal = parsePartialFulfilment(deliveryAddress);
  if (!proposal) return {};
  const now = new Map(items.map((item) => [item.variantId, item.toQuantity]));
  return {
    partialFulfilment: {
      ...proposal,
      reducedItems: proposal.reducedItems.map((item) => ({ ...item, toQuantity: now.get(item.variantId) ?? item.toQuantity })),
      replacements: proposal.replacements.flatMap((offer) => {
        const quantity = now.get(offer.variantId);
        if (quantity === undefined || !offer.accepted) return [offer];
        return quantity > 0 ? [{ ...offer, quantity, lineTotal: roundMoney(quantity * offer.unitPrice) }] : [];
      }),
    },
  };
}

const namesOf = (items: TakenOffItem[]) => {
  const names = items.map((item) => item.name);
  return names.length > 2 ? `${names.slice(0, 2).join(", ")} and ${names.length - 2} more` : names.join(" and ");
};

export async function takeOffItems(organizationId: string, orderId: string, actorUserId: string, input: TakeOffInput) {
  const before = await getSalesOrderById(organizationId, orderId);
  assertCanTakeOff(before);

  const items = await runStockTransaction(async (tx) => {
    // The write comes first: a pickup, a payment or a cancel is then either in what we read below, or
    // sees the smaller order.
    const { count } = await tx.salesOrder.updateMany({
      where: { id: orderId, organizationId, status: { in: [SalesOrderStatus.CONFIRMED, SalesOrderStatus.READY] }, pickedUpAt: null },
      data: { updatedAt: new Date() },
    });
    if (count === 0) throw ApiError.conflict(CHANGED);
    const order = await tx.salesOrder.findUniqueOrThrow({ where: { id: orderId }, include: { items: true, goodsPayments: true } });

    const payment = currentGoodsPayment(order, order.goodsPayments);
    if (payment && payment.status !== "DUE") {
      throw ApiError.conflict(
        `The driver already paid you ${rupees(payment.amount)} for this order. Hand over what you have; the customer can report what is missing and you pay them back`,
        { code: "GOODS_ALREADY_PAID" },
      );
    }

    const available = new Map(input.items.map((item) => [item.salesOrderItemId, toDecimal(item.availableQuantity)]));
    if (available.size !== input.items.length || [...available.keys()].some((id) => !order.items.some((item) => item.id === id))) {
      throw ApiError.badRequest("Choose items of this order, each of them once");
    }
    const lines = order.items.map((item) => recomputeLine(item, available.get(item.id) ?? toDecimal(item.quantity)));
    const tooMany = lines.find((line) => line.toQuantity.greaterThan(line.item.quantity));
    if (tooMany) throw ApiError.badRequest(`The customer ordered only ${toDecimal(tooMany.item.quantity)} of ${tooMany.item.productNameSnapshot}`);
    const changed = lines.filter((line) => !line.toQuantity.equals(line.item.quantity));
    if (changed.length === 0) throw ApiError.badRequest("Choose what is missing first");

    const kept = lines.filter((line) => line.toQuantity.greaterThan(0));
    const photoTotal = acceptedPhotoTotal(order.photoItems);
    if (kept.length === 0 && photoTotal === 0) throw ApiError.badRequest("Nothing is left of this order. Cancel it instead");

    for (const line of changed) {
      if (line.toQuantity.isZero()) await tx.salesOrderItem.delete({ where: { id: line.item.id } });
      else {
        await tx.salesOrderItem.update({
          where: { id: line.item.id },
          data: { quantity: line.toQuantity, discountAmount: line.discountAmount, taxAmount: line.taxAmount, lineTotal: line.lineTotal },
        });
      }
    }

    const missing = changed.map(({ item, toQuantity }): TakenOffItem => ({
      itemId: item.id, productId: item.productId, variantId: item.variantId,
      name: item.productNameSnapshot, variantName: item.variantNameSnapshot,
      fromQuantity: toDecimal(item.quantity).toNumber(), toQuantity: toQuantity.toNumber(),
    }));
    await correctStock(tx, order, missing, { actorUserId, soldOut: input.soldOut === true });

    const totals = sumLines(kept);
    const total = roundMoney(totals.total.plus(photoTotal).toNumber());
    const payable = parseOrderPayment(order.deliveryAddress);
    const amountPayable = computeProposedAmountPayable(payable, total);
    const earlier = parseTakenOff(order.deliveryAddress);
    const originalTotal = earlier?.originalTotal ?? roundMoney(toDecimal(order.total).toNumber());
    const agreed = parseOrderWishes(order.deliveryAddress)?.ifMissing === "SEND_REST" && total * 2 >= originalTotal;
    const again = new Set(missing.map((item) => item.itemId));
    const takenOff: TakenOffInfo = {
      at: new Date().toISOString(),
      items: [
        ...(earlier?.items ?? []).filter((item) => !again.has(item.itemId)),
        ...missing.map((item) => ({ ...item, fromQuantity: earlier?.items.find((old) => old.itemId === item.itemId)?.fromQuantity ?? item.fromQuantity })),
      ],
      originalTotal,
      total,
      amountPayable,
      customerMayCancel: Boolean(order.externalOrderId) && !agreed,
    };

    const address = parseDeliveryAddressObject(order.deliveryAddress) ?? {};
    const updated = await tx.salesOrder.update({
      where: { id: orderId },
      data: {
        subtotal: totals.subtotal.plus(photoTotal),
        taxTotal: totals.taxTotal,
        discountTotal: totals.discountTotal,
        total: totals.total.plus(photoTotal),
        deliveryAddress: toNullableJsonValue({
          ...address,
          ...correctedProposal(order.deliveryAddress, missing),
          ...(address.payment ? { payment: { ...(address.payment as object), itemTotal: total, ...(amountPayable != null ? { amountPayable } : {}) } } : {}),
          takenOff,
        }),
      },
    });

    await createAuditLog(tx, {
      organizationId, actorUserId, action: AuditAction.UPDATE, entityType: "SalesOrder", entityId: orderId, before: order, after: updated,
      meta: { event: "ITEMS_TAKEN_OFF", items: missing.map(({ name, fromQuantity, toQuantity }) => ({ name, fromQuantity, toQuantity })), soldOut: input.soldOut === true },
    });
    return missing;
  }, { maxWait: 10_000, timeout: 30_000 });

  await tellAboutTakenOff(organizationId, orderId, items);
  return getSalesOrderById(organizationId, orderId);
}

async function tellAboutTakenOff(organizationId: string, orderId: string, items: TakenOffItem[]) {
  const order = await prisma.salesOrder.findFirst({ where: { id: orderId, organizationId }, include: { goodsPayments: true, branch: { select: shopTitleSelect } } });
  if (!order) return;

  if (order.assignedDriverId) {
    const owed = owedAtPickup(order, order.goodsPayments);
    void sendPushToDriver(order.assignedDriverId, {
      title: `Order #${order.orderNumber} got smaller`,
      body: `${shopTitle(order.branch)} doesn't have all of ${namesOf(items)}.${owed.isZero() ? "" : ` Pay the shop ${rupees(owed)} now.`}`,
      data: { salesOrderId: order.id },
      channelId: "order_alert",
    }).catch((error) => console.warn(`[sales-orders] Failed to tell the driver about missing items in ${order.id}`, error));
  }

  if (order.externalOrderId) {
    void notifyOrderEvent({
      externalOrderId: order.externalOrderId, status: order.status, eventType: "ITEMS_TAKEN_OFF",
      takenOff: parseTakenOff(order.deliveryAddress), takenOffNow: items.map((item) => item.name),
    });
  }
}
