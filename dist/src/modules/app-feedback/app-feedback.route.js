"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.customerFeedbackRouter = exports.driverFeedbackRouter = exports.shopFeedbackRouter = void 0;
const client_1 = require("@prisma/client");
const express_1 = require("express");
const zod_1 = require("zod");
const prisma_1 = require("../../config/prisma");
const auth_middleware_1 = require("../../middlewares/auth.middleware");
const driverAuth_middleware_1 = require("../../middlewares/driverAuth.middleware");
const org_middleware_1 = require("../../middlewares/org.middleware");
const ApiError_1 = require("../../utils/ApiError");
const ApiResponse_1 = require("../../utils/ApiResponse");
const asyncHandler_1 = require("../../utils/asyncHandler");
const order_chat_route_1 = require("../order-chat/order-chat.route");
const app_feedback_service_1 = require("./app-feedback.service");
const about = (max) => zod_1.z.string().trim().max(max).nullish();
const feedbackBody = zod_1.z.object({
    clientRequestId: zod_1.z.string().trim().min(8).max(64),
    kind: zod_1.z.nativeEnum(client_1.AppFeedbackKind),
    text: zod_1.z.string().trim().min(10, "Write at least 10 letters").max(1000, "You can write up to 1000 letters"),
    photoIds: zod_1.z.array(zod_1.z.string()).max(5, "You can add up to 5 photos").default([]),
    appVersion: about(40),
    device: about(120),
    screen: about(80),
});
const photoBody = zod_1.z.object({ photo: zod_1.z.string().base64("Choose a valid photo").optional() });
/** Shared by the three apps. The router it is mounted on has already signed the caller in. */
function createFeedbackRouter(senderOf) {
    const router = (0, express_1.Router)();
    router.post("/photos", order_chat_route_1.handlePhotoUpload, (0, asyncHandler_1.asyncHandler)(async (req, res) => {
        const sender = senderOf(req);
        // Only NearCart's own server sends it as text, already made smaller.
        const photo = sender.source === "CUSTOMER" ? photoBody.parse(req.body).photo : undefined;
        const image = req.file?.buffer ?? (photo ? Buffer.from(photo, "base64") : null);
        if (!image)
            throw ApiError_1.ApiError.badRequest("Choose a photo first");
        (0, ApiResponse_1.sendSuccess)(res, 201, "Photo added", await (0, app_feedback_service_1.addFeedbackPhoto)(sender, image));
    }));
    router.post("/", (0, asyncHandler_1.asyncHandler)(async (req, res) => (0, ApiResponse_1.sendSuccess)(res, 201, "Sent to NearCart", await (0, app_feedback_service_1.sendFeedback)(senderOf(req), feedbackBody.parse(req.body)))));
    router.get("/mine", (0, asyncHandler_1.asyncHandler)(async (req, res) => (0, ApiResponse_1.sendSuccess)(res, 200, "Reports fetched", await (0, app_feedback_service_1.listMyFeedback)(senderOf(req)))));
    router.post("/mine/seen", (0, asyncHandler_1.asyncHandler)(async (req, res) => (0, ApiResponse_1.sendSuccess)(res, 200, "Marked as seen", await (0, app_feedback_service_1.markMyAnswersSeen)(senderOf(req)))));
    return router;
}
/** Somebody without a shop yet can write too; a shop that is named must be theirs. */
function checkNamedOrganization(req, res, next) {
    if (req.headers["x-organization-id"])
        void (0, org_middleware_1.requireOrganizationContext)(req, res, next);
    else
        next();
}
exports.shopFeedbackRouter = (0, express_1.Router)();
exports.shopFeedbackRouter.use(auth_middleware_1.authenticate, checkNamedOrganization, createFeedbackRouter((req) => ({
    source: "SHOP",
    reporterId: req.auth.userId,
    organizationId: req.activeOrganization?.id ?? null,
})));
exports.driverFeedbackRouter = (0, express_1.Router)();
exports.driverFeedbackRouter.use(driverAuth_middleware_1.authenticateDriverForVerification, createFeedbackRouter((req) => ({ source: "DRIVER", reporterId: req.driverAuth.driverId })));
const reporterId = zod_1.z.string().trim().min(1).max(64);
const customer = zod_1.z.object({
    reporterId,
    reporterName: zod_1.z.string().trim().transform((name) => name.slice(0, 120)).nullish(),
    reporterPhone: zod_1.z.string().trim().transform((phone) => phone.slice(0, 40)).nullish(),
});
/** NearCart's server only (marketplace router). It has checked who the customer is. */
exports.customerFeedbackRouter = createFeedbackRouter((req) => {
    const { reporterId: id, reporterName, reporterPhone } = customer.parse(req.method === "GET" ? req.query : req.body);
    return { source: "CUSTOMER", reporterId: id, name: reporterName || "Customer", phone: reporterPhone || null };
});
exports.customerFeedbackRouter.delete("/", (0, asyncHandler_1.asyncHandler)(async (req, res) => {
    const { reporterId: id } = zod_1.z.object({ reporterId }).parse(req.body);
    await prisma_1.prisma.$transaction((tx) => (0, app_feedback_service_1.deleteFeedbackOf)(tx, "CUSTOMER", id));
    void (0, app_feedback_service_1.clearDiscardedPhotos)();
    (0, ApiResponse_1.sendSuccess)(res, 200, "Reports deleted", { ok: true });
}));
