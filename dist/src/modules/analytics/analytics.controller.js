"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.getAnalyticsOverviewController = getAnalyticsOverviewController;
exports.getReorderSuggestionsController = getReorderSuggestionsController;
exports.getSalesReportController = getSalesReportController;
exports.getWantedController = getWantedController;
const ApiResponse_1 = require("../../utils/ApiResponse");
const branchAccess_1 = require("../../utils/branchAccess");
const localization_1 = require("../../utils/localization");
const analytics_service_1 = require("./analytics.service");
const sales_report_service_1 = require("./sales-report.service");
const wanted_service_1 = require("./wanted.service");
/** Only the branches this person may see: someone limited to one branch gets that branch's numbers. */
function readBranch(req) {
    return (0, branchAccess_1.resolveBranchFilter)(req.membership?.branchAccess, req.query.branchId);
}
async function getAnalyticsOverviewController(req, res) {
    const data = await (0, analytics_service_1.getAnalyticsOverview)(req.auth.activeOrganizationId, readBranch(req));
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Analytics overview fetched successfully", data);
}
async function getReorderSuggestionsController(req, res) {
    const data = await (0, analytics_service_1.getReorderSuggestions)(req.auth.activeOrganizationId, readBranch(req));
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Reorder suggestions fetched successfully", data);
}
async function getSalesReportController(req, res) {
    const { from, to } = req.query;
    const data = await (0, sales_report_service_1.getSalesReport)(req.auth.activeOrganizationId, readBranch(req), { from, to });
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Sales report fetched successfully", data);
}
async function getWantedController(req, res) {
    const data = await (0, wanted_service_1.getWanted)(req.auth.activeOrganizationId, readBranch(req), await (0, localization_1.resolveLocaleContext)(req));
    return (0, ApiResponse_1.sendSuccess)(res, 200, "What customers ask for fetched successfully", data);
}
