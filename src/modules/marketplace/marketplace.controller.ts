import type { Request, Response } from "express";

import { receiveOrderFeedback } from "../drivers/driver-ratings.service";
import { updateDeliveryDetails } from "../sales-orders/delivery-details.service";
import { sendSuccess } from "../../utils/ApiResponse";
import {
  normalizeLanguageCode,
  parseAcceptLanguageHeader,
} from "../../utils/localization";
import {
  cancelBridgedSalesOrder,
  changeAddedItems,
  checkMarketplaceAvailability,
  createBridgedSalesOrder,
  getBranchActiveOrderCount,
  getMarketplaceCatalogProduct,
  getSalesOrderByExternalId,
  listMarketplaceBrands,
  listMarketplaceCatalog,
  listMarketplaceCategories,
  listMarketplaceOrganizations,
  searchMarketplace,
  respondToPartialFulfilment,
  respondToPhotoItems,
  announceListingDecision,
  sendShopOpenReminder,
} from "./marketplace.service";

function resolveRequestedLanguage(req: Request) {
  const queryLanguage =
    typeof req.query.lang === "string" ? normalizeLanguageCode(req.query.lang) : null;
  const headerLanguage = parseAcceptLanguageHeader(
    typeof req.headers["accept-language"] === "string" ? req.headers["accept-language"] : null,
  );

  return queryLanguage ?? headerLanguage;
}

export async function listMarketplaceOrganizationsController(req: Request, res: Response) {
  const data = await listMarketplaceOrganizations(req.query as { search?: string });
  return sendSuccess(res, 200, "Marketplace organizations fetched successfully", data);
}

export async function listMarketplaceCatalogController(req: Request, res: Response) {
  const requestedLanguage = resolveRequestedLanguage(req);

  const data = await listMarketplaceCatalog(
    req.params.organizationId!,
    req.query as never,
    { requestedLanguage },
  );

  return sendSuccess(res, 200, "Marketplace catalog fetched successfully", data);
}

export async function searchMarketplaceController(req: Request, res: Response) {
  const data = await searchMarketplace(req.body, { requestedLanguage: resolveRequestedLanguage(req) });
  return sendSuccess(res, 200, "Marketplace search completed successfully", data);
}

export async function getMarketplaceCatalogProductController(req: Request, res: Response) {
  const requestedLanguage = resolveRequestedLanguage(req);

  const data = await getMarketplaceCatalogProduct(
    req.params.organizationId!,
    String(req.query.branchId ?? ""),
    req.params.productId!,
    { requestedLanguage },
  );

  return sendSuccess(res, 200, "Marketplace catalog product fetched successfully", data);
}

export async function checkMarketplaceAvailabilityController(req: Request, res: Response) {
  const requestedLanguage = resolveRequestedLanguage(req);

  const data = await checkMarketplaceAvailability(
    req.params.organizationId!,
    req.body,
    { requestedLanguage },
  );

  return sendSuccess(res, 200, "Marketplace availability checked successfully", data);
}

export async function listMarketplaceCategoriesController(req: Request, res: Response) {
  const requestedLanguage = resolveRequestedLanguage(req);
  const data = await listMarketplaceCategories(req.params.organizationId!, {
    requestedLanguage,
  });

  return sendSuccess(res, 200, "Marketplace categories fetched successfully", { items: data });
}

export async function listMarketplaceBrandsController(req: Request, res: Response) {
  const requestedLanguage = resolveRequestedLanguage(req);
  const data = await listMarketplaceBrands(req.params.organizationId!, {
    requestedLanguage,
  });

  return sendSuccess(res, 200, "Marketplace brands fetched successfully", { items: data });
}

export async function createBridgedSalesOrderController(req: Request, res: Response) {
  const { created, ...data } = await createBridgedSalesOrder(req.params.organizationId!, req.body);

  return sendSuccess(
    res,
    created ? 201 : 200,
    created ? "Sales order created successfully" : "Sales order already exists for this externalOrderId",
    data,
  );
}

export async function getSalesOrderByExternalIdController(req: Request, res: Response) {
  const data = await getSalesOrderByExternalId(req.params.externalOrderId!);
  return sendSuccess(res, 200, "Sales order fetched successfully", data);
}

export async function cancelBridgedSalesOrderController(req: Request, res: Response) {
  const data = await cancelBridgedSalesOrder(req.params.organizationId!, req.params.externalOrderId!, {
    reason: req.body?.reason,
    preventCreation: req.body?.preventCreation,
    onlyIfMissing: req.body?.onlyIfMissing,
  });
  return sendSuccess(res, 200, "Sales order cancelled successfully", data);
}

export async function getBranchActiveOrderCountController(req: Request, res: Response) {
  const data = await getBranchActiveOrderCount(req.params.organizationId!, req.params.branchId!);
  return sendSuccess(res, 200, "Branch active order count fetched successfully", data);
}

export async function sendShopOpenReminderController(req: Request, res: Response) {
  const data = await sendShopOpenReminder(req.params.organizationId!, req.body ?? {});
  return sendSuccess(res, 200, "Shop-open reminder sent", data);
}

export async function listingDecisionController(req: Request, res: Response) {
  const data = await announceListingDecision(req.params.organizationId!, req.body);
  return sendSuccess(res, 200, "Listing decision sent", data);
}

export async function respondToPartialFulfilmentController(req: Request, res: Response) {
  const data = await respondToPartialFulfilment(
    req.params.organizationId!,
    req.params.externalOrderId!,
    req.body,
  );

  return sendSuccess(
    res,
    200,
    data.applied
      ? req.body.accepted
        ? "Revised order accepted and confirmed"
        : "Revised order declined and the order was cancelled"
      : "This revised order has already been answered",
    data,
  );
}

export async function changeAddedItemsController(req: Request, res: Response) {
  const data = await changeAddedItems(req.params.organizationId!, req.params.externalOrderId!, req.body);
  return sendSuccess(res, 200, "Order updated", data);
}

export async function respondToPhotoItemsController(req: Request, res: Response) {
  const data = await respondToPhotoItems(req.params.organizationId!, req.params.externalOrderId!, req.body);

  return sendSuccess(res, 200, "Photo items answer recorded", data);
}

export async function updateDeliveryDetailsController(req: Request, res: Response) {
  await updateDeliveryDetails(req.params.organizationId!, req.params.externalOrderId!, req.body);
  return sendSuccess(res, 200, "Delivery details updated");
}

export async function receiveOrderFeedbackController(req: Request, res: Response) {
  await receiveOrderFeedback(req.params.organizationId!, req.params.externalOrderId!, req.body);
  return sendSuccess(res, 200, "Thanks for the feedback");
}
