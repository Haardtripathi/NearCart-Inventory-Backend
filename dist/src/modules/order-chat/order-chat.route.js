"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.orderChatReportsRouter = void 0;
exports.handlePhotoUpload = handlePhotoUpload;
exports.createOrderChatRouter = createOrderChatRouter;
const express_1 = require("express");
const multer_1 = __importDefault(require("multer"));
const zod_1 = require("zod");
const cameraPhoto_1 = require("../../utils/cameraPhoto");
const ApiError_1 = require("../../utils/ApiError");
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
const photoBody = zod_1.z.object({
    clientMessageId: messageBody.shape.clientMessageId,
    // Only NearCart's own server sends it this way, already made smaller.
    photo: zod_1.z.string().base64("Choose a valid photo").optional(),
});
const photoUpload = (0, multer_1.default)({
    storage: multer_1.default.memoryStorage(),
    limits: { fileSize: cameraPhoto_1.CAMERA_PHOTO_MAX_BYTES, files: 1, fields: 2, fieldSize: 1024 },
}).single("photo");
/** One camera photo in the field `photo`. */
function handlePhotoUpload(req, res, next) {
    photoUpload(req, res, (error) => {
        if (error instanceof multer_1.default.MulterError) {
            next(ApiError_1.ApiError.badRequest(error.code === "LIMIT_FILE_SIZE" ? cameraPhoto_1.CAMERA_PHOTO_TOO_BIG : "Send one photo at a time"));
            return;
        }
        next(error);
    });
}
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
    router.post("/:room/photos", handlePhotoUpload, (0, asyncHandler_1.asyncHandler)(async (req, res) => {
        const { clientMessageId, photo } = photoBody.parse({ ...req.query, ...req.body });
        const image = req.file?.buffer ?? (photo ? Buffer.from(photo, "base64") : null);
        if (!image)
            throw ApiError_1.ApiError.badRequest("Choose a photo first");
        (0, ApiResponse_1.sendSuccess)(res, 201, "Photo sent", await (0, order_chat_service_1.sendOrderChatPhoto)(viewerOf(req), req.params.room, { clientMessageId, image }));
    }));
    router.post("/:room/read", (0, validate_middleware_1.validateRequest)({ body: readBody }), (0, asyncHandler_1.asyncHandler)(async (req, res) => (0, ApiResponse_1.sendSuccess)(res, 200, "Marked as read", await (0, order_chat_service_1.markOrderChatRead)(viewerOf(req), req.params.room, req.body.seq))));
    return router;
}
exports.orderChatReportsRouter = (0, express_1.Router)();
exports.orderChatReportsRouter.get("/", (0, asyncHandler_1.asyncHandler)(async (_req, res) => (0, ApiResponse_1.sendSuccess)(res, 200, "Chat reports fetched", await (0, order_chat_service_1.listOrderChatReports)())));
exports.orderChatReportsRouter.post("/:reportId/review", (0, asyncHandler_1.asyncHandler)(async (req, res) => (0, ApiResponse_1.sendSuccess)(res, 200, "Chat report reviewed", await (0, order_chat_service_1.reviewOrderChatReport)(req.params.reportId, req.auth.userId))));
