"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.getBalancesController = getBalancesController;
exports.getLedgerController = getLedgerController;
exports.getExpiringController = getExpiringController;
exports.dateShelfController = dateShelfController;
exports.clearExpiringController = clearExpiringController;
exports.createAdjustmentController = createAdjustmentController;
const branchAccess_1 = require("../../utils/branchAccess");
const ApiResponse_1 = require("../../utils/ApiResponse");
const expiring_service_1 = require("./expiring.service");
const inventory_service_1 = require("./inventory.service");
async function getBalancesController(req, res) {
    const branchId = (0, branchAccess_1.resolveBranchFilter)(req.membership?.branchAccess, req.query.branchId);
    const data = await (0, inventory_service_1.listBalances)(req.auth.activeOrganizationId, { ...req.query, branchId });
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Inventory balances fetched successfully", data);
}
async function getLedgerController(req, res) {
    const branchId = (0, branchAccess_1.resolveBranchFilter)(req.membership?.branchAccess, req.query.branchId);
    const data = await (0, inventory_service_1.listLedger)(req.auth.activeOrganizationId, { ...req.query, branchId });
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Inventory ledger fetched successfully", data);
}
async function getExpiringController(req, res) {
    const { branchId, days } = req.query;
    const data = await (0, expiring_service_1.listExpiring)(req.auth.activeOrganizationId, {
        branchId: (0, branchAccess_1.resolveBranchFilter)(req.membership?.branchAccess, branchId),
        days,
    });
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Expiring stock fetched successfully", data);
}
async function dateShelfController(req, res) {
    (0, branchAccess_1.assertBranchAccessOrThrow)(req.membership?.branchAccess, req.body.branchId);
    const data = await (0, expiring_service_1.dateShelf)(req.auth.activeOrganizationId, req.body);
    return (0, ApiResponse_1.sendSuccess)(res, 201, "Date saved", data);
}
async function clearExpiringController(req, res) {
    const data = await (0, expiring_service_1.clearExpiring)(req.auth.activeOrganizationId, { userId: req.auth.userId, branchAccess: req.membership?.branchAccess }, req.params.id, req.body.removed);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Stock updated", data);
}
async function createAdjustmentController(req, res) {
    (0, branchAccess_1.assertBranchAccessOrThrow)(req.membership?.branchAccess, req.body.branchId);
    const data = await (0, inventory_service_1.createAdjustment)(req.auth.activeOrganizationId, req.auth.userId, req.body);
    return (0, ApiResponse_1.sendSuccess)(res, 201, "Inventory adjustment posted successfully", data);
}
