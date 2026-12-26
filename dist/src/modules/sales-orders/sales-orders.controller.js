"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.listSalesOrdersController = listSalesOrdersController;
exports.blockCustomerController = blockCustomerController;
exports.createSalesOrderController = createSalesOrderController;
exports.getSalesOrderController = getSalesOrderController;
exports.updateSalesOrderController = updateSalesOrderController;
exports.confirmSalesOrderController = confirmSalesOrderController;
exports.rejectSalesOrderController = rejectSalesOrderController;
exports.cancelSalesOrderController = cancelSalesOrderController;
exports.deliverSalesOrderController = deliverSalesOrderController;
exports.markSalesOrderReadyController = markSalesOrderReadyController;
exports.dispatchSalesOrderController = dispatchSalesOrderController;
exports.replaceSalesOrderDriverController = replaceSalesOrderDriverController;
exports.assignDriverToSalesOrderController = assignDriverToSalesOrderController;
exports.proposePartialFulfilmentController = proposePartialFulfilmentController;
exports.takeOffItemsController = takeOffItemsController;
exports.moreTimeController = moreTimeController;
exports.findReplacementsController = findReplacementsController;
exports.pricePhotoItemsController = pricePhotoItemsController;
exports.answerGoodsPaymentController = answerGoodsPaymentController;
exports.giveGoodsRefundController = giveGoodsRefundController;
exports.allowPayAfterDeliveryController = allowPayAfterDeliveryController;
const photo_items_service_1 = require("./photo-items.service");
const replacements_service_1 = require("./replacements.service");
const prisma_1 = require("../../config/prisma");
const branchAccess_1 = require("../../utils/branchAccess");
const ApiResponse_1 = require("../../utils/ApiResponse");
const deliveryWindow_1 = require("../../utils/deliveryWindow");
const orderPayment_1 = require("../../utils/orderPayment");
const customer_trust_service_1 = require("./customer-trust.service");
const addItems_1 = require("../../utils/addItems");
const partialFulfilment_1 = require("../../utils/partialFulfilment");
const takenOff_1 = require("../../utils/takenOff");
const order_chat_service_1 = require("../order-chat/order-chat.service");
const uploads_service_1 = require("../uploads/uploads.service");
const dispatch_service_1 = require("../dispatch/dispatch.service");
const driver_orders_service_1 = require("../driver-orders/driver-orders.service");
const goods_payments_service_1 = require("../goods-payments/goods-payments.service");
const sales_orders_service_1 = require("./sales-orders.service");
const more_time_service_1 = require("./more-time.service");
const taken_off_service_1 = require("./taken-off.service");
const driver_ratings_service_1 = require("../drivers/driver-ratings.service");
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
function withOrderView(order) {
    const { evidenceHoldReason: _hold, evidenceHoldRevision: _revision, driverPhotoCleanupAt: _cleanup, goodsPaymentMode: _mode, driverCollectedAmount: _collected, customerKey: _customerKey, shopCallAt: _callAt, ...publicOrder } = order;
    return {
        ...publicOrder,
        ...(0, uploads_service_1.driverProofView)(order),
        ...(0, orderPayment_1.buildOrderPaymentView)(order),
        ...(0, partialFulfilment_1.buildPartialFulfilmentView)(order),
        takenOff: (0, takenOff_1.takenOffView)(order),
        ...(0, addItems_1.buildAddItemsView)(order),
        // "Order for later": when a driver is called for it. Null once that time has come.
        driverCalledAt: (0, deliveryWindow_1.driverCalledAt)(order),
        // Delivery batching: non-null while the dispatcher is deliberately holding this packed order
        // to combine it (the customer's other shop isn't ready yet, or a Saver order waiting for a
        // partner) — so the shop sees "waiting to combine" rather than "no driver found".
        dispatchHold: (0, dispatch_service_1.getDispatchHold)(order.id),
    };
}
/**
 * withOrderView plus `driverAcceptedAt`: when the assigned driver said yes (null = no driver, or an
 * offer still waiting for an answer — see resolveDriverAcceptance). The Partner apps showed the
 * driver's name as soon as an offer went out; this is what lets them say "Waiting for X to accept"
 * instead (2026-12-10). Async (it reads the accept audit), so it lives beside withOrderView.
 */
