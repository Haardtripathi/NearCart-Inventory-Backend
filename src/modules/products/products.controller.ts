import type { Request, Response } from "express";

import { sendSuccess } from "../../utils/ApiResponse";
import { resolveLocaleContext } from "../../utils/localization";
import {
  createProduct,
  createVariant,
  deleteProduct,
  deleteVariant,
  getProductById,
  listProducts,
  listVariants,
  updateProduct,
  updateVariant,
} from "./products.service";
import { ApiError } from "../../utils/ApiError";
import { assertBranchAccessOrThrow } from "../../utils/branchAccess";
import { setLooseSizes } from "./loose-sizes.service";
import { applyPriceList, readPriceList } from "./price-list.service";
import { changePrices } from "./prices.service";
import { readPriceListSchema } from "./products.validation";

export async function listProductsController(req: Request, res: Response) {
  const localeContext = await resolveLocaleContext(req);
  const data = await listProducts(req.auth!.activeOrganizationId!, req.query as never, localeContext);
  return sendSuccess(res, 200, "Products fetched successfully", data);
}

export async function createProductController(req: Request, res: Response) {
  const localeContext = await resolveLocaleContext(req);
  const data = await createProduct(req.auth!.activeOrganizationId!, req.auth!.userId, req.body, localeContext);
  return sendSuccess(res, 201, "Product created successfully", data);
}

export async function getProductController(req: Request, res: Response) {
  const localeContext = await resolveLocaleContext(req);
  const data = await getProductById(req.auth!.activeOrganizationId!, req.params.id!, localeContext);
  return sendSuccess(res, 200, "Product fetched successfully", data);
}

export async function updateProductController(req: Request, res: Response) {
  const localeContext = await resolveLocaleContext(req);
  const data = await updateProduct(
    req.auth!.activeOrganizationId!,
    req.params.id!,
    req.auth!.userId,
    req.body,
    localeContext,
  );
  return sendSuccess(res, 200, "Product updated successfully", data);
}

export async function deleteProductController(req: Request, res: Response) {
  const data = await deleteProduct(req.auth!.activeOrganizationId!, req.params.id!, req.auth!.userId);
  return sendSuccess(res, 200, "Product deleted successfully", data);
}

export async function listVariantsController(req: Request, res: Response) {
  const localeContext = await resolveLocaleContext(req);
  const data = await listVariants(req.auth!.activeOrganizationId!, req.params.id!, localeContext);
  return sendSuccess(res, 200, "Variants fetched successfully", data);
}

export async function createVariantController(req: Request, res: Response) {
  const localeContext = await resolveLocaleContext(req);
  const data = await createVariant(
    req.auth!.activeOrganizationId!,
    req.params.id!,
    req.auth!.userId,
    req.body,
    localeContext,
  );
  return sendSuccess(res, 201, "Variant created successfully", data);
}

export async function changePricesController(req: Request, res: Response) {
  return sendSuccess(res, 200, "Prices saved", await changePrices(req.auth!.activeOrganizationId!, req.auth!.userId, req.body.prices));
}

export async function setLooseSizesController(req: Request, res: Response) {
  const data = await setLooseSizes(req.auth!.activeOrganizationId!, req.params.id!, req.auth!.userId, req.body, await resolveLocaleContext(req));
  return sendSuccess(res, 200, "Sizes saved", data);
}

export async function readPriceListController(req: Request, res: Response) {
  if (!req.file) throw ApiError.badRequest("Choose a file first.");
  const { branchId, columns } = readPriceListSchema.parse(req.body);
  assertBranchAccessOrThrow(req.membership?.branchAccess, branchId);
  return sendSuccess(res, 200, "Price list read", await readPriceList(req.auth!.activeOrganizationId!, branchId, req.file.buffer, columns));
}

export async function applyPriceListController(req: Request, res: Response) {
  const { branchId, lines } = req.body;
  assertBranchAccessOrThrow(req.membership?.branchAccess, branchId);
  const data = await applyPriceList(req.auth!.activeOrganizationId!, req.auth!.userId, branchId, lines, await resolveLocaleContext(req));
  return sendSuccess(res, 200, "Price list saved", data);
}

export async function updateVariantController(req: Request, res: Response) {
  const localeContext = await resolveLocaleContext(req);
  const data = await updateVariant(
    req.auth!.activeOrganizationId!,
    req.params.id!,
    req.params.variantId!,
    req.auth!.userId,
    req.body,
    localeContext,
  );
  return sendSuccess(res, 200, "Variant updated successfully", data);
}

export async function deleteVariantController(req: Request, res: Response) {
  const data = await deleteVariant(
    req.auth!.activeOrganizationId!,
    req.params.id!,
    req.params.variantId!,
    req.auth!.userId,
  );
  return sendSuccess(res, 200, "Variant deleted successfully", data);
}
