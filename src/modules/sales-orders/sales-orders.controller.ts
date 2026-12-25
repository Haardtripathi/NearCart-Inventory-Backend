import { pricePhotoItems } from "./photo-items.service";
import { findReplacements } from "./replacements.service";
import type { Request, Response } from "express";

import { prisma } from "../../config/prisma";
import { assertBranchAccessOrThrow, hasBranchAccess, resolveBranchFilter } from "../../utils/branchAccess";
import { sendSuccess } from "../../utils/ApiResponse";
import { driverCalledAt } from "../../utils/deliveryWindow";
import { buildOrderPaymentView } from "../../utils/orderPayment";
import { blockCustomerOfOrder, customerHistory } from "./customer-trust.service";
import { buildAddItemsView } from "../../utils/addItems";
import { buildPartialFulfilmentView } from "../../utils/partialFulfilment";
import { takenOffView } from "../../utils/takenOff";
import { countUnreadChats } from "../order-chat/order-chat.service";
import { driverProofView } from "../uploads/uploads.service";
import { getDispatchHold } from "../dispatch/dispatch.service";
import { resolveDriverAcceptance } from "../driver-orders/driver-orders.service";
import { allowPayAfterDelivery, answerGoodsPayment, giveRefund, goodsPaymentViews } from "../goods-payments/goods-payments.service";
import {
  assignDriverToSalesOrder,
  getDriverReplacement,
  cancelSalesOrder,
  confirmSalesOrder,
  createSalesOrder,
  deliverSalesOrder,
  getSalesOrderById,
  withStockLeft,
  listSalesOrders,
  dispatchSalesOrder,
  markSalesOrderReady,
  proposePartialFulfilment,
  rejectSalesOrder,
  replaceSalesOrderDriver,
  updateSalesOrder,
} from "./sales-orders.service";
import { askForMoreTime } from "./more-time.service";
import { takeOffItems } from "./taken-off.service";
import { avoidedDriverIds } from "../drivers/driver-ratings.service";

// Every order this controller returns (list rows, detail, and the order echoed back by each
// lifecycle action — the Partner app replaces its cached detail with those) gets three explicit
// derived fields, all parsed out of the `deliveryAddress` Json column so no client ever has to
// dig through it: `payment` (nullable — the NearCart delivery fee/discount/method breakdown),
// `amountToCollect` (what the DRIVER collects at the door), and `partialFulfilment` (nullable —
// the shop's "I can only supply 3 of your 5 items" proposal and where it stands). `total` stays
// goods-value only. Applied here rather than inside the service functions because those same
// return values are reused internally (audit-log snapshots, status checks) where derived fields
// don't belong. See utils/orderPayment.ts and utils/partialFulfilment.ts.
//
// Renamed from `withPaymentView` when partial fulfilment was added — it is no longer only about
// money.
function withOrderView<T extends { id: string; total: unknown; paymentStatus: unknown; deliveryAddress?: unknown; status: string; addItemsUntil: Date | null; addItems: unknown; deliverFrom: Date | null; readyAt: Date | null } & Parameters<typeof driverProofView>[0] & {
  evidenceHoldReason?: string | null; evidenceHoldRevision?: number; driverPhotoCleanupAt?: Date | null;
  goodsPaymentMode?: unknown; driverCollectedAmount?: unknown; customerKey?: unknown; shopCallAt?: unknown;
}>(order: T) {
  const { evidenceHoldReason: _hold, evidenceHoldRevision: _revision, driverPhotoCleanupAt: _cleanup,
    goodsPaymentMode: _mode, driverCollectedAmount: _collected, customerKey: _customerKey, shopCallAt: _callAt, ...publicOrder } = order;
  return {
    ...publicOrder,
    ...driverProofView(order),
    ...buildOrderPaymentView(order),
    ...buildPartialFulfilmentView(order),
    takenOff: takenOffView(order),
    ...buildAddItemsView(order),
    // "Order for later": when a driver is called for it. Null once that time has come.
    driverCalledAt: driverCalledAt(order),
    // Delivery batching: non-null while the dispatcher is deliberately holding this packed order
    // to combine it (the customer's other shop isn't ready yet, or a Saver order waiting for a
    // partner) — so the shop sees "waiting to combine" rather than "no driver found".
    dispatchHold: getDispatchHold(order.id),
  };
}

