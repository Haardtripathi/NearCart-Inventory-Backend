import { Router } from "express";

import { MANAGER_ROLES, READ_WRITE_STAFF_ROLES } from "../../constants/roles";
import { authenticate, requireRoles } from "../../middlewares/auth.middleware";
import { requireOrganizationContext } from "../../middlewares/org.middleware";
import { validateRequest } from "../../middlewares/validate.middleware";
import { asyncHandler } from "../../utils/asyncHandler";
import {
  allowPayAfterDeliveryController,
  answerGoodsPaymentController,
  assignDriverToSalesOrderController,
  cancelSalesOrderController,
  confirmSalesOrderController,
  blockCustomerController,
  createSalesOrderController,
  deliverSalesOrderController,
  getSalesOrderController,
  giveGoodsRefundController,
  listSalesOrdersController,
  dispatchSalesOrderController,
  markSalesOrderReadyController,
  findReplacementsController,
  proposePartialFulfilmentController,
  pricePhotoItemsController,
  rejectSalesOrderController,
  replaceSalesOrderDriverController,
  moreTimeController,
  takeOffItemsController,
  updateSalesOrderController,
} from "./sales-orders.controller";
import {
  assignDriverSchema,
  blockCustomerSchema,
  dispatchSalesOrderSchema,
  markReadySchema,
  createSalesOrderSchema,
  proposePartialFulfilmentSchema,
  replacementSearchSchema,
  moreTimeSchema,
  takeOffItemsSchema,
  pricePhotoItemsSchema,
  rejectSalesOrderSchema,
  replaceSalesOrderDriverSchema,
  salesOrderQuerySchema,
  updateSalesOrderSchema,
} from "./sales-orders.validation";

import { goodsAnswerSchema, refundGivenSchema } from "../goods-payments/goods-payments.validation";
import { createOrderChatRouter } from "../order-chat/order-chat.route";

export const salesOrdersRouter = Router();

salesOrdersRouter.use(authenticate, requireOrganizationContext);

salesOrdersRouter.get("/", requireRoles(...READ_WRITE_STAFF_ROLES), validateRequest({ query: salesOrderQuerySchema }), asyncHandler(listSalesOrdersController));
salesOrdersRouter.post("/", requireRoles(...READ_WRITE_STAFF_ROLES), validateRequest({ body: createSalesOrderSchema }), asyncHandler(createSalesOrderController));
salesOrdersRouter.use(
  "/:id/chats",
  requireRoles(...READ_WRITE_STAFF_ROLES),
  createOrderChatRouter((req) => ({
    side: "SHOP",
    organizationId: req.auth!.activeOrganizationId!,
    orderId: req.params.id!,
    userId: req.auth!.userId,
    branchAccess: req.membership?.branchAccess,
  })),
);
salesOrdersRouter.get("/:id", requireRoles(...READ_WRITE_STAFF_ROLES), asyncHandler(getSalesOrderController));
salesOrdersRouter.patch("/:id", requireRoles(...READ_WRITE_STAFF_ROLES), validateRequest({ body: updateSalesOrderSchema }), asyncHandler(updateSalesOrderController));
salesOrdersRouter.post("/:id/confirm", requireRoles(...MANAGER_ROLES), asyncHandler(confirmSalesOrderController));
// Shop-side partial fulfilment: "I can only supply 3 of the 5 things they ordered". Same
// MANAGER_ROLES gate and same branch-access check as confirm/reject, because it is the third
// option in that same decision — and deliberately only available BEFORE confirming. Writes
// nothing but the proposal itself: no stock moves and no item row changes until the customer
// accepts (see sales-orders.service.ts).
salesOrdersRouter.post(
  "/:id/propose-partial",
  requireRoles(...MANAGER_ROLES),
  validateRequest({ body: proposePartialFulfilmentSchema }),
  asyncHandler(proposePartialFulfilmentController),
);
// The same after accepting, up to pickup: the order gets smaller at once (see utils/takenOff.ts).
// Whoever packs finds out, so this is not a manager's call.
salesOrdersRouter.post(
  "/:id/take-off",
  requireRoles(...READ_WRITE_STAFF_ROLES),
  validateRequest({ body: takeOffItemsSchema }),
  asyncHandler(takeOffItemsController),
);
// A rush at the counter: whoever packs may say so.
salesOrdersRouter.post("/:id/more-time", requireRoles(...READ_WRITE_STAFF_ROLES), validateRequest({ body: moreTimeSchema }), asyncHandler(moreTimeController));
// What the shop can offer for an item it is short of: like it and in stock, or found by name.
salesOrdersRouter.get(
  "/:id/items/:itemId/replacements",
  requireRoles(...MANAGER_ROLES),
  validateRequest({ query: replacementSearchSchema }),
  asyncHandler(findReplacementsController),
);
salesOrdersRouter.post(
  "/:id/photo-items/price",
  requireRoles(...MANAGER_ROLES),
  validateRequest({ body: pricePhotoItemsSchema }),
  asyncHandler(pricePhotoItemsController),
);
salesOrdersRouter.post("/:id/reject", requireRoles(...MANAGER_ROLES), validateRequest({ body: rejectSalesOrderSchema }), asyncHandler(rejectSalesOrderController));
salesOrdersRouter.post("/:id/cancel", requireRoles(...MANAGER_ROLES), asyncHandler(cancelSalesOrderController));
salesOrdersRouter.post("/:id/deliver", requireRoles(...MANAGER_ROLES), asyncHandler(deliverSalesOrderController));
salesOrdersRouter.patch(
  "/:id/mark-ready",
  requireRoles(...MANAGER_ROLES),
  validateRequest({ body: markReadySchema }),
  asyncHandler(markSalesOrderReadyController),
);
// Re-pick a driver for a packed order that has none (own driver declined, or switch to NearCart).
salesOrdersRouter.post(
  "/:id/block-customer",
  requireRoles(...MANAGER_ROLES),
  validateRequest({ body: blockCustomerSchema }),
  asyncHandler(blockCustomerController),
);
salesOrdersRouter.post(
  "/:id/dispatch",
  requireRoles(...MANAGER_ROLES),
  validateRequest({ body: dispatchSalesOrderSchema }),
  asyncHandler(dispatchSalesOrderController),
);
salesOrdersRouter.post(
  "/:id/assign-driver",
  requireRoles(...MANAGER_ROLES),
  validateRequest({ body: assignDriverSchema }),
  asyncHandler(assignDriverToSalesOrderController),
);
salesOrdersRouter.post(
  "/:id/replace-driver",
  requireRoles(...MANAGER_ROLES),
  validateRequest({ body: replaceSalesOrderDriverSchema }),
  asyncHandler(replaceSalesOrderDriverController),
);
// Money between the shop and the driver who collects the goods (modules/goods-payments). Whoever is
// at the counter can say whether it came; giving money back or waiting for it is a manager's call.
salesOrdersRouter.post(
  "/:id/goods-payment/answer",
  requireRoles(...READ_WRITE_STAFF_ROLES),
  validateRequest({ body: goodsAnswerSchema }),
  asyncHandler(answerGoodsPaymentController),
);
salesOrdersRouter.post(
  "/:id/goods-payment/refund-given",
  requireRoles(...MANAGER_ROLES),
  validateRequest({ body: refundGivenSchema }),
  asyncHandler(giveGoodsRefundController),
);
salesOrdersRouter.post(
  "/:id/goods-payment/allow-after-delivery",
  requireRoles(...MANAGER_ROLES),
  asyncHandler(allowPayAfterDeliveryController),
);
