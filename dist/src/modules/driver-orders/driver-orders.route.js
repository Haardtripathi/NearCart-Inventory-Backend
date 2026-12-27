"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.driverOrdersRouter = void 0;
const express_1 = require("express");
const multer_1 = __importDefault(require("multer"));
const driverAuth_middleware_1 = require("../../middlewares/driverAuth.middleware");
const validate_middleware_1 = require("../../middlewares/validate.middleware");
const ApiResponse_1 = require("../../utils/ApiResponse");
const asyncHandler_1 = require("../../utils/asyncHandler");
const ApiError_1 = require("../../utils/ApiError");
const cameraPhoto_1 = require("../../utils/cameraPhoto");
const validation_1 = require("../../utils/validation");
const driver_orders_controller_1 = require("./driver-orders.controller");
const driver_orders_validation_1 = require("./driver-orders.validation");
const driver_shop_controller_1 = require("../drivers/driver-shop.controller");
const auth_validation_1 = require("../auth/auth.validation");
const email_change_service_1 = require("../auth/email-change.service");
const driver_auth_service_1 = require("../driver-auth/driver-auth.service");
const driver_details_service_1 = require("../driver-auth/driver-details.service");
const driver_auth_validation_1 = require("../driver-auth/driver-auth.validation");
const drivers_validation_1 = require("../drivers/drivers.validation");
const notices_service_1 = require("../notices/notices.service");
const driver_client_caps_1 = require("./driver-client-caps");
const goods_payments_route_1 = require("../goods-payments/goods-payments.route");
const order_chat_route_1 = require("../order-chat/order-chat.route");
exports.driverOrdersRouter = (0, express_1.Router)();
exports.driverOrdersRouter.use(driverAuth_middleware_1.authenticateDriver);
// Remembers what the driver's app supports (X-Driver-Client-Caps) — e.g. only apps that send
// accepts get the short server-side offer timeout. See driver-client-caps.ts.
exports.driverOrdersRouter.use(driver_client_caps_1.trackDriverClientCaps);
// Same memoryStorage + image-only multer pattern as driver-verification.route.ts's photoUpload —
// pickup and delivery photos get streamed straight to Cloudinary, never touching disk. Wired via
// a small wrapper (not the plain multer middleware) so a bad/oversized upload here degrades to a
// clean 400 instead of an unhandled multer error, same as that other route.
const DRIVER_PHOTOS_MAX = 5;
const driverPhotoUpload = (0, multer_1.default)({
    storage: multer_1.default.memoryStorage(),
    limits: { fileSize: cameraPhoto_1.CAMERA_PHOTO_MAX_BYTES, files: DRIVER_PHOTOS_MAX, fields: 4, fieldSize: 8 * 1024 },
    fileFilter: (_req, file, callback) => {
        if (!file.mimetype.startsWith("image/")) {
            callback(ApiError_1.ApiError.badRequest("Only image uploads are supported"));
            return;
        }
        callback(null, true);
    },
});
function handleDriverPhotoUpload(req, res, next) {
    const startedAt = Date.now();
    // Several files under the same field name: an order can be more bags than fit in one picture.
    driverPhotoUpload.array("photo", DRIVER_PHOTOS_MAX)(req, res, (error) => {
        const files = Array.isArray(req.files) ? req.files : [];
        if (error || files.length > 0) {
            const size = Math.round(files.reduce((sum, file) => sum + file.size, 0) / 1024);
            const what = error ? `failed (${error instanceof Error ? error.message : "unknown"})` : `${files.length} photos, ${size} KB`;
            console.info(`[photo] from the driver's phone, ${req.path}: ${what} in ${Date.now() - startedAt} ms`);
        }
        if (error instanceof multer_1.default.MulterError) {
            if (error.code === "LIMIT_FILE_SIZE") {
                next(ApiError_1.ApiError.badRequest(cameraPhoto_1.CAMERA_PHOTO_TOO_BIG));
                return;
            }
            if (error.code === "LIMIT_FILE_COUNT" || error.code === "LIMIT_UNEXPECTED_FILE") {
                next(ApiError_1.ApiError.badRequest(`You can send up to ${DRIVER_PHOTOS_MAX} photos`));
                return;
            }
            next(ApiError_1.ApiError.badRequest(error.message));
            return;
        }
        next(error);
    });
}
exports.driverOrdersRouter.use(goods_payments_route_1.driverGoodsPaymentsRouter);
exports.driverOrdersRouter.get("/orders", (0, asyncHandler_1.asyncHandler)(driver_orders_controller_1.listDriverOrdersController));
exports.driverOrdersRouter.use("/orders/:id/chats", (0, order_chat_route_1.createOrderChatRouter)((req) => ({ side: "DRIVER", driverId: req.driverAuth.driverId, orderId: req.params.id })));
exports.driverOrdersRouter.get("/orders/history", (0, asyncHandler_1.asyncHandler)(driver_orders_controller_1.listDriverOrderHistoryController));
exports.driverOrdersRouter.get("/orders/trip", (0, asyncHandler_1.asyncHandler)(driver_orders_controller_1.getCurrentDriverTripController));
exports.driverOrdersRouter.post("/orders/:id/accept", (0, asyncHandler_1.asyncHandler)(driver_orders_controller_1.acceptDriverOrderController));
exports.driverOrdersRouter.post("/orders/:id/arrived", (0, asyncHandler_1.asyncHandler)(driver_orders_controller_1.arriveDriverOrderController));
exports.driverOrdersRouter.post("/orders/:id/pickup-problem", (0, validate_middleware_1.validateRequest)({ body: driver_orders_validation_1.pickupProblemSchema }), (0, asyncHandler_1.asyncHandler)(driver_orders_controller_1.reportPickupProblemController));
exports.driverOrdersRouter.post("/orders/:id/at-door", (0, asyncHandler_1.asyncHandler)(driver_orders_controller_1.reportAtDoorController));
exports.driverOrdersRouter.post("/delay", (0, validate_middleware_1.validateRequest)({ body: driver_orders_validation_1.reportDelaySchema }), (0, asyncHandler_1.asyncHandler)(driver_orders_controller_1.reportDelayController));
exports.driverOrdersRouter.post("/sos", (0, validate_middleware_1.validateRequest)({ body: driver_orders_validation_1.sosSchema }), (0, asyncHandler_1.asyncHandler)(driver_orders_controller_1.raiseSosController));
exports.driverOrdersRouter.get("/notices", (0, asyncHandler_1.asyncHandler)(async (req, res) => (0, ApiResponse_1.sendSuccess)(res, 200, "Notices fetched", { items: await (0, notices_service_1.noticesForDriver)(req.driverAuth.driverId) })));
exports.driverOrdersRouter.patch("/details", (0, validate_middleware_1.validateRequest)({ body: driver_auth_validation_1.updateDriverDetailsSchema }), (0, asyncHandler_1.asyncHandler)(async (req, res) => (0, ApiResponse_1.sendSuccess)(res, 200, "Saved", await (0, driver_details_service_1.updateDriverDetails)(req.driverAuth.driverId, req.body))));
exports.driverOrdersRouter.post("/change-email", (0, validate_middleware_1.validateRequest)({ body: auth_validation_1.startEmailChangeSchema }), (0, asyncHandler_1.asyncHandler)(async (req, res) => (0, ApiResponse_1.sendSuccess)(res, 200, "Code sent", await (0, email_change_service_1.startEmailChange)({ kind: "Driver", id: req.driverAuth.driverId }, req.body))));
exports.driverOrdersRouter.post("/change-email/confirm", (0, validate_middleware_1.validateRequest)({ body: auth_validation_1.finishEmailChangeSchema }), (0, asyncHandler_1.asyncHandler)(async (req, res) => (0, ApiResponse_1.sendSuccess)(res, 200, "Email changed", await (0, email_change_service_1.finishEmailChange)({ kind: "Driver", id: req.driverAuth.driverId }, req.body))));
exports.driverOrdersRouter.post("/change-password", (0, validate_middleware_1.validateRequest)({ body: auth_validation_1.changePasswordSchema }), (0, asyncHandler_1.asyncHandler)(async (req, res) => (0, ApiResponse_1.sendSuccess)(res, 200, "Password changed", await (0, driver_auth_service_1.changeDriverPassword)(req.driverAuth.driverId, req.body))));
exports.driverOrdersRouter.get("/upi", (0, asyncHandler_1.asyncHandler)(driver_orders_controller_1.getDriverUpiController));
exports.driverOrdersRouter.put("/upi", (0, validate_middleware_1.validateRequest)({ body: driver_orders_validation_1.driverUpiSchema }), (0, asyncHandler_1.asyncHandler)(driver_orders_controller_1.updateDriverUpiController));
exports.driverOrdersRouter.post("/orders/:id/pickup", handleDriverPhotoUpload, (0, asyncHandler_1.asyncHandler)(driver_orders_controller_1.pickupDriverOrderController));
exports.driverOrdersRouter.post("/orders/:id/decline", (0, asyncHandler_1.asyncHandler)(driver_orders_controller_1.declineDriverOrderController));
exports.driverOrdersRouter.post("/orders/:id/could-not-deliver", (0, validate_middleware_1.validateRequest)({ body: driver_orders_validation_1.couldNotDeliverSchema }), (0, asyncHandler_1.asyncHandler)(driver_orders_controller_1.couldNotDeliverDriverOrderController));
exports.driverOrdersRouter.post("/orders/:id/deliver", handleDriverPhotoUpload, (0, asyncHandler_1.asyncHandler)(driver_orders_controller_1.deliverDriverOrderController));
exports.driverOrdersRouter.get("/earnings/summary", (0, asyncHandler_1.asyncHandler)(driver_orders_controller_1.getDriverEarningsSummaryController));
// Shop-owned drivers (2026-09-24): the shop this driver works for, if any.
exports.driverOrdersRouter.get("/shop", (0, asyncHandler_1.asyncHandler)(driver_shop_controller_1.getDriverShopController));
exports.driverOrdersRouter.post("/shop/join", (0, validate_middleware_1.validateRequest)({ body: drivers_validation_1.joinDriverShopSchema }), (0, asyncHandler_1.asyncHandler)(driver_shop_controller_1.joinDriverShopController));
exports.driverOrdersRouter.post("/shop/leave", (0, asyncHandler_1.asyncHandler)(driver_shop_controller_1.leaveDriverShopController));
exports.driverOrdersRouter.get("/performance/summary", (0, asyncHandler_1.asyncHandler)(driver_orders_controller_1.getDriverPerformanceSummaryController));
exports.driverOrdersRouter.get("/availability", (0, asyncHandler_1.asyncHandler)(driver_orders_controller_1.getDriverAvailabilityController));
exports.driverOrdersRouter.patch("/availability", (0, validate_middleware_1.validateRequest)({ body: driver_orders_validation_1.updateDriverAvailabilitySchema }), (0, asyncHandler_1.asyncHandler)(driver_orders_controller_1.updateDriverAvailabilityController));
exports.driverOrdersRouter.patch("/location", (0, validate_middleware_1.validateRequest)({ body: driver_orders_validation_1.updateDriverLocationSchema }), (0, asyncHandler_1.asyncHandler)(driver_orders_controller_1.updateDriverLocationController));
exports.driverOrdersRouter.post("/device-token", (0, validate_middleware_1.validateRequest)({ body: validation_1.deviceTokenSchema }), (0, asyncHandler_1.asyncHandler)(driver_orders_controller_1.registerDriverDeviceTokenController));