type AcceptanceInput = {
  id: string;
  assignedDriverId: string | null;
  assignedAt: Date | null;
  arrivedForPickupAt?: Date | null;
  pickedUpAt?: Date | null;
};

type GoodsInput = Parameters<typeof goodsPaymentViews>[0][number];

/**
 * withOrderView plus `driverAcceptedAt`: when the assigned driver said yes (null = no driver, or an
 * offer still waiting for an answer — see resolveDriverAcceptance). The Partner apps showed the
 * driver's name as soon as an offer went out; this is what lets them say "Waiting for X to accept"
 * instead (2026-12-10). Async (it reads the accept audit), so it lives beside withOrderView.
 */
async function withOrderViews<T extends Parameters<typeof withOrderView>[0] & AcceptanceInput & GoodsInput>(orders: T[]) {
  const [acceptance, unread, goods] = await Promise.all([
    resolveDriverAcceptance(orders),
    countUnreadChats("SHOP", orders),
    goodsPaymentViews(orders),
  ]);
  return orders.map((order) => ({
    ...withOrderView(order),
    driverAcceptedAt: acceptance.get(order.id) ?? null,
    unreadMessages: unread.get(order.id) ?? 0,
    // The driver's payment for the goods; null = the flow from before.
    goodsPayment: goods.get(order.id) ?? null,
  }));
}

async function withFullOrderView<T extends Parameters<typeof withOrderView>[0] & AcceptanceInput & GoodsInput>(order: T) {
  return (await withOrderViews([order]))[0]!;
}

// The order's branchId isn't known until it's loaded (route params only carry the order id), so
// every action below that mutates/reads a single order first loads it and checks branch access
// against its *actual* branchId before doing anything else — see utils/branchAccess.ts's doc
// comment for the bug this closes (a branch-scoped STAFF/MANAGER could otherwise confirm/reject/
// cancel/deliver another branch's order just by knowing its id). No-op for SUPER_ADMIN and
// ALL-scope callers (assertBranchAccessOrThrow's own no-op cases).
async function assertCanAccessOrder(req: Request, organizationId: string, orderId: string) {
  const order = await getSalesOrderById(organizationId, orderId);
  assertBranchAccessOrThrow(req.membership?.branchAccess, order.branchId);
  return order;
}

function replacementScope(req: Request, organizationId: string) {
  const membership = req.membership;
  return (order: { organizationId: string; branchId: string }) => !membership ||
    (order.organizationId === organizationId && hasBranchAccess(membership.branchAccess, order.branchId));
}

export async function listSalesOrdersController(req: Request, res: Response) {
  const branchId = resolveBranchFilter(req.membership?.branchAccess, (req.query as { branchId?: string }).branchId);
  const data = await listSalesOrders(req.auth!.activeOrganizationId!, { ...req.query, branchId } as never);
  const items = await withOrderViews(data.items);
  // Only while the shop still decides whether to take the order; each one costs three small counts.
  const histories = await Promise.all(data.items.map((order) => (order.status === "PENDING" ? customerHistory(order) : null)));
  return sendSuccess(res, 200, "Sales orders fetched successfully", {
    ...data,
    items: items.map((order, index) => ({ ...order, customerHistory: histories[index] })),
  });
}

export async function blockCustomerController(req: Request, res: Response) {
  const order = await assertCanAccessOrder(req, req.auth!.activeOrganizationId!, req.params.id!);
  await blockCustomerOfOrder(order, req.auth!.userId, req.body.reason || null);
  return sendSuccess(res, 200, "Customer blocked", { customerHistory: await customerHistory(order) });
}

export async function createSalesOrderController(req: Request, res: Response) {
  assertBranchAccessOrThrow(req.membership?.branchAccess, req.body.branchId);
  const data = await createSalesOrder(req.auth!.activeOrganizationId!, req.auth!.userId, req.body);
  return sendSuccess(res, 201, "Sales order created successfully", await withFullOrderView(data));
}

