"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.reviewReportsRouter = void 0;
const client_1 = require("@prisma/client");
const express_1 = require("express");
const zod_1 = require("zod");
const prisma_1 = require("../../config/prisma");
const validate_middleware_1 = require("../../middlewares/validate.middleware");
const nearcart_client_1 = require("../../services/nearcart-client");
const ApiResponse_1 = require("../../utils/ApiResponse");
const asyncHandler_1 = require("../../utils/asyncHandler");
const audit_service_1 = require("../audit/audit.service");
/** NearCart admins only: reviews somebody reported. The reviews live in NearCart. */
const REPORTED_PATH = "/api/internal/reviews/reported";
const decisionBody = zod_1.z.object({ decision: zod_1.z.enum(["KEEP", "REMOVE_WORDS", "REMOVE_ANSWER"]) });
exports.reviewReportsRouter = (0, express_1.Router)();
exports.reviewReportsRouter.get("/", (0, asyncHandler_1.asyncHandler)(async (_req, res) => (0, ApiResponse_1.sendSuccess)(res, 200, "Reported reviews fetched", await (0, nearcart_client_1.askNearCart)(REPORTED_PATH))));
exports.reviewReportsRouter.post("/:id", (0, validate_middleware_1.validateRequest)({ body: decisionBody }), (0, asyncHandler_1.asyncHandler)(async (req, res) => {
    const { decision } = req.body;
    const id = req.params.id;
    await (0, nearcart_client_1.askNearCart)(`${REPORTED_PATH}/${encodeURIComponent(id)}`, { method: "POST", body: { decision } });
    await (0, audit_service_1.createAuditLog)(prisma_1.prisma, { actorUserId: req.auth.userId, action: client_1.AuditAction.UPDATE, entityType: "ShopReview", entityId: id, meta: { event: "REPORTED_REVIEW_DECIDED", decision } });
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Done", { id, decision });
}));