async function withOrderViews(orders) {
    const [acceptance, unread, goods] = await Promise.all([
        (0, driver_orders_service_1.resolveDriverAcceptance)(orders),
        (0, order_chat_service_1.countUnreadChats)("SHOP", orders),
        (0, goods_payments_service_1.goodsPaymentViews)(orders),
    ]);
    return orders.map((order) => ({
        ...withOrderView(order),
        driverAcceptedAt: acceptance.get(order.id) ?? null,
        unreadMessages: unread.get(order.id) ?? 0,
        // The driver's payment for the goods; null = the flow from before.
        goodsPayment: goods.get(order.id) ?? null,
    }));
}
async function withFullOrderView(order) {
    return (await withOrderViews([order]))[0];
}
// The order's branchId isn't known until it's loaded (route params only carry the order id), so
// every action below that mutates/reads a single order first loads it and checks branch access
// against its *actual* branchId before doing anything else — see utils/branchAccess.ts's doc
// comment for the bug this closes (a branch-scoped STAFF/MANAGER could otherwise confirm/reject/
// cancel/deliver another branch's order just by knowing its id). No-op for SUPER_ADMIN and
// ALL-scope callers (assertBranchAccessOrThrow's own no-op cases).
async function assertCanAccessOrder(req, organizationId, orderId) {
    const order = await (0, sales_orders_service_1.getSalesOrderById)(organizationId, orderId);
    (0, branchAccess_1.assertBranchAccessOrThrow)(req.membership?.branchAccess, order.branchId);
    return order;
}
function replacementScope(req, organizationId) {
    const membership = req.membership;
    return (order) => !membership ||
        (order.organizationId === organizationId && (0, branchAccess_1.hasBranchAccess)(membership.branchAccess, order.branchId));
}
async function listSalesOrdersController(req, res) {
    const branchId = (0, branchAccess_1.resolveBranchFilter)(req.membership?.branchAccess, req.query.branchId);
    const data = await (0, sales_orders_service_1.listSalesOrders)(req.auth.activeOrganizationId, { ...req.query, branchId });
    const items = await withOrderViews(data.items);
    // Only while the shop still decides whether to take the order; each one costs three small counts.
    const histories = await Promise.all(data.items.map((order) => (order.status === "PENDING" ? (0, customer_trust_service_1.customerHistory)(order) : null)));
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Sales orders fetched successfully", {
        ...data,
        items: items.map((order, index) => ({ ...order, customerHistory: histories[index] })),
    });
}
async function blockCustomerController(req, res) {
    const order = await assertCanAccessOrder(req, req.auth.activeOrganizationId, req.params.id);
    await (0, customer_trust_service_1.blockCustomerOfOrder)(order, req.auth.userId, req.body.reason || null);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Customer blocked", { customerHistory: await (0, customer_trust_service_1.customerHistory)(order) });
}
async function createSalesOrderController(req, res) {
    (0, branchAccess_1.assertBranchAccessOrThrow)(req.membership?.branchAccess, req.body.branchId);
    const data = await (0, sales_orders_service_1.createSalesOrder)(req.auth.activeOrganizationId, req.auth.userId, req.body);
    return (0, ApiResponse_1.sendSuccess)(res, 201, "Sales order created successfully", await withFullOrderView(data));
}
async function getSalesOrderController(req, res) {
    const data = await assertCanAccessOrder(req, req.auth.activeOrganizationId, req.params.id);
    const replacement = await (0, sales_orders_service_1.getDriverReplacement)(prisma_1.prisma, data, replacementScope(req, req.auth.activeOrganizationId));
    const driverReplacement = replacement
        ? { expectedDriverId: data.assignedDriverId, expectedAssignedAt: data.assignedAt?.toISOString(), poolOnly: replacement.poolOnly }
        : null;
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Sales order fetched successfully", {
        ...await withFullOrderView(await (0, sales_orders_service_1.withStockLeft)(data)), driverReplacement, customerHistory: await (0, customer_trust_service_1.customerHistory)(data),
        /** The customer asked not to get these drivers again. */
        unwantedDriverIds: await (0, driver_ratings_service_1.avoidedDriverIds)(prisma_1.prisma, data.customerKey),
    });
}
async function updateSalesOrderController(req, res) {
    await assertCanAccessOrder(req, req.auth.activeOrganizationId, req.params.id);
    // A body-supplied branchId would move the order to a different branch — validate that target
    // too, not just where it currently lives.
    if (req.body.branchId) {
        (0, branchAccess_1.assertBranchAccessOrThrow)(req.membership?.branchAccess, req.body.branchId);
    }
    const data = await (0, sales_orders_service_1.updateSalesOrder)(req.auth.activeOrganizationId, req.params.id, req.auth.userId, req.body);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Sales order updated successfully", await withFullOrderView(data));
}
async function confirmSalesOrderController(req, res) {
    await assertCanAccessOrder(req, req.auth.activeOrganizationId, req.params.id);
    const data = await (0, sales_orders_service_1.confirmSalesOrder)(req.auth.activeOrganizationId, req.params.id, req.auth.userId);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Sales order confirmed successfully", await withFullOrderView(data));
}
async function rejectSalesOrderController(req, res) {
    await assertCanAccessOrder(req, req.auth.activeOrganizationId, req.params.id);
    const data = await (0, sales_orders_service_1.rejectSalesOrder)(req.auth.activeOrganizationId, req.params.id, req.auth.userId, req.body.rejectionReason);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Sales order rejected successfully", await withFullOrderView(data));
}
async function cancelSalesOrderController(req, res) {
    await assertCanAccessOrder(req, req.auth.activeOrganizationId, req.params.id);
    const data = await (0, sales_orders_service_1.cancelSalesOrder)(req.auth.activeOrganizationId, req.params.id, req.auth.userId);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Sales order cancelled successfully", await withFullOrderView(data));
}
async function deliverSalesOrderController(req, res) {
    await assertCanAccessOrder(req, req.auth.activeOrganizationId, req.params.id);
    const data = await (0, sales_orders_service_1.deliverSalesOrder)(req.auth.activeOrganizationId, req.params.id, req.auth.userId);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Sales order delivered successfully", await withFullOrderView(data));
}
async function markSalesOrderReadyController(req, res) {
    await assertCanAccessOrder(req, req.auth.activeOrganizationId, req.params.id);
    const data = await (0, sales_orders_service_1.markSalesOrderReady)(req.auth.activeOrganizationId, req.params.id, req.auth.userId, {
        mode: req.body?.dispatchMode,
        driverId: req.body?.driverId,
    });
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Sales order marked ready successfully", await withFullOrderView(data));
}
async function dispatchSalesOrderController(req, res) {
    await assertCanAccessOrder(req, req.auth.activeOrganizationId, req.params.id);
    const data = await (0, sales_orders_service_1.dispatchSalesOrder)(req.auth.activeOrganizationId, req.params.id, req.auth.userId, {
        mode: req.body.dispatchMode,
        driverId: req.body.driverId,
    });
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Driver dispatch updated", await withFullOrderView(data));
}
async function replaceSalesOrderDriverController(req, res) {
    const organizationId = req.auth.activeOrganizationId;
    await assertCanAccessOrder(req, organizationId, req.params.id);
    const order = await (0, sales_orders_service_1.replaceSalesOrderDriver)(organizationId, req.params.id, req.auth.userId, req.body, replacementScope(req, organizationId));
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Driver replacement requested", await withFullOrderView(order));
}
async function assignDriverToSalesOrderController(req, res) {
    await assertCanAccessOrder(req, req.auth.activeOrganizationId, req.params.id);
    const data = await (0, sales_orders_service_1.assignDriverToSalesOrder)(req.auth.activeOrganizationId, req.params.id, req.auth.userId, req.body.driverId);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Driver assigned successfully", await withFullOrderView(data));
}
async function proposePartialFulfilmentController(req, res) {
    await assertCanAccessOrder(req, req.auth.activeOrganizationId, req.params.id);
    const data = await (0, sales_orders_service_1.proposePartialFulfilment)(req.auth.activeOrganizationId, req.params.id, req.auth.userId, req.body);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Revised order sent to the customer for approval", await withFullOrderView(data));
}
async function takeOffItemsController(req, res) {
    await assertCanAccessOrder(req, req.auth.activeOrganizationId, req.params.id);
    const data = await (0, taken_off_service_1.takeOffItems)(req.auth.activeOrganizationId, req.params.id, req.auth.userId, req.body);
    return (0, ApiResponse_1.sendSuccess)(res, 200, data.externalOrderId ? "Order updated. The customer has been told" : "Order updated", await withFullOrderView(data));
}
async function moreTimeController(req, res) {
    const organizationId = req.auth.activeOrganizationId;
    await assertCanAccessOrder(req, organizationId, req.params.id);
    await (0, more_time_service_1.askForMoreTime)(organizationId, req.params.id, req.auth.userId, req.body.minutes);
    return sendOrder(res, "The customer knows the new time", { organizationId, orderId: req.params.id });
}
async function findReplacementsController(req, res) {
    await assertCanAccessOrder(req, req.auth.activeOrganizationId, req.params.id);
    const { search } = req.query;
    const items = await (0, replacements_service_1.findReplacements)(req.auth.activeOrganizationId, req.params.id, req.params.itemId, search);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Replacements fetched", { items });
}
async function pricePhotoItemsController(req, res) {
    await assertCanAccessOrder(req, req.auth.activeOrganizationId, req.params.id);
    const data = await (0, photo_items_service_1.pricePhotoItems)(req.auth.activeOrganizationId, req.params.id, req.auth.userId, req.body);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Prices sent to the customer", await withFullOrderView(data));
}
async function goodsActor(req) {
    const organizationId = req.auth.activeOrganizationId;
    await assertCanAccessOrder(req, organizationId, req.params.id);
    return { organizationId, orderId: req.params.id, userId: req.auth.userId };
}
async function sendOrder(res, message, actor) {
    return (0, ApiResponse_1.sendSuccess)(res, 200, message, await withFullOrderView(await (0, sales_orders_service_1.getSalesOrderById)(actor.organizationId, actor.orderId)));
}
async function answerGoodsPaymentController(req, res) {
    const actor = await goodsActor(req);
    await (0, goods_payments_service_1.answerGoodsPayment)(actor, req.body);
    return sendOrder(res, "Answer recorded", actor);
}
async function giveGoodsRefundController(req, res) {
    const actor = await goodsActor(req);
    await (0, goods_payments_service_1.giveRefund)(actor, req.body);
    return sendOrder(res, "Refund recorded", actor);
}
async function allowPayAfterDeliveryController(req, res) {
    const actor = await goodsActor(req);
    await (0, goods_payments_service_1.allowPayAfterDelivery)(actor);
    return sendOrder(res, "The driver pays after delivery", actor);
}