export async function getSalesOrderController(req: Request, res: Response) {
  const data = await assertCanAccessOrder(req, req.auth!.activeOrganizationId!, req.params.id!);
  const replacement = await getDriverReplacement(prisma, data, replacementScope(req, req.auth!.activeOrganizationId!));
  const driverReplacement = replacement
    ? { expectedDriverId: data.assignedDriverId, expectedAssignedAt: data.assignedAt?.toISOString(), poolOnly: replacement.poolOnly }
    : null;
  return sendSuccess(res, 200, "Sales order fetched successfully", {
    ...await withFullOrderView(await withStockLeft(data)), driverReplacement, customerHistory: await customerHistory(data),
    /** The customer asked not to get these drivers again. */
    unwantedDriverIds: await avoidedDriverIds(prisma, data.customerKey),
  });
}

export async function updateSalesOrderController(req: Request, res: Response) {
  await assertCanAccessOrder(req, req.auth!.activeOrganizationId!, req.params.id!);
  // A body-supplied branchId would move the order to a different branch — validate that target
  // too, not just where it currently lives.
  if (req.body.branchId) {
    assertBranchAccessOrThrow(req.membership?.branchAccess, req.body.branchId);
  }
  const data = await updateSalesOrder(req.auth!.activeOrganizationId!, req.params.id!, req.auth!.userId, req.body);
  return sendSuccess(res, 200, "Sales order updated successfully", await withFullOrderView(data));
}

export async function confirmSalesOrderController(req: Request, res: Response) {
  await assertCanAccessOrder(req, req.auth!.activeOrganizationId!, req.params.id!);
  const data = await confirmSalesOrder(req.auth!.activeOrganizationId!, req.params.id!, req.auth!.userId);
  return sendSuccess(res, 200, "Sales order confirmed successfully", await withFullOrderView(data));
}

export async function rejectSalesOrderController(req: Request, res: Response) {
  await assertCanAccessOrder(req, req.auth!.activeOrganizationId!, req.params.id!);
  const data = await rejectSalesOrder(
    req.auth!.activeOrganizationId!,
    req.params.id!,
    req.auth!.userId,
    req.body.rejectionReason,
  );
  return sendSuccess(res, 200, "Sales order rejected successfully", await withFullOrderView(data));
}

export async function cancelSalesOrderController(req: Request, res: Response) {
  await assertCanAccessOrder(req, req.auth!.activeOrganizationId!, req.params.id!);
  const data = await cancelSalesOrder(req.auth!.activeOrganizationId!, req.params.id!, req.auth!.userId);
  return sendSuccess(res, 200, "Sales order cancelled successfully", await withFullOrderView(data));
}

export async function deliverSalesOrderController(req: Request, res: Response) {
  await assertCanAccessOrder(req, req.auth!.activeOrganizationId!, req.params.id!);
  const data = await deliverSalesOrder(req.auth!.activeOrganizationId!, req.params.id!, req.auth!.userId);
  return sendSuccess(res, 200, "Sales order delivered successfully", await withFullOrderView(data));
}

export async function markSalesOrderReadyController(req: Request, res: Response) {
  await assertCanAccessOrder(req, req.auth!.activeOrganizationId!, req.params.id!);
  const data = await markSalesOrderReady(req.auth!.activeOrganizationId!, req.params.id!, req.auth!.userId, {
    mode: req.body?.dispatchMode,
    driverId: req.body?.driverId,
  });
  return sendSuccess(res, 200, "Sales order marked ready successfully", await withFullOrderView(data));
}

export async function dispatchSalesOrderController(req: Request, res: Response) {
  await assertCanAccessOrder(req, req.auth!.activeOrganizationId!, req.params.id!);
  const data = await dispatchSalesOrder(req.auth!.activeOrganizationId!, req.params.id!, req.auth!.userId, {
    mode: req.body.dispatchMode,
    driverId: req.body.driverId,
  });
  return sendSuccess(res, 200, "Driver dispatch updated", await withFullOrderView(data));
}

