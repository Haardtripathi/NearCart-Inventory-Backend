"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.marketplaceRouter = void 0;
const express_1 = require("express");
const internalService_middleware_1 = require("../../middlewares/internalService.middleware");
const validate_middleware_1 = require("../../middlewares/validate.middleware");
const push_notification_service_1 = require("../../services/push-notification.service");
const asyncHandler_1 = require("../../utils/asyncHandler");
const marketplace_controller_1 = require("./marketplace.controller");
const marketplace_validation_1 = require("./marketplace.validation");
// NOTE on the write-back contract (§3 of the phase-1 backend track): this router implements
// POST /organizations/:organizationId/sales-orders and GET /sales-orders/by-external/:externalOrderId
// exactly as documented (paths are relative to this router's /internal/marketplace mount, matching
// every other endpoint below). One judgment call not spelled out in the contract: `externalOrderId`
// is enforced unique GLOBALLY (Prisma `@unique`, not scoped per organization) since it is NearCart's
// own Order.id, which is already globally unique — so GET /sales-orders/by-external/:externalOrderId
// intentionally takes no organizationId. If NearCart's other agent assumed org-scoped lookup, this
// is the point to reconcile. See marketplace.service.ts createBridgedSalesOrder/getSalesOrderByExternalId
// for the rest of the implementation notes (customer find-or-create by phone, structured delivery
// address on SalesOrder.deliveryAddress). The two endpoints below it (cancel, active-order-count)
// ARE org-scoped in their path, unlike the read-by-external endpoint above — see each route's own
// comment for why.
const ApiResponse_1 = require("../../utils/ApiResponse");
const notices_service_1 = require("../notices/notices.service");
const app_feedback_route_1 = require("../app-feedback/app-feedback.route");
const order_chat_route_1 = require("../order-chat/order-chat.route");
const order_help_route_1 = require("../order-help/order-help.route");
exports.marketplaceRouter = (0, express_1.Router)();
exports.marketplaceRouter.use(internalService_middleware_1.requireInternalServiceAuth);
exports.marketplaceRouter.get("/organizations", (0, validate_middleware_1.validateRequest)({ query: marketplace_validation_1.marketplaceOrganizationsQuerySchema }), (0, asyncHandler_1.asyncHandler)(marketplace_controller_1.listMarketplaceOrganizationsController));
exports.marketplaceRouter.get("/notices", (0, asyncHandler_1.asyncHandler)(async (_req, res) => (0, ApiResponse_1.sendSuccess)(res, 200, "Notices fetched", { items: await (0, notices_service_1.noticesForCustomers)() })));
exports.marketplaceRouter.post("/search", (0, validate_middleware_1.validateRequest)({ body: marketplace_validation_1.marketplaceSearchSchema }), (0, asyncHandler_1.asyncHandler)(marketplace_controller_1.searchMarketplaceController));
exports.marketplaceRouter.get("/organizations/:organizationId/catalog", (0, validate_middleware_1.validateRequest)({ query: marketplace_validation_1.marketplaceCatalogQuerySchema }), (0, asyncHandler_1.asyncHandler)(marketplace_controller_1.listMarketplaceCatalogController));
exports.marketplaceRouter.get("/organizations/:organizationId/catalog/:productId", (0, validate_middleware_1.validateRequest)({ query: marketplace_validation_1.marketplaceScopedQuerySchema }), (0, asyncHandler_1.asyncHandler)(marketplace_controller_1.getMarketplaceCatalogProductController));
exports.marketplaceRouter.post("/organizations/:organizationId/availability-check", (0, validate_middleware_1.validateRequest)({ body: marketplace_validation_1.marketplaceAvailabilitySchema }), (0, asyncHandler_1.asyncHandler)(marketplace_controller_1.checkMarketplaceAvailabilityController));
exports.marketplaceRouter.get("/organizations/:organizationId/categories", (0, validate_middleware_1.validateRequest)({ query: marketplace_validation_1.marketplaceScopedQuerySchema }), (0, asyncHandler_1.asyncHandler)(marketplace_controller_1.listMarketplaceCategoriesController));
exports.marketplaceRouter.get("/organizations/:organizationId/brands", (0, validate_middleware_1.validateRequest)({ query: marketplace_validation_1.marketplaceScopedQuerySchema }), (0, asyncHandler_1.asyncHandler)(marketplace_controller_1.listMarketplaceBrandsController));
exports.marketplaceRouter.post("/organizations/:organizationId/sales-orders", (0, validate_middleware_1.validateRequest)({ body: marketplace_validation_1.createBridgedSalesOrderSchema }), (0, asyncHandler_1.asyncHandler)(marketplace_controller_1.createBridgedSalesOrderController));
exports.marketplaceRouter.get("/sales-orders/by-external/:externalOrderId", (0, validate_middleware_1.validateRequest)({ params: marketplace_validation_1.externalOrderIdParamSchema }), (0, asyncHandler_1.asyncHandler)(marketplace_controller_1.getSalesOrderByExternalIdController));
// Cancel path is nested under /organizations/:organizationId (unlike the read-by-external
// endpoint above) so the caller confirms which org it expects the order to belong to —
// cancelBridgedSalesOrder 404s if the externalOrderId resolves to a different organization.
exports.marketplaceRouter.patch("/organizations/:organizationId/sales-orders/by-external/:externalOrderId/cancel", (0, validate_middleware_1.validateRequest)({ params: marketplace_validation_1.organizationExternalOrderIdParamSchema, body: marketplace_validation_1.cancelBridgedSalesOrderBodySchema }), (0, asyncHandler_1.asyncHandler)(marketplace_controller_1.cancelBridgedSalesOrderController));
exports.marketplaceRouter.get("/organizations/:organizationId/branches/:branchId/active-order-count", (0, validate_middleware_1.validateRequest)({ params: marketplace_validation_1.organizationBranchParamSchema }), (0, asyncHandler_1.asyncHandler)(marketplace_controller_1.getBranchActiveOrderCountController));
// The customer's answer to a shop's partial-fulfilment proposal ("the shop can only supply 3 of
// your 5 items — approve?"). Org-scoped in the path for the same reason as the cancel route
// above. Accepting applies the reduced item set AND confirms the order (moving stock for the
// final quantities only); declining cancels it. Idempotent — see respondToPartialFulfilment.
exports.marketplaceRouter.post("/organizations/:organizationId/sales-orders/by-external/:externalOrderId/partial-response", (0, validate_middleware_1.validateRequest)({ params: marketplace_validation_1.organizationExternalOrderIdParamSchema, body: marketplace_validation_1.partialFulfilmentResponseSchema }), (0, asyncHandler_1.asyncHandler)(marketplace_controller_1.respondToPartialFulfilmentController));
exports.marketplaceRouter.patch("/organizations/:organizationId/sales-orders/by-external/:externalOrderId/delivery-details", (0, validate_middleware_1.validateRequest)({ params: marketplace_validation_1.organizationExternalOrderIdParamSchema, body: marketplace_validation_1.deliveryDetailsSchema }), (0, asyncHandler_1.asyncHandler)(marketplace_controller_1.updateDeliveryDetailsController));
exports.marketplaceRouter.post("/organizations/:organizationId/sales-orders/by-external/:externalOrderId/feedback", (0, validate_middleware_1.validateRequest)({ params: marketplace_validation_1.organizationExternalOrderIdParamSchema, body: marketplace_validation_1.orderFeedbackSchema }), (0, asyncHandler_1.asyncHandler)(marketplace_controller_1.receiveOrderFeedbackController));
// The customer's answer to the shop's prices for their photo items.
exports.marketplaceRouter.post("/organizations/:organizationId/sales-orders/by-external/:externalOrderId/photo-items/respond", (0, validate_middleware_1.validateRequest)({ params: marketplace_validation_1.organizationExternalOrderIdParamSchema, body: marketplace_validation_1.photoItemsResponseSchema }), (0, asyncHandler_1.asyncHandler)(marketplace_controller_1.respondToPhotoItemsController));
// The customer adding forgotten items right after checkout: start (the shop waits), add, or cancel.
exports.marketplaceRouter.post("/organizations/:organizationId/sales-orders/by-external/:externalOrderId/add-items", (0, validate_middleware_1.validateRequest)({ params: marketplace_validation_1.organizationExternalOrderIdParamSchema, body: marketplace_validation_1.addItemsSchema }), (0, asyncHandler_1.asyncHandler)(marketplace_controller_1.changeAddedItemsController));
// Daily nudge to this org's staff to confirm the shop is open today. NearCart runs the sweep
// (it owns the flag and can find unconfirmed shops in one query) and calls here because the
// staff device tokens live in this database. No body — the copy is fixed in the service so this
// can't be used to push arbitrary text to a shop.
// NearCart has checked that the order is this customer's before it calls.
exports.marketplaceRouter.use("/organizations/:organizationId/sales-orders/by-external/:externalOrderId/chats", (0, order_chat_route_1.createOrderChatRouter)((req) => ({
    side: "CUSTOMER",
    organizationId: req.params.organizationId,
    externalOrderId: req.params.externalOrderId,
})));
exports.marketplaceRouter.use("/organizations/:organizationId/sales-orders/by-external/:externalOrderId/help", (0, order_help_route_1.createOrderHelpRouter)((req) => ({
    organizationId: req.params.organizationId,
    externalOrderId: req.params.externalOrderId,
})));
// What customers say about the app itself.
exports.marketplaceRouter.use("/feedback", app_feedback_route_1.customerFeedbackRouter);
// Something in NearCart that its admins should look at.
exports.marketplaceRouter.post("/admin-alerts", (0, validate_middleware_1.validateRequest)({ body: marketplace_validation_1.adminAlertBodySchema }), (0, asyncHandler_1.asyncHandler)(async (req, res) => {
    const { type, title, body, data } = req.body;
    await (0, push_notification_service_1.sendPushToAdmins)({ title, body, data: { ...data, type } });
    return (0, ApiResponse_1.sendSuccess)(res, 201, "Admins told", { ok: true });
}));
exports.marketplaceRouter.post("/organizations/:organizationId/listing-decision", (0, validate_middleware_1.validateRequest)({ params: marketplace_validation_1.organizationParamSchema, body: marketplace_validation_1.listingDecisionBodySchema }), (0, asyncHandler_1.asyncHandler)(marketplace_controller_1.listingDecisionController));
exports.marketplaceRouter.post("/organizations/:organizationId/shop-open-reminder", (0, validate_middleware_1.validateRequest)({ params: marketplace_validation_1.organizationParamSchema, body: marketplace_validation_1.shopOpenReminderBodySchema }), (0, asyncHandler_1.asyncHandler)(marketplace_controller_1.sendShopOpenReminderController));
