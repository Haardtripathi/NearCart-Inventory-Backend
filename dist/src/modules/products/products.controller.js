"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.listProductsController = listProductsController;
exports.createProductController = createProductController;
exports.getProductController = getProductController;
exports.updateProductController = updateProductController;
exports.deleteProductController = deleteProductController;
exports.listVariantsController = listVariantsController;
exports.createVariantController = createVariantController;
exports.changePricesController = changePricesController;
exports.setLooseSizesController = setLooseSizesController;
exports.readPriceListController = readPriceListController;
exports.applyPriceListController = applyPriceListController;
exports.updateVariantController = updateVariantController;
exports.deleteVariantController = deleteVariantController;
const ApiResponse_1 = require("../../utils/ApiResponse");
const localization_1 = require("../../utils/localization");
const products_service_1 = require("./products.service");
const ApiError_1 = require("../../utils/ApiError");
const branchAccess_1 = require("../../utils/branchAccess");
const loose_sizes_service_1 = require("./loose-sizes.service");
const price_list_service_1 = require("./price-list.service");
const prices_service_1 = require("./prices.service");
const products_validation_1 = require("./products.validation");
async function listProductsController(req, res) {
    const localeContext = await (0, localization_1.resolveLocaleContext)(req);
    const data = await (0, products_service_1.listProducts)(req.auth.activeOrganizationId, req.query, localeContext);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Products fetched successfully", data);
}
async function createProductController(req, res) {
    const localeContext = await (0, localization_1.resolveLocaleContext)(req);
    const data = await (0, products_service_1.createProduct)(req.auth.activeOrganizationId, req.auth.userId, req.body, localeContext);
    return (0, ApiResponse_1.sendSuccess)(res, 201, "Product created successfully", data);
}
async function getProductController(req, res) {
    const localeContext = await (0, localization_1.resolveLocaleContext)(req);
    const data = await (0, products_service_1.getProductById)(req.auth.activeOrganizationId, req.params.id, localeContext);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Product fetched successfully", data);
}
async function updateProductController(req, res) {
    const localeContext = await (0, localization_1.resolveLocaleContext)(req);
    const data = await (0, products_service_1.updateProduct)(req.auth.activeOrganizationId, req.params.id, req.auth.userId, req.body, localeContext);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Product updated successfully", data);
}
async function deleteProductController(req, res) {
    const data = await (0, products_service_1.deleteProduct)(req.auth.activeOrganizationId, req.params.id, req.auth.userId);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Product deleted successfully", data);
}
async function listVariantsController(req, res) {
    const localeContext = await (0, localization_1.resolveLocaleContext)(req);
    const data = await (0, products_service_1.listVariants)(req.auth.activeOrganizationId, req.params.id, localeContext);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Variants fetched successfully", data);
}
async function createVariantController(req, res) {
    const localeContext = await (0, localization_1.resolveLocaleContext)(req);
    const data = await (0, products_service_1.createVariant)(req.auth.activeOrganizationId, req.params.id, req.auth.userId, req.body, localeContext);
    return (0, ApiResponse_1.sendSuccess)(res, 201, "Variant created successfully", data);
}
async function changePricesController(req, res) {
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Prices saved", await (0, prices_service_1.changePrices)(req.auth.activeOrganizationId, req.auth.userId, req.body.prices));
}
async function setLooseSizesController(req, res) {
    const data = await (0, loose_sizes_service_1.setLooseSizes)(req.auth.activeOrganizationId, req.params.id, req.auth.userId, req.body, await (0, localization_1.resolveLocaleContext)(req));
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Sizes saved", data);
}
async function readPriceListController(req, res) {
    if (!req.file)
        throw ApiError_1.ApiError.badRequest("Choose a file first.");
    const { branchId, columns } = products_validation_1.readPriceListSchema.parse(req.body);
    (0, branchAccess_1.assertBranchAccessOrThrow)(req.membership?.branchAccess, branchId);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Price list read", await (0, price_list_service_1.readPriceList)(req.auth.activeOrganizationId, branchId, req.file.buffer, columns));
}
async function applyPriceListController(req, res) {
    const { branchId, lines } = req.body;
    (0, branchAccess_1.assertBranchAccessOrThrow)(req.membership?.branchAccess, branchId);
    const data = await (0, price_list_service_1.applyPriceList)(req.auth.activeOrganizationId, req.auth.userId, branchId, lines, await (0, localization_1.resolveLocaleContext)(req));
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Price list saved", data);
}
async function updateVariantController(req, res) {
    const localeContext = await (0, localization_1.resolveLocaleContext)(req);
    const data = await (0, products_service_1.updateVariant)(req.auth.activeOrganizationId, req.params.id, req.params.variantId, req.auth.userId, req.body, localeContext);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Variant updated successfully", data);
}
async function deleteVariantController(req, res) {
    const data = await (0, products_service_1.deleteVariant)(req.auth.activeOrganizationId, req.params.id, req.params.variantId, req.auth.userId);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Variant deleted successfully", data);
}
