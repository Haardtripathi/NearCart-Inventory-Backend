import { Router } from "express";
import multer from "multer";

import { MANAGER_ROLES, READ_WRITE_STAFF_ROLES } from "../../constants/roles";
import { authenticate, requireRoles } from "../../middlewares/auth.middleware";
import { requireOrganizationContext } from "../../middlewares/org.middleware";
import { validateRequest } from "../../middlewares/validate.middleware";
import { ApiError } from "../../utils/ApiError";
import { asyncHandler } from "../../utils/asyncHandler";
import {
  applyPriceListController,
  changePricesController,
  createProductController,
  createVariantController,
  deleteProductController,
  deleteVariantController,
  getProductController,
  listProductsController,
  listVariantsController,
  readPriceListController,
  setLooseSizesController,
  updateProductController,
  updateVariantController,
} from "./products.controller";
import {
  applyPriceListSchema,
  changePricesSchema,
  createProductSchema,
  createVariantSchema,
  looseSizesSchema,
  productQuerySchema,
  updateProductSchema,
  updateVariantSchema,
} from "./products.validation";

const listUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1 } }).single("file");

export const productsRouter = Router();

productsRouter.use(authenticate, requireOrganizationContext);

productsRouter.get("/", requireRoles(...READ_WRITE_STAFF_ROLES), validateRequest({ query: productQuerySchema }), asyncHandler(listProductsController));
productsRouter.post("/", requireRoles(...MANAGER_ROLES), validateRequest({ body: createProductSchema }), asyncHandler(createProductController));
productsRouter.patch("/prices", requireRoles(...MANAGER_ROLES), validateRequest({ body: changePricesSchema }), asyncHandler(changePricesController));
productsRouter.post(
  "/price-list/read",
  requireRoles(...MANAGER_ROLES),
  (req, res, next) =>
    listUpload(req, res, (error) =>
      next(error instanceof multer.MulterError ? ApiError.badRequest(error.code === "LIMIT_FILE_SIZE" ? "This file is too big. 5 MB is the most." : error.message) : error),
    ),
  asyncHandler(readPriceListController),
);
productsRouter.post("/price-list/apply", requireRoles(...MANAGER_ROLES), validateRequest({ body: applyPriceListSchema }), asyncHandler(applyPriceListController));
productsRouter.get("/:id", requireRoles(...READ_WRITE_STAFF_ROLES), asyncHandler(getProductController));
productsRouter.patch("/:id", requireRoles(...MANAGER_ROLES), validateRequest({ body: updateProductSchema }), asyncHandler(updateProductController));
productsRouter.delete("/:id", requireRoles(...MANAGER_ROLES), asyncHandler(deleteProductController));
productsRouter.put("/:id/loose-sizes", requireRoles(...MANAGER_ROLES), validateRequest({ body: looseSizesSchema }), asyncHandler(setLooseSizesController));
productsRouter.get("/:id/variants", requireRoles(...READ_WRITE_STAFF_ROLES), asyncHandler(listVariantsController));
productsRouter.post("/:id/variants", requireRoles(...MANAGER_ROLES), validateRequest({ body: createVariantSchema }), asyncHandler(createVariantController));
productsRouter.patch("/:id/variants/:variantId", requireRoles(...MANAGER_ROLES), validateRequest({ body: updateVariantSchema }), asyncHandler(updateVariantController));
productsRouter.delete("/:id/variants/:variantId", requireRoles(...MANAGER_ROLES), asyncHandler(deleteVariantController));
