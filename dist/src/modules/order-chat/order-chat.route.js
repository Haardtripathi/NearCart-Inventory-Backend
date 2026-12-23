"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.orderChatReportsRouter = void 0;
exports.createOrderChatRouter = createOrderChatRouter;
const express_1 = require("express");
const zod_1 = require("zod");
const ApiResponse_1 = require("../../utils/ApiResponse");
const asyncHandler_1 = require("../../utils/asyncHandler");
const validate_middleware_1 = require("../../middlewares/validate.middleware");
const order_chat_service_1 = require("./order-chat.service");
const seq = zod_1.z.coerce.number().int().min(0);
const pageQuery = zod_1.z.object({ after: seq.optional(), before: seq.optional() });
const readBody = zod_1.z.object({ seq });
const reportBody = zod_1.z.object({ reason: zod_1.z.string().trim().min(1).max(500) });
const messageBody = zod_1.z.object({
    clientMessageId: zod_1.z.string().trim().min(8).max(64),
    text: zod_1.z.string().trim().min(1, "Write a message first").max(500, "A message can have up to 500 characters"),
});
/**
 * Shared routes for the shop, the driver and (through NearCart) the customer. The router it
 * is mounted on has already signed the caller in; `viewerOf` says who that is.
 */
function createOrderChatRouter(viewerOf) {
    const router = (0, express_1.Router)({ mergeParams: true });
    router.get("/", (0, asyncHandler_1.asyncHandler)(async (req, res) => (0, ApiResponse_1.sendSuccess)(res, 200, "Chats fetched successfully", await (0, order_chat_service_1.listOrderChats)(viewerOf(req)))));
    router.get("/:room/messages", (0, asyncHandler_1.asyncHandler)(async (req, res) => (0, ApiResponse_1.sendSuccess)(res, 200, "Messages fetched successfully", await (0, order_chat_service_1.readOrderChat)(viewerOf(req), req.params.room, pageQuery.parse(req.query)))));
    router.post("/:room/messages/:messageId/report", (0, validate_middleware_1.validateRequest)({ body: reportBody }), (0, asyncHandler_1.asyncHandler)(async (req, res) => (0, ApiResponse_1.sendSuccess)(res, 201, "Message reported", await (0, order_chat_service_1.reportOrderChatMessage)(viewerOf(req), req.params.room, req.params.messageId, req.body.reason))));
    router.post("/:room/messages", (0, validate_middleware_1.validateRequest)({ body: messageBody }), (0, asyncHandler_1.asyncHandler)(async (req, res) => (0, ApiResponse_1.sendSuccess)(res, 201, "Message sent", await (0, order_chat_service_1.sendOrderChatMessage)(viewerOf(req), req.params.room, req.body))));
    router.post("/:room/read", (0, validate_middleware_1.validateRequest)({ body: readBody }), (0, asyncHandler_1.asyncHandler)(async (req, res) => (0, ApiResponse_1.sendSuccess)(res, 200, "Marked as read", await (0, order_chat_service_1.markOrderChatRead)(viewerOf(req), req.params.room, req.body.seq))));
    return router;
}
exports.orderChatReportsRouter = (0, express_1.Router)();
exports.orderChatReportsRouter.get("/", (0, asyncHandler_1.asyncHandler)(async (_req, res) => (0, ApiResponse_1.sendSuccess)(res, 200, "Chat reports fetched", await (0, order_chat_service_1.listOrderChatReports)())));
exports.orderChatReportsRouter.post("/:reportId/review", (0, asyncHandler_1.asyncHandler)(async (req, res) => (0, ApiResponse_1.sendSuccess)(res, 200, "Chat report reviewed", await (0, order_chat_service_1.reviewOrderChatReport)(req.params.reportId, req.auth.userId))));
