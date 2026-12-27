import { Router } from "express";

import { MANAGER_ROLES, READ_WRITE_STAFF_ROLES } from "../../constants/roles";
import { authenticate, requireRoles } from "../../middlewares/auth.middleware";
import { requireOrganizationContext } from "../../middlewares/org.middleware";
import { validateRequest } from "../../middlewares/validate.middleware";
import { asyncHandler } from "../../utils/asyncHandler";
import { getShopSetupController, getShopStatusController, shopFixedController, updateShopScheduleController, updateShopStatusController } from "./shop-status.controller";
import { shopFixedSchema, shopStatusQuerySchema, updateShopScheduleSchema, updateShopStatusSchema } from "./shop-status.validation";

export const shopStatusRouter = Router();

shopStatusRouter.use(authenticate, requireOrganizationContext);

// Reading is open to any org member (staff need to see whether the shop is taking orders);
// flipping it is a MANAGER-and-up decision, same bar as confirming/rejecting a sales order.
shopStatusRouter.get("/", requireRoles(...READ_WRITE_STAFF_ROLES), validateRequest({ query: shopStatusQuerySchema }), asyncHandler(getShopStatusController));
shopStatusRouter.get("/setup", requireRoles(...READ_WRITE_STAFF_ROLES), validateRequest({ query: shopStatusQuerySchema }), asyncHandler(getShopSetupController));
shopStatusRouter.patch("/", requireRoles(...MANAGER_ROLES), validateRequest({ body: updateShopStatusSchema }), asyncHandler(updateShopStatusController));
shopStatusRouter.post("/fixed", requireRoles(...MANAGER_ROLES), validateRequest({ body: shopFixedSchema }), asyncHandler(shopFixedController));
shopStatusRouter.patch("/schedule", requireRoles(...MANAGER_ROLES), validateRequest({ body: updateShopScheduleSchema }), asyncHandler(updateShopScheduleController));
