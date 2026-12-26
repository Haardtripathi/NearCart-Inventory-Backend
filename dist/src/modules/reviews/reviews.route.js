"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.reviewsRouter = void 0;
const client_1 = require("@prisma/client");
const express_1 = require("express");
const zod_1 = require("zod");
const prisma_1 = require("../../config/prisma");
const roles_1 = require("../../constants/roles");
const auth_middleware_1 = require("../../middlewares/auth.middleware");
const org_middleware_1 = require("../../middlewares/org.middleware");
const validate_middleware_1 = require("../../middlewares/validate.middleware");
const nearcart_client_1 = require("../../services/nearcart-client");
const ApiResponse_1 = require("../../utils/ApiResponse");
const asyncHandler_1 = require("../../utils/asyncHandler");
const branchAccess_1 = require("../../utils/branchAccess");
const audit_service_1 = require("../audit/audit.service");
/** What customers wrote about the shop, and the shop's public answer. The reviews live in NearCart. */
const REVIEWS_PATH = "/api/internal/shops/reviews";
const listQuery = zod_1.z.object({
    branchId: zod_1.z.string().trim().min(1).optional(),
    page: zod_1.z.coerce.number().int().min(1).default(1),
    /** Only reviews with words and no answer yet. */
    toAnswer: zod_1.z.enum(["true", "false"]).default("false"),
});
const replyBody = zod_1.z.object({ text: zod_1.z.string().trim().max(500, "Please use up to 500 characters") });
const reportBody = zod_1.z.object({ reason: zod_1.z.enum(["RUDE", "PRIVATE", "NOT_TRUE", "OTHER"]) });
const branchIds = (req, branchId) => {
    const branches = (0, branchAccess_1.resolveBranchFilter)(req.membership?.branchAccess, branchId);
    return branches === undefined ? undefined : [branches].flat().join(",");
};
exports.reviewsRouter = (0, express_1.Router)();
exports.reviewsRouter.use(auth_middleware_1.authenticate, org_middleware_1.requireOrganizationContext);
exports.reviewsRouter.get("/", (0, auth_middleware_1.requireRoles)(...roles_1.READ_WRITE_STAFF_ROLES), (0, validate_middleware_1.validateRequest)({ query: listQuery }), (0, asyncHandler_1.asyncHandler)(async (req, res) => {
    const { branchId, page, toAnswer } = req.query;
    const answer = await (0, nearcart_client_1.askNearCart)(REVIEWS_PATH, {
        query: { organizationId: req.auth.activeOrganizationId, branchIds: branchIds(req, branchId), page, toAnswer },
    });
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Reviews fetched successfully", answer);
}));
// Everyone who works there may report: the NearCart admin decides.
exports.reviewsRouter.post("/:id/report", (0, auth_middleware_1.requireRoles)(...roles_1.READ_WRITE_STAFF_ROLES), (0, validate_middleware_1.validateRequest)({ body: reportBody }), (0, asyncHandler_1.asyncHandler)(async (req, res) => {
    const organizationId = req.auth.activeOrganizationId;
    await (0, nearcart_client_1.askNearCart)(`${REVIEWS_PATH}/${encodeURIComponent(req.params.id)}/report`, {
        method: "POST",
        body: { organizationId, branchIds: branchIds(req), reason: req.body.reason },
    });
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Thank you. NearCart will look at it.", null);
}));
exports.reviewsRouter.put("/:id/reply", (0, auth_middleware_1.requireRoles)(...roles_1.MANAGER_ROLES), (0, validate_middleware_1.validateRequest)({ body: replyBody }), (0, asyncHandler_1.asyncHandler)(async (req, res) => {
    const organizationId = req.auth.activeOrganizationId;
    const { text } = req.body;
    const { item } = await (0, nearcart_client_1.askNearCart)(`${REVIEWS_PATH}/${encodeURIComponent(req.params.id)}/reply`, {
        method: "PUT",
        body: { organizationId, branchIds: branchIds(req), text },
    });
    await (0, audit_service_1.createAuditLog)(prisma_1.prisma, {
        organizationId, actorUserId: req.auth.userId, action: client_1.AuditAction.UPDATE, entityType: "ShopReview", entityId: item.id,
        meta: { event: text ? "REVIEW_ANSWERED" : "REVIEW_ANSWER_REMOVED", text },
    });
    return (0, ApiResponse_1.sendSuccess)(res, 200, text ? "Answer sent" : "Answer removed", item);
}));
