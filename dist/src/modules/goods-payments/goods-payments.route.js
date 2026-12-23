"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.platformCashRouter = exports.goodsPaymentsRouter = exports.driverGoodsPaymentsRouter = void 0;
const client_1 = require("@prisma/client");
const express_1 = require("express");
const roles_1 = require("../../constants/roles");
const auth_middleware_1 = require("../../middlewares/auth.middleware");
const org_middleware_1 = require("../../middlewares/org.middleware");
const validate_middleware_1 = require("../../middlewares/validate.middleware");
const ApiResponse_1 = require("../../utils/ApiResponse");
const asyncHandler_1 = require("../../utils/asyncHandler");
const branchAccess_1 = require("../../utils/branchAccess");
const driver_weeks_service_1 = require("./driver-weeks.service");
const goods_disputes_service_1 = require("./goods-disputes.service");
const goods_payments_service_1 = require("./goods-payments.service");
const goods_payments_validation_1 = require("./goods-payments.validation");
/** Mounted inside the driver router, behind its login. */
exports.driverGoodsPaymentsRouter = (0, express_1.Router)();
exports.driverGoodsPaymentsRouter.post("/orders/goods-payments", (0, validate_middleware_1.validateRequest)({ body: goods_payments_validation_1.payShopSchema }), (0, asyncHandler_1.asyncHandler)(async (req, res) => (0, ApiResponse_1.sendSuccess)(res, 200, "Payment recorded", await (0, goods_payments_service_1.payShop)(req.driverAuth.driverId, req.body))));
exports.driverGoodsPaymentsRouter.post("/orders/goods-payments/refund-answer", (0, validate_middleware_1.validateRequest)({ body: goods_payments_validation_1.refundAnswerSchema }), (0, asyncHandler_1.asyncHandler)(async (req, res) => {
    const { driverId } = req.driverAuth;
    await (0, goods_payments_service_1.answerRefund)(driverId, req.body);
    const { refundsDue } = await (0, driver_weeks_service_1.getDriverCashSummary)(driverId);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Answer recorded", { refundsDue });
}));
exports.driverGoodsPaymentsRouter.get("/cash/summary", (0, asyncHandler_1.asyncHandler)(async (req, res) => (0, ApiResponse_1.sendSuccess)(res, 200, "Cash summary fetched successfully", await (0, driver_weeks_service_1.getDriverCashSummary)(req.driverAuth.driverId))));
/** The shop's money with drivers. What it does about one order is under /sales-orders/:id. */
exports.goodsPaymentsRouter = (0, express_1.Router)();
exports.goodsPaymentsRouter.get("/", auth_middleware_1.authenticate, org_middleware_1.requireOrganizationContext, (0, auth_middleware_1.requireRoles)(...roles_1.READ_WRITE_STAFF_ROLES), (0, validate_middleware_1.validateRequest)({ query: goods_payments_validation_1.goodsPaymentsQuerySchema }), (0, asyncHandler_1.asyncHandler)(async (req, res) => {
    const query = req.query;
    const branchId = (0, branchAccess_1.resolveBranchFilter)(req.membership?.branchAccess, query.branchId);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Payments fetched successfully", await (0, goods_payments_service_1.listGoodsPayments)(req.auth.activeOrganizationId, { ...query, branchId }));
}));
exports.platformCashRouter = (0, express_1.Router)();
exports.platformCashRouter.use(auth_middleware_1.authenticate, (0, auth_middleware_1.requireRoles)(client_1.UserRole.SUPER_ADMIN));
exports.platformCashRouter.get("/disputes", (0, validate_middleware_1.validateRequest)({ query: goods_payments_validation_1.disputesQuerySchema }), (0, asyncHandler_1.asyncHandler)(async (req, res) => (0, ApiResponse_1.sendSuccess)(res, 200, "Disputes fetched successfully", await (0, goods_disputes_service_1.listGoodsDisputes)(req.query))));
exports.platformCashRouter.post("/disputes/:paymentId/resolve", (0, validate_middleware_1.validateRequest)({ body: goods_payments_validation_1.resolveDisputeSchema }), (0, asyncHandler_1.asyncHandler)(async (req, res) => (0, ApiResponse_1.sendSuccess)(res, 200, "Decision saved", await (0, goods_disputes_service_1.resolveGoodsDispute)(req.auth.userId, req.params.paymentId, req.body))));
exports.platformCashRouter.get("/weeks", (0, validate_middleware_1.validateRequest)({ query: goods_payments_validation_1.weeksQuerySchema }), (0, asyncHandler_1.asyncHandler)(async (req, res) => (0, ApiResponse_1.sendSuccess)(res, 200, "Weeks fetched successfully", await (0, driver_weeks_service_1.listDriverWeeks)(req.query.start))));
exports.platformCashRouter.post("/weeks/settle", (0, validate_middleware_1.validateRequest)({ body: goods_payments_validation_1.settleWeekSchema }), (0, asyncHandler_1.asyncHandler)(async (req, res) => (0, ApiResponse_1.sendSuccess)(res, 200, "Week settled", await (0, driver_weeks_service_1.settleDriverWeek)(req.auth.userId, req.body))));