export async function replaceSalesOrderDriverController(req: Request, res: Response) {
  const organizationId = req.auth!.activeOrganizationId!;
  await assertCanAccessOrder(req, organizationId, req.params.id!);
  const order = await replaceSalesOrderDriver(organizationId, req.params.id!, req.auth!.userId, req.body, replacementScope(req, organizationId));
  return sendSuccess(res, 200, "Driver replacement requested", await withFullOrderView(order));
}

export async function assignDriverToSalesOrderController(req: Request, res: Response) {
  await assertCanAccessOrder(req, req.auth!.activeOrganizationId!, req.params.id!);
  const data = await assignDriverToSalesOrder(
    req.auth!.activeOrganizationId!,
    req.params.id!,
    req.auth!.userId,
    req.body.driverId,
  );
  return sendSuccess(res, 200, "Driver assigned successfully", await withFullOrderView(data));
}

export async function proposePartialFulfilmentController(req: Request, res: Response) {
  await assertCanAccessOrder(req, req.auth!.activeOrganizationId!, req.params.id!);
  const data = await proposePartialFulfilment(
    req.auth!.activeOrganizationId!,
    req.params.id!,
    req.auth!.userId,
    req.body,
  );
  return sendSuccess(res, 200, "Revised order sent to the customer for approval", await withFullOrderView(data));
}

export async function takeOffItemsController(req: Request, res: Response) {
  await assertCanAccessOrder(req, req.auth!.activeOrganizationId!, req.params.id!);
  const data = await takeOffItems(req.auth!.activeOrganizationId!, req.params.id!, req.auth!.userId, req.body);
  return sendSuccess(res, 200, data.externalOrderId ? "Order updated. The customer has been told" : "Order updated", await withFullOrderView(data));
}

export async function moreTimeController(req: Request, res: Response) {
  const organizationId = req.auth!.activeOrganizationId!;
  await assertCanAccessOrder(req, organizationId, req.params.id!);
  await askForMoreTime(organizationId, req.params.id!, req.auth!.userId, req.body.minutes);
  return sendOrder(res, "The customer knows the new time", { organizationId, orderId: req.params.id! });
}

export async function findReplacementsController(req: Request, res: Response) {
  await assertCanAccessOrder(req, req.auth!.activeOrganizationId!, req.params.id!);
  const { search } = req.query as { search?: string };
  const items = await findReplacements(req.auth!.activeOrganizationId!, req.params.id!, req.params.itemId!, search);
  return sendSuccess(res, 200, "Replacements fetched", { items });
}

export async function pricePhotoItemsController(req: Request, res: Response) {
  await assertCanAccessOrder(req, req.auth!.activeOrganizationId!, req.params.id!);
  const data = await pricePhotoItems(
    req.auth!.activeOrganizationId!,
    req.params.id!,
    req.auth!.userId,
    req.body,
  );
  return sendSuccess(res, 200, "Prices sent to the customer", await withFullOrderView(data));
}

async function goodsActor(req: Request) {
  const organizationId = req.auth!.activeOrganizationId!;
  await assertCanAccessOrder(req, organizationId, req.params.id!);
  return { organizationId, orderId: req.params.id!, userId: req.auth!.userId };
}

async function sendOrder(res: Response, message: string, actor: { organizationId: string; orderId: string }) {
  return sendSuccess(res, 200, message, await withFullOrderView(await getSalesOrderById(actor.organizationId, actor.orderId)));
}

export async function answerGoodsPaymentController(req: Request, res: Response) {
  const actor = await goodsActor(req);
  await answerGoodsPayment(actor, req.body);
  return sendOrder(res, "Answer recorded", actor);
}

export async function giveGoodsRefundController(req: Request, res: Response) {
  const actor = await goodsActor(req);
  await giveRefund(actor, req.body);
  return sendOrder(res, "Refund recorded", actor);
}

export async function allowPayAfterDeliveryController(req: Request, res: Response) {
  const actor = await goodsActor(req);
  await allowPayAfterDelivery(actor);
  return sendOrder(res, "The driver pays after delivery", actor);
}
