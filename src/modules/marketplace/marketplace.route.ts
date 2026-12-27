import { Router } from "express";
import type { z } from "zod";

import { requireInternalServiceAuth } from "../../middlewares/internalService.middleware";
import { validateRequest } from "../../middlewares/validate.middleware";
import { sendPushToAdmins } from "../../services/push-notification.service";
import { asyncHandler } from "../../utils/asyncHandler";
import {
  changeAddedItemsController,
  cancelBridgedSalesOrderController,
  checkMarketplaceAvailabilityController,
  createBridgedSalesOrderController,
  getBranchActiveOrderCountController,
  getMarketplaceCatalogProductController,
  getSalesOrderByExternalIdController,
  listMarketplaceBrandsController,
  listMarketplaceCatalogController,
  listMarketplaceCategoriesController,
  listMarketplaceOrganizationsController,
  respondToPartialFulfilmentController,
  respondToPhotoItemsController,
  receiveOrderFeedbackController,
  updateDeliveryDetailsController,
  searchMarketplaceController,
  listingDecisionController,
  sendShopOpenReminderController,
} from "./marketplace.controller";
import {
  addItemsSchema,
  cancelBridgedSalesOrderBodySchema,
  createBridgedSalesOrderSchema,
  deliveryDetailsSchema,
  orderFeedbackSchema,
  externalOrderIdParamSchema,
  marketplaceAvailabilitySchema,
  marketplaceCatalogQuerySchema,
  marketplaceOrganizationsQuerySchema,
  marketplaceScopedQuerySchema,
  marketplaceSearchSchema,
  organizationBranchParamSchema,
  organizationParamSchema,
  adminAlertBodySchema,
  listingDecisionBodySchema,
  shopOpenReminderBodySchema,
  organizationExternalOrderIdParamSchema,
  partialFulfilmentResponseSchema,
  photoItemsResponseSchema,
} from "./marketplace.validation";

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

import { sendSuccess } from "../../utils/ApiResponse";
import { noticesForCustomers } from "../notices/notices.service";
import { customerFeedbackRouter } from "../app-feedback/app-feedback.route";
import { createOrderChatRouter } from "../order-chat/order-chat.route";
import { createOrderHelpRouter } from "../order-help/order-help.route";

export const marketplaceRouter = Router();

marketplaceRouter.use(requireInternalServiceAuth);

marketplaceRouter.get(
  "/organizations",
  validateRequest({ query: marketplaceOrganizationsQuerySchema }),
  asyncHandler(listMarketplaceOrganizationsController),
);

marketplaceRouter.get("/notices", asyncHandler(async (_req, res) => sendSuccess(res, 200, "Notices fetched", { items: await noticesForCustomers() })));

marketplaceRouter.post(
  "/search",
  validateRequest({ body: marketplaceSearchSchema }),
  asyncHandler(searchMarketplaceController),
);

marketplaceRouter.get(
  "/organizations/:organizationId/catalog",
  validateRequest({ query: marketplaceCatalogQuerySchema }),
  asyncHandler(listMarketplaceCatalogController),
);

marketplaceRouter.get(
  "/organizations/:organizationId/catalog/:productId",
  validateRequest({ query: marketplaceScopedQuerySchema }),
  asyncHandler(getMarketplaceCatalogProductController),
);

marketplaceRouter.post(
  "/organizations/:organizationId/availability-check",
  validateRequest({ body: marketplaceAvailabilitySchema }),
  asyncHandler(checkMarketplaceAvailabilityController),
);

marketplaceRouter.get(
  "/organizations/:organizationId/categories",
  validateRequest({ query: marketplaceScopedQuerySchema }),
  asyncHandler(listMarketplaceCategoriesController),
);

marketplaceRouter.get(
  "/organizations/:organizationId/brands",
  validateRequest({ query: marketplaceScopedQuerySchema }),
  asyncHandler(listMarketplaceBrandsController),
);

marketplaceRouter.post(
  "/organizations/:organizationId/sales-orders",
  validateRequest({ body: createBridgedSalesOrderSchema }),
  asyncHandler(createBridgedSalesOrderController),
);

marketplaceRouter.get(
  "/sales-orders/by-external/:externalOrderId",
  validateRequest({ params: externalOrderIdParamSchema }),
  asyncHandler(getSalesOrderByExternalIdController),
);

