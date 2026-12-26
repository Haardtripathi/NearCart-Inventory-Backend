"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.listMarketplaceOrganizationsController = listMarketplaceOrganizationsController;
exports.listMarketplaceCatalogController = listMarketplaceCatalogController;
exports.searchMarketplaceController = searchMarketplaceController;
exports.getMarketplaceCatalogProductController = getMarketplaceCatalogProductController;
exports.checkMarketplaceAvailabilityController = checkMarketplaceAvailabilityController;
exports.listMarketplaceCategoriesController = listMarketplaceCategoriesController;
exports.listMarketplaceBrandsController = listMarketplaceBrandsController;
exports.createBridgedSalesOrderController = createBridgedSalesOrderController;
exports.getSalesOrderByExternalIdController = getSalesOrderByExternalIdController;
exports.cancelBridgedSalesOrderController = cancelBridgedSalesOrderController;
exports.getBranchActiveOrderCountController = getBranchActiveOrderCountController;
exports.sendShopOpenReminderController = sendShopOpenReminderController;
exports.listingDecisionController = listingDecisionController;
exports.respondToPartialFulfilmentController = respondToPartialFulfilmentController;
exports.changeAddedItemsController = changeAddedItemsController;
exports.respondToPhotoItemsController = respondToPhotoItemsController;
exports.updateDeliveryDetailsController = updateDeliveryDetailsController;
exports.receiveOrderFeedbackController = receiveOrderFeedbackController;
const driver_ratings_service_1 = require("../drivers/driver-ratings.service");
const delivery_details_service_1 = require("../sales-orders/delivery-details.service");
const ApiResponse_1 = require("../../utils/ApiResponse");
const localization_1 = require("../../utils/localization");
const marketplace_service_1 = require("./marketplace.service");
function resolveRequestedLanguage(req) {
    const queryLanguage = typeof req.query.lang === "string" ? (0, localization_1.normalizeLanguageCode)(req.query.lang) : null;
    const headerLanguage = (0, localization_1.parseAcceptLanguageHeader)(typeof req.headers["accept-language"] === "string" ? req.headers["accept-language"] : null);
    return queryLanguage ?? headerLanguage;
}
async function listMarketplaceOrganizationsController(req, res) {
    const data = await (0, marketplace_service_1.listMarketplaceOrganizations)(req.query);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Marketplace organizations fetched successfully", data);
}
async function listMarketplaceCatalogController(req, res) {
    const requestedLanguage = resolveRequestedLanguage(req);
    const data = await (0, marketplace_service_1.listMarketplaceCatalog)(req.params.organizationId, req.query, { requestedLanguage });
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Marketplace catalog fetched successfully", data);
}
async function searchMarketplaceController(req, res) {
    const data = await (0, marketplace_service_1.searchMarketplace)(req.body, { requestedLanguage: resolveRequestedLanguage(req) });
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Marketplace search completed successfully", data);
}
async function getMarketplaceCatalogProductController(req, res) {
    const requestedLanguage = resolveRequestedLanguage(req);
    const data = await (0, marketplace_service_1.getMarketplaceCatalogProduct)(req.params.organizationId, String(req.query.branchId ?? ""), req.params.productId, { requestedLanguage });
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Marketplace catalog product fetched successfully", data);
}
async function checkMarketplaceAvailabilityController(req, res) {
    const requestedLanguage = resolveRequestedLanguage(req);
    const data = await (0, marketplace_service_1.checkMarketplaceAvailability)(req.params.organizationId, req.body, { requestedLanguage });
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Marketplace availability checked successfully", data);
}
async function listMarketplaceCategoriesController(req, res) {
    const requestedLanguage = resolveRequestedLanguage(req);
    const data = await (0, marketplace_service_1.listMarketplaceCategories)(req.params.organizationId, {
        requestedLanguage,
    });
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Marketplace categories fetched successfully", { items: data });
}
async function listMarketplaceBrandsController(req, res) {
    const requestedLanguage = resolveRequestedLanguage(req);
    const data = await (0, marketplace_service_1.listMarketplaceBrands)(req.params.organizationId, {
        requestedLanguage,
    });
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Marketplace brands fetched successfully", { items: data });
}
async function createBridgedSalesOrderController(req, res) {
    const { created, ...data } = await (0, marketplace_service_1.createBridgedSalesOrder)(req.params.organizationId, req.body);
    return (0, ApiResponse_1.sendSuccess)(res, created ? 201 : 200, created ? "Sales order created successfully" : "Sales order already exists for this externalOrderId", data);
}
async function getSalesOrderByExternalIdController(req, res) {
    const data = await (0, marketplace_service_1.getSalesOrderByExternalId)(req.params.externalOrderId);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Sales order fetched successfully", data);
}
async function cancelBridgedSalesOrderController(req, res) {
    const data = await (0, marketplace_service_1.cancelBridgedSalesOrder)(req.params.organizationId, req.params.externalOrderId, {
        reason: req.body?.reason,
        preventCreation: req.body?.preventCreation,
        onlyIfMissing: req.body?.onlyIfMissing,
    });
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Sales order cancelled successfully", data);
}
async function getBranchActiveOrderCountController(req, res) {
    const data = await (0, marketplace_service_1.getBranchActiveOrderCount)(req.params.organizationId, req.params.branchId);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Branch active order count fetched successfully", data);
}
async function sendShopOpenReminderController(req, res) {
    const data = await (0, marketplace_service_1.sendShopOpenReminder)(req.params.organizationId, req.body ?? {});
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Shop-open reminder sent", data);
}
async function listingDecisionController(req, res) {
    const data = await (0, marketplace_service_1.announceListingDecision)(req.params.organizationId, req.body);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Listing decision sent", data);
}
async function respondToPartialFulfilmentController(req, res) {
    const data = await (0, marketplace_service_1.respondToPartialFulfilment)(req.params.organizationId, req.params.externalOrderId, req.body);
    return (0, ApiResponse_1.sendSuccess)(res, 200, data.applied
        ? req.body.accepted
            ? "Revised order accepted and confirmed"
            : "Revised order declined and the order was cancelled"
        : "This revised order has already been answered", data);
}
async function changeAddedItemsController(req, res) {
    const data = await (0, marketplace_service_1.changeAddedItems)(req.params.organizationId, req.params.externalOrderId, req.body);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Order updated", data);
}
async function respondToPhotoItemsController(req, res) {
    const data = await (0, marketplace_service_1.respondToPhotoItems)(req.params.organizationId, req.params.externalOrderId, req.body);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Photo items answer recorded", data);
}
async function updateDeliveryDetailsController(req, res) {
    await (0, delivery_details_service_1.updateDeliveryDetails)(req.params.organizationId, req.params.externalOrderId, req.body);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Delivery details updated");
}
async function receiveOrderFeedbackController(req, res) {
    await (0, driver_ratings_service_1.receiveOrderFeedback)(req.params.organizationId, req.params.externalOrderId, req.body);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Thanks for the feedback");
}
