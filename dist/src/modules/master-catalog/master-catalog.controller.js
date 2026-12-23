"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.getMasterCatalogCategoriesController = getMasterCatalogCategoriesController;
exports.getMasterCatalogCategoryTreeController = getMasterCatalogCategoryTreeController;
exports.createMasterCatalogCategoryController = createMasterCatalogCategoryController;
exports.updateMasterCatalogCategoryController = updateMasterCatalogCategoryController;
exports.getMasterCatalogItemsController = getMasterCatalogItemsController;
exports.getMasterCatalogItemController = getMasterCatalogItemController;
exports.createMasterCatalogItemController = createMasterCatalogItemController;
exports.updateMasterCatalogItemController = updateMasterCatalogItemController;
exports.importMasterCatalogItemController = importMasterCatalogItemController;
exports.importManyMasterCatalogItemsController = importManyMasterCatalogItemsController;
exports.getFeaturedMasterCatalogItemsController = getFeaturedMasterCatalogItemsController;
exports.getMasterCatalogBrandsController = getMasterCatalogBrandsController;
exports.getMasterCatalogItemByBarcodeController = getMasterCatalogItemByBarcodeController;
exports.importMasterCatalogCartController = importMasterCatalogCartController;
const client_1 = require("@prisma/client");
const ApiResponse_1 = require("../../utils/ApiResponse");
const branchAccess_1 = require("../../utils/branchAccess");
const localization_1 = require("../../utils/localization");
const masterCatalog_1 = require("../../utils/masterCatalog");
const master_catalog_service_1 = require("./master-catalog.service");
const master_catalog_cart_service_1 = require("./master-catalog.cart.service");
const master_catalog_import_service_1 = require("./master-catalog.import.service");
function resolveRequestedOrganizationId(req) {
    if (req.auth?.role === client_1.UserRole.SUPER_ADMIN && typeof req.headers["x-organization-id"] === "string") {
        return req.headers["x-organization-id"];
    }
    return req.auth?.activeOrganizationId ?? null;
}
function resolveViewer(req) {
    return {
        organizationId: resolveRequestedOrganizationId(req),
        isPlatformAdmin: req.auth?.role === client_1.UserRole.SUPER_ADMIN,
    };
}
async function getMasterCatalogCategoriesController(req, res) {
    const localeContext = await (0, localization_1.resolveLocaleContext)(req);
    const data = await (0, master_catalog_service_1.getMasterCatalogCategories)(req.query, localeContext);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Master catalog categories fetched successfully", data);
}
async function getMasterCatalogCategoryTreeController(req, res) {
    const localeContext = await (0, localization_1.resolveLocaleContext)(req);
    const data = await (0, master_catalog_service_1.getMasterCatalogCategoryTree)(req.query, localeContext);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Master catalog category tree fetched successfully", data);
}
async function createMasterCatalogCategoryController(req, res) {
    const localeContext = await (0, localization_1.resolveLocaleContext)(req);
    const data = await (0, master_catalog_service_1.createMasterCatalogCategory)(req.auth.userId, req.body, localeContext);
    return (0, ApiResponse_1.sendSuccess)(res, 201, "Master catalog category created successfully", data);
}
async function updateMasterCatalogCategoryController(req, res) {
    const localeContext = await (0, localization_1.resolveLocaleContext)(req);
    const data = await (0, master_catalog_service_1.updateMasterCatalogCategory)(req.params.id, req.auth.userId, req.body, localeContext);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Master catalog category updated successfully", data);
}
async function getMasterCatalogItemsController(req, res) {
    const localeContext = await (0, localization_1.resolveLocaleContext)(req);
    const data = await (0, master_catalog_service_1.getMasterCatalogItems)(req.query, localeContext, resolveViewer(req));
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Master catalog items fetched successfully", data);
}
async function getMasterCatalogItemController(req, res) {
    const localeContext = await (0, localization_1.resolveLocaleContext)(req);
    const data = await (0, master_catalog_service_1.getMasterCatalogItemById)(req.params.id, localeContext, resolveViewer(req));
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Master catalog item fetched successfully", data);
}
async function createMasterCatalogItemController(req, res) {
    const localeContext = await (0, localization_1.resolveLocaleContext)(req);
    const data = await (0, master_catalog_service_1.createMasterCatalogItem)(req.auth.userId, req.body, localeContext);
    return (0, ApiResponse_1.sendSuccess)(res, 201, "Master catalog item created successfully", data);
}
async function updateMasterCatalogItemController(req, res) {
    const localeContext = await (0, localization_1.resolveLocaleContext)(req);
    const data = await (0, master_catalog_service_1.updateMasterCatalogItem)(req.params.id, req.auth.userId, req.body, localeContext);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Master catalog item updated successfully", data);
}
async function importMasterCatalogItemController(req, res) {
    const localeContext = await (0, localization_1.resolveLocaleContext)(req);
    const data = await (0, master_catalog_import_service_1.importMasterCatalogItem)(req.params.id, req.auth.userId, req.auth.activeOrganizationId, req.body, localeContext);
    return (0, ApiResponse_1.sendSuccess)(res, 201, "Master catalog item import completed", data);
}
async function importManyMasterCatalogItemsController(req, res) {
    const localeContext = await (0, localization_1.resolveLocaleContext)(req);
    const data = await (0, master_catalog_import_service_1.importManyMasterCatalogItems)(req.auth.userId, req.auth.activeOrganizationId, req.body, localeContext);
    return (0, ApiResponse_1.sendSuccess)(res, 201, "Master catalog items import completed", data);
}
async function getFeaturedMasterCatalogItemsController(req, res) {
    const localeContext = await (0, localization_1.resolveLocaleContext)(req);
    const data = await (0, master_catalog_service_1.getFeaturedMasterCatalogItems)(req.params.industryId, req.query, localeContext, resolveViewer(req));
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Featured master catalog items fetched successfully", data);
}
async function getMasterCatalogBrandsController(req, res) {
    const localeContext = await (0, localization_1.resolveLocaleContext)(req);
    const data = await (0, master_catalog_service_1.getMasterCatalogBrands)(req.query, localeContext);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Master catalog brands fetched successfully", data);
}
async function getMasterCatalogItemByBarcodeController(req, res) {
    const localeContext = await (0, localization_1.resolveLocaleContext)(req);
    const data = await (0, master_catalog_service_1.getMasterCatalogItemByBarcode)(req.params.code, localeContext, resolveViewer(req));
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Barcode looked up successfully", data);
}
async function importMasterCatalogCartController(req, res) {
    // Parsed first: a limited access list that came back as text would read as "all branches".
    (0, branchAccess_1.assertBranchAccessOrThrow)((0, masterCatalog_1.parseJsonColumn)(req.membership?.branchAccess), req.body.branchId);
    const data = await (0, master_catalog_cart_service_1.importMasterCatalogCart)(req.auth.activeOrganizationId, req.auth.userId, req.body);
    return (0, ApiResponse_1.sendSuccess)(res, 201, "Catalog cart processed", data);
}