// Cancel path is nested under /organizations/:organizationId (unlike the read-by-external
// endpoint above) so the caller confirms which org it expects the order to belong to —
// cancelBridgedSalesOrder 404s if the externalOrderId resolves to a different organization.
marketplaceRouter.patch(
  "/organizations/:organizationId/sales-orders/by-external/:externalOrderId/cancel",
  validateRequest({ params: organizationExternalOrderIdParamSchema, body: cancelBridgedSalesOrderBodySchema }),
  asyncHandler(cancelBridgedSalesOrderController),
);

marketplaceRouter.get(
  "/organizations/:organizationId/branches/:branchId/active-order-count",
  validateRequest({ params: organizationBranchParamSchema }),
  asyncHandler(getBranchActiveOrderCountController),
);

// The customer's answer to a shop's partial-fulfilment proposal ("the shop can only supply 3 of
// your 5 items — approve?"). Org-scoped in the path for the same reason as the cancel route
// above. Accepting applies the reduced item set AND confirms the order (moving stock for the
// final quantities only); declining cancels it. Idempotent — see respondToPartialFulfilment.
marketplaceRouter.post(
  "/organizations/:organizationId/sales-orders/by-external/:externalOrderId/partial-response",
  validateRequest({ params: organizationExternalOrderIdParamSchema, body: partialFulfilmentResponseSchema }),
  asyncHandler(respondToPartialFulfilmentController),
);

marketplaceRouter.patch(
  "/organizations/:organizationId/sales-orders/by-external/:externalOrderId/delivery-details",
  validateRequest({ params: organizationExternalOrderIdParamSchema, body: deliveryDetailsSchema }),
  asyncHandler(updateDeliveryDetailsController),
);

marketplaceRouter.post(
  "/organizations/:organizationId/sales-orders/by-external/:externalOrderId/feedback",
  validateRequest({ params: organizationExternalOrderIdParamSchema, body: orderFeedbackSchema }),
  asyncHandler(receiveOrderFeedbackController),
);

// The customer's answer to the shop's prices for their photo items.
marketplaceRouter.post(
  "/organizations/:organizationId/sales-orders/by-external/:externalOrderId/photo-items/respond",
  validateRequest({ params: organizationExternalOrderIdParamSchema, body: photoItemsResponseSchema }),
  asyncHandler(respondToPhotoItemsController),
);

// The customer adding forgotten items right after checkout: start (the shop waits), add, or cancel.
marketplaceRouter.post(
  "/organizations/:organizationId/sales-orders/by-external/:externalOrderId/add-items",
  validateRequest({ params: organizationExternalOrderIdParamSchema, body: addItemsSchema }),
  asyncHandler(changeAddedItemsController),
);

// Daily nudge to this org's staff to confirm the shop is open today. NearCart runs the sweep
// (it owns the flag and can find unconfirmed shops in one query) and calls here because the
// staff device tokens live in this database. No body — the copy is fixed in the service so this
// can't be used to push arbitrary text to a shop.
// NearCart has checked that the order is this customer's before it calls.
marketplaceRouter.use(
  "/organizations/:organizationId/sales-orders/by-external/:externalOrderId/chats",
  createOrderChatRouter((req) => ({
    side: "CUSTOMER",
    organizationId: req.params.organizationId!,
    externalOrderId: req.params.externalOrderId!,
  })),
);

marketplaceRouter.use(
  "/organizations/:organizationId/sales-orders/by-external/:externalOrderId/help",
  createOrderHelpRouter((req) => ({
    organizationId: req.params.organizationId!,
    externalOrderId: req.params.externalOrderId!,
  })),
);

// What customers say about the app itself.
marketplaceRouter.use("/feedback", customerFeedbackRouter);

// Something in NearCart that its admins should look at.
marketplaceRouter.post(
  "/admin-alerts",
  validateRequest({ body: adminAlertBodySchema }),
  asyncHandler(async (req, res) => {
    const { type, title, body, data } = req.body as z.infer<typeof adminAlertBodySchema>;
    await sendPushToAdmins({ title, body, data: { ...data, type } });
    return sendSuccess(res, 201, "Admins told", { ok: true });
  }),
);

marketplaceRouter.post(
  "/organizations/:organizationId/listing-decision",
  validateRequest({ params: organizationParamSchema, body: listingDecisionBodySchema }),
  asyncHandler(listingDecisionController),
);

marketplaceRouter.post(
  "/organizations/:organizationId/shop-open-reminder",
  validateRequest({ params: organizationParamSchema, body: shopOpenReminderBodySchema }),
  asyncHandler(sendShopOpenReminderController),
);
