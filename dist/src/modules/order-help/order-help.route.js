"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.createOrderHelpRouter = createOrderHelpRouter;
exports.createCasesRouter = createCasesRouter;
const express_1 = require("express");
const client_1 = require("@prisma/client");
const zod_1 = require("zod");
const ApiResponse_1 = require("../../utils/ApiResponse");
const asyncHandler_1 = require("../../utils/asyncHandler");
const validate_middleware_1 = require("../../middlewares/validate.middleware");
const order_help_service_1 = require("./order-help.service");
const text = zod_1.z.string().trim().max(500, "Please use up to 500 characters");
const messageBody = zod_1.z.object({ clientId: zod_1.z.string().trim().min(8).max(64), text: text.min(1, "Write a message first") });
const openBody = zod_1.z.object({
    clientRequestId: zod_1.z.string().trim().min(8).max(64),
    kind: zod_1.z.nativeEnum(client_1.OrderCaseKind),
    items: zod_1.z.array(zod_1.z.object({ id: zod_1.z.string().min(1), quantity: zod_1.z.number().int().min(1).max(999) })).max(100).default([]),
    text: text.default(""),
    supportRequested: zod_1.z.boolean().optional(),
    bagDetails: zod_1.z.object({
        received: zod_1.z.number().int().min(0).max(99),
        seal: zod_1.z.enum(["INTACT", "OPEN", "DAMAGED", "UNKNOWN"]),
    }).optional(),
    // NearCart has checked that they are this customer's own uploads.
    photos: zod_1.z.array(zod_1.z.string().url().max(500)).max(5).default([]),
});
const askAdminBody = zod_1.z.object({ text: text.nullish() });
const decideBody = zod_1.z.object({ paybackAmount: zod_1.z.number().int().min(0), note: text.default("") });
const listQuery = zod_1.z.object({
    open: zod_1.z.enum(["true", "false"]).default("true").transform((value) => value === "true"),
    status: zod_1.z.nativeEnum(client_1.OrderCaseStatus).optional(),
    kind: zod_1.z.nativeEnum(client_1.OrderCaseKind).optional(),
    olderThanHours: zod_1.z.coerce.number().int().min(1).max(8760).optional(),
    orderNumber: zod_1.z.string().trim().min(1).max(80).optional(),
    owner: zod_1.z.enum(["mine", "unassigned"]).optional(),
});
const assignmentBody = zod_1.z.object({ agentId: zod_1.z.string().trim().min(1).max(80).nullable(), expectedRevision: zod_1.z.number().int().min(0) });
/** The customer's side, reached through NearCart, which checked whose order it is. */
function createOrderHelpRouter(scopeOf) {
    const router = (0, express_1.Router)({ mergeParams: true });
    router.get("/", (0, asyncHandler_1.asyncHandler)(async (req, res) => (0, ApiResponse_1.sendSuccess)(res, 200, "Help fetched successfully", await (0, order_help_service_1.getOrderHelp)(scopeOf(req)))));
    router.get("/photo-receipts/:requestId", (0, asyncHandler_1.asyncHandler)(async (req, res) => (0, ApiResponse_1.sendSuccess)(res, 200, "Photo receipt fetched", await (0, order_help_service_1.getCasePhotoReceipt)(scopeOf(req), zod_1.z.string().min(8).max(64).parse(req.params.requestId)))));
    router.post("/photo-receipts/:requestId/expire", (0, validate_middleware_1.validateRequest)({ body: zod_1.z.object({ url: zod_1.z.string().url().max(500) }) }), (0, asyncHandler_1.asyncHandler)(async (req, res) => (0, ApiResponse_1.sendSuccess)(res, 200, "Photo receipt updated", await (0, order_help_service_1.expireCasePhoto)(scopeOf(req), zod_1.z.string().min(8).max(64).parse(req.params.requestId), req.body.url))));
    router.post("/cases", (0, validate_middleware_1.validateRequest)({ body: openBody }), (0, asyncHandler_1.asyncHandler)(async (req, res) => (0, ApiResponse_1.sendSuccess)(res, 201, "Report sent", await (0, order_help_service_1.openOrderCase)(scopeOf(req), req.body))));
    router.post("/cases/:caseId/messages", (0, validate_middleware_1.validateRequest)({ body: messageBody }), (0, asyncHandler_1.asyncHandler)(async (req, res) => (0, ApiResponse_1.sendSuccess)(res, 201, "Message sent", await (0, order_help_service_1.sendCustomerCaseMessage)(scopeOf(req), req.params.caseId, req.body))));
    router.post("/cases/:caseId/accept", (0, asyncHandler_1.asyncHandler)(async (req, res) => (0, ApiResponse_1.sendSuccess)(res, 200, "Report closed", await (0, order_help_service_1.acceptCaseAnswer)(scopeOf(req), req.params.caseId))));
    router.post("/cases/:caseId/ask-nearcart", (0, validate_middleware_1.validateRequest)({ body: askAdminBody }), (0, asyncHandler_1.asyncHandler)(async (req, res) => (0, ApiResponse_1.sendSuccess)(res, 200, "NearCart will look at it", await (0, order_help_service_1.askAdmin)(scopeOf(req), req.params.caseId, req.body.text || null))));
    return router;
}
/** The same routes for the shop and for NearCart's admins; the caller is already signed in. */
function createCasesRouter(viewerOf) {
    const router = (0, express_1.Router)();
    router.get("/", (0, asyncHandler_1.asyncHandler)(async (req, res) => (0, ApiResponse_1.sendSuccess)(res, 200, "Reports fetched successfully", await (0, order_help_service_1.listCases)(viewerOf(req), listQuery.parse(req.query)))));
    router.get("/agents", (0, asyncHandler_1.asyncHandler)(async (req, res) => (0, ApiResponse_1.sendSuccess)(res, 200, "Support agents fetched", await (0, order_help_service_1.listCaseAgents)(viewerOf(req)))));
    router.get("/:caseId", (0, asyncHandler_1.asyncHandler)(async (req, res) => (0, ApiResponse_1.sendSuccess)(res, 200, "Report fetched successfully", await (0, order_help_service_1.getCase)(viewerOf(req), req.params.caseId))));
    router.patch("/:caseId/evidence-hold", (0, validate_middleware_1.validateRequest)({ body: zod_1.z.object({ hold: zod_1.z.boolean(), reason: text.min(1), expectedRevision: zod_1.z.number().int().min(0) }) }), (0, asyncHandler_1.asyncHandler)(async (req, res) => (0, ApiResponse_1.sendSuccess)(res, 200, "Evidence hold updated", await (0, order_help_service_1.setCaseEvidenceHold)(viewerOf(req), req.params.caseId, req.body))));
    router.patch("/:caseId/assignment", (0, validate_middleware_1.validateRequest)({ body: assignmentBody }), (0, asyncHandler_1.asyncHandler)(async (req, res) => (0, ApiResponse_1.sendSuccess)(res, 200, "Report assignment updated", await (0, order_help_service_1.assignCase)(viewerOf(req), req.params.caseId, req.body))));
    router.post("/:caseId/private-notes", (0, validate_middleware_1.validateRequest)({ body: messageBody }), (0, asyncHandler_1.asyncHandler)(async (req, res) => (0, ApiResponse_1.sendSuccess)(res, 201, "Private note saved", await (0, order_help_service_1.addPrivateCaseNote)(viewerOf(req), req.params.caseId, req.body))));
    router.post("/:caseId/messages", (0, validate_middleware_1.validateRequest)({ body: messageBody }), (0, asyncHandler_1.asyncHandler)(async (req, res) => (0, ApiResponse_1.sendSuccess)(res, 201, "Message sent", await (0, order_help_service_1.sendStaffCaseMessage)(viewerOf(req), req.params.caseId, req.body))));
    router.post("/:caseId/decide", (0, validate_middleware_1.validateRequest)({ body: decideBody }), (0, asyncHandler_1.asyncHandler)(async (req, res) => (0, ApiResponse_1.sendSuccess)(res, 200, "Answer sent", await (0, order_help_service_1.decideCase)(viewerOf(req), req.params.caseId, req.body))));
    return router;
}
