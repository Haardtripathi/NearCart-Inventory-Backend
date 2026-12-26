"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.salesOrdersRouter = void 0;
const express_1 = require("express");
const roles_1 = require("../../constants/roles");
const auth_middleware_1 = require("../../middlewares/auth.middleware");
const org_middleware_1 = require("../../middlewares/org.middleware");
const validate_middleware_1 = require("../../middlewares/validate.middleware");
const asyncHandler_1 = require("../../utils/asyncHandler");
const sales_orders_controller_1 = require("./sales-orders.controller");
const sales_orders_validation_1 = require("./sales-orders.validation");
const goods_payments_validation_1 = require("../goods-payments/goods-payments.validation");
const order_chat_route_1 = require("../order-chat/order-chat.route");
exports.salesOrdersRouter = (0, express_1.Router)();
exports.salesOrdersRouter.use(auth_middleware_1.authenticate, org_middleware_1.requireOrganizationContext);
exports.salesOrdersRouter.get("/", (0, auth_middleware_1.requireRoles)(...roles_1.READ_WRITE_STAFF_ROLES), (0, validate_middleware_1.validateRequest)({ query: sales_orders_validation_1.salesOrderQuerySchema }), (0, asyncHandler_1.asyncHandler)(sales_orders_controller_1.listSalesOrdersController));
exports.salesOrdersRouter.post("/", (0, auth_middleware_1.requireRoles)(...roles_1.READ_WRITE_STAFF_ROLES), (0, validate_middleware_1.validateRequest)({ body: sales_orders_validation_1.createSalesOrderSchema }), (0, asyncHandler_1.asyncHandler)(sales_orders_controller_1.createSalesOrderController));
exports.salesOrdersRouter.use("/:id/chats", (0, auth_middleware_1.requireRoles)(...roles_1.READ_WRITE_STAFF_ROLES), (0, order_chat_route_1.createOrderChatRouter)((req) => ({
    side: "SHOP",
    organizationId: req.auth.activeOrganizationId,
    orderId: req.params.id,
    userId: req.auth.userId,
    branchAccess: req.membership?.branchAccess,
})));
exports.salesOrdersRouter.get("/:id", (0, auth_middleware_1.requireRoles)(...roles_1.READ_WRITE_STAFF_ROLES), (0, asyncHandler_1.asyncHandler)(sales_orders_controller_1.getSalesOrderController));
exports.salesOrdersRouter.patch("/:id", (0, auth_middleware_1.requireRoles)(...roles_1.READ_WRITE_STAFF_ROLES), (0, validate_middleware_1.validateRequest)({ body: sales_orders_validation_1.updateSalesOrderSchema }), (0, asyncHandler_1.asyncHandler)(sales_orders_controller_1.updateSalesOrderController));
exports.salesOrdersRouter.post("/:id/confirm", (0, auth_middleware_1.requireRoles)(...roles_1.MANAGER_ROLES), (0, asyncHandler_1.asyncHandler)(sales_orders_controller_1.confirmSalesOrderController));
// Shop-side partial fulfilment: "I can only supply 3 of the 5 things they ordered". Same
// MANAGER_ROLES gate and same branch-access check as confirm/reject, because it is the third
// option in that same decision — and deliberately only available BEFORE confirming. Writes
// nothing but the proposal itself: no stock moves and no item row changes until the customer
// accepts (see sales-orders.service.ts).
exports.salesOrdersRouter.post("/:id/propose-partial", (0, auth_middleware_1.requireRoles)(...roles_1.MANAGER_ROLES), (0, validate_middleware_1.validateRequest)({ body: sales_orders_validation_1.proposePartialFulfilmentSchema }), (0, asyncHandler_1.asyncHandler)(sales_orders_controller_1.proposePartialFulfilmentController));
// The same after accepting, up to pickup: the order gets smaller at once (see utils/takenOff.ts).
// Whoever packs finds out, so this is not a manager's call.
exports.salesOrdersRouter.post("/:id/take-off", (0, auth_middleware_1.requireRoles)(...roles_1.READ_WRITE_STAFF_ROLES), (0, validate_middleware_1.validateRequest)({ body: sales_orders_validation_1.takeOffItemsSchema }), (0, asyncHandler_1.asyncHandler)(sales_orders_controller_1.takeOffItemsController));
// A rush at the counter: whoever packs may say so.
exports.salesOrdersRouter.post("/:id/more-time", (0, auth_middleware_1.requireRoles)(...roles_1.READ_WRITE_STAFF_ROLES), (0, validate_middleware_1.validateRequest)({ body: sales_orders_validation_1.moreTimeSchema }), (0, asyncHandler_1.asyncHandler)(sales_orders_controller_1.moreTimeController));
// What the shop can offer for an item it is short of: like it and in stock, or found by name.
exports.salesOrdersRouter.get("/:id/items/:itemId/replacements", (0, auth_middleware_1.requireRoles)(...roles_1.MANAGER_ROLES), (0, validate_middleware_1.validateRequest)({ query: sales_orders_validation_1.replacementSearchSchema }), (0, asyncHandler_1.asyncHandler)(sales_orders_controller_1.findReplacementsController));
exports.salesOrdersRouter.post("/:id/photo-items/price", (0, auth_middleware_1.requireRoles)(...roles_1.MANAGER_ROLES), (0, validate_middleware_1.validateRequest)({ body: sales_orders_validation_1.pricePhotoItemsSchema }), (0, asyncHandler_1.asyncHandler)(sales_orders_controller_1.pricePhotoItemsController));
exports.salesOrdersRouter.post("/:id/reject", (0, auth_middleware_1.requireRoles)(...roles_1.MANAGER_ROLES), (0, validate_middleware_1.validateRequest)({ body: sales_orders_validation_1.rejectSalesOrderSchema }), (0, asyncHandler_1.asyncHandler)(sales_orders_controller_1.rejectSalesOrderController));
exports.salesOrdersRouter.post("/:id/cancel", (0, auth_middleware_1.requireRoles)(...roles_1.MANAGER_ROLES), (0, asyncHandler_1.asyncHandler)(sales_orders_controller_1.cancelSalesOrderController));
exports.salesOrdersRouter.post("/:id/deliver", (0, auth_middleware_1.requireRoles)(...roles_1.MANAGER_ROLES), (0, asyncHandler_1.asyncHandler)(sales_orders_controller_1.deliverSalesOrderController));
exports.salesOrdersRouter.patch("/:id/mark-ready", (0, auth_middleware_1.requireRoles)(...roles_1.MANAGER_ROLES), (0, validate_middleware_1.validateRequest)({ body: sales_orders_validation_1.markReadySchema }), (0, asyncHandler_1.asyncHandler)(sales_orders_controller_1.markSalesOrderReadyController));
// Re-pick a driver for a packed order that has none (own driver declined, or switch to NearCart).
exports.salesOrdersRouter.post("/:id/block-customer", (0, auth_middleware_1.requireRoles)(...roles_1.MANAGER_ROLES), (0, validate_middleware_1.validateRequest)({ body: sales_orders_validation_1.blockCustomerSchema }), (0, asyncHandler_1.asyncHandler)(sales_orders_controller_1.blockCustomerController));
exports.salesOrdersRouter.post("/:id/dispatch", (0, auth_middleware_1.requireRoles)(...roles_1.MANAGER_ROLES), (0, validate_middleware_1.validateRequest)({ body: sales_orders_validation_1.dispatchSalesOrderSchema }), (0, asyncHandler_1.asyncHandler)(sales_orders_controller_1.dispatchSalesOrderController));
exports.salesOrdersRouter.post("/:id/assign-driver", (0, auth_middleware_1.requireRoles)(...roles_1.MANAGER_ROLES), (0, validate_middleware_1.validateRequest)({ body: sales_orders_validation_1.assignDriverSchema }), (0, asyncHandler_1.asyncHandler)(sales_orders_controller_1.assignDriverToSalesOrderController));
exports.salesOrdersRouter.post("/:id/replace-driver", (0, auth_middleware_1.requireRoles)(...roles_1.MANAGER_ROLES), (0, validate_middleware_1.validateRequest)({ body: sales_orders_validation_1.replaceSalesOrderDriverSchema }), (0, asyncHandler_1.asyncHandler)(sales_orders_controller_1.replaceSalesOrderDriverController));
// Money between the shop and the driver who collects the goods (modules/goods-payments). Whoever is
// at the counter can say whether it came; giving money back or waiting for it is a manager's call.
exports.salesOrdersRouter.post("/:id/goods-payment/answer", (0, auth_middleware_1.requireRoles)(...roles_1.READ_WRITE_STAFF_ROLES), (0, validate_middleware_1.validateRequest)({ body: goods_payments_validation_1.goodsAnswerSchema }), (0, asyncHandler_1.asyncHandler)(sales_orders_controller_1.answerGoodsPaymentController));
exports.salesOrdersRouter.post("/:id/goods-payment/refund-given", (0, auth_middleware_1.requireRoles)(...roles_1.MANAGER_ROLES), (0, validate_middleware_1.validateRequest)({ body: goods_payments_validation_1.refundGivenSchema }), (0, asyncHandler_1.asyncHandler)(sales_orders_controller_1.giveGoodsRefundController));
exports.salesOrdersRouter.post("/:id/goods-payment/allow-after-delivery", (0, auth_middleware_1.requireRoles)(...roles_1.MANAGER_ROLES), (0, asyncHandler_1.asyncHandler)(sales_orders_controller_1.allowPayAfterDeliveryController));
