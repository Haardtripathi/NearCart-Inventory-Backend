import type { NextFunction, Request, Response } from "express";
import { Router } from "express";
import multer from "multer";

import { authenticateDriver } from "../../middlewares/driverAuth.middleware";
import { validateRequest } from "../../middlewares/validate.middleware";
import { sendSuccess } from "../../utils/ApiResponse";
import { asyncHandler } from "../../utils/asyncHandler";
import { ApiError } from "../../utils/ApiError";
import { CAMERA_PHOTO_MAX_BYTES, CAMERA_PHOTO_TOO_BIG } from "../../utils/cameraPhoto";
import { deviceTokenSchema } from "../../utils/validation";
import {
  acceptDriverOrderController,
  arriveDriverOrderController,
  couldNotDeliverDriverOrderController,
  declineDriverOrderController,
  deliverDriverOrderController,
  getCurrentDriverTripController,
  getDriverEarningsSummaryController,
  getDriverPerformanceSummaryController,
  listDriverOrderHistoryController,
  listDriverOrdersController,
  pickupDriverOrderController,
  registerDriverDeviceTokenController,
  getDriverAvailabilityController,
  getDriverUpiController,
  raiseSosController,
  reportAtDoorController,
  reportDelayController,
  reportPickupProblemController,
  updateDriverUpiController,
  updateDriverAvailabilityController,
  updateDriverLocationController,
} from "./driver-orders.controller";
import {
  couldNotDeliverSchema,
  driverUpiSchema,
  pickupProblemSchema,
  reportDelaySchema,
  sosSchema,
  updateDriverAvailabilitySchema,
  updateDriverLocationSchema,
} from "./driver-orders.validation";
import {
  getDriverShopController,
  joinDriverShopController,
  leaveDriverShopController,
} from "../drivers/driver-shop.controller";
import { changePasswordSchema, finishEmailChangeSchema, startEmailChangeSchema } from "../auth/auth.validation";
import { finishEmailChange, startEmailChange } from "../auth/email-change.service";
import { changeDriverPassword } from "../driver-auth/driver-auth.service";
import { updateDriverDetails } from "../driver-auth/driver-details.service";
import { updateDriverDetailsSchema } from "../driver-auth/driver-auth.validation";
import { joinDriverShopSchema } from "../drivers/drivers.validation";
import { noticesForDriver } from "../notices/notices.service";
import { trackDriverClientCaps } from "./driver-client-caps";

import { driverGoodsPaymentsRouter } from "../goods-payments/goods-payments.route";
import { createOrderChatRouter } from "../order-chat/order-chat.route";

export const driverOrdersRouter = Router();

driverOrdersRouter.use(authenticateDriver);
// Remembers what the driver's app supports (X-Driver-Client-Caps) — e.g. only apps that send
// accepts get the short server-side offer timeout. See driver-client-caps.ts.
driverOrdersRouter.use(trackDriverClientCaps);

// Same memoryStorage + image-only multer pattern as driver-verification.route.ts's photoUpload —
// pickup and delivery photos get streamed straight to Cloudinary, never touching disk. Wired via
// a small wrapper (not the plain multer middleware) so a bad/oversized upload here degrades to a
// clean 400 instead of an unhandled multer error, same as that other route.
const DRIVER_PHOTOS_MAX = 5;
const driverPhotoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: CAMERA_PHOTO_MAX_BYTES, files: DRIVER_PHOTOS_MAX, fields: 4, fieldSize: 8 * 1024 },
  fileFilter: (_req, file, callback) => {
    if (!file.mimetype.startsWith("image/")) {
      callback(ApiError.badRequest("Only image uploads are supported"));
      return;
    }
    callback(null, true);
  },
});

function handleDriverPhotoUpload(req: Request, res: Response, next: NextFunction) {
  const startedAt = Date.now();
  // Several files under the same field name: an order can be more bags than fit in one picture.
  driverPhotoUpload.array("photo", DRIVER_PHOTOS_MAX)(req, res, (error: unknown) => {
    const files = Array.isArray(req.files) ? req.files : [];
    if (error || files.length > 0) {
      const size = Math.round(files.reduce((sum, file) => sum + file.size, 0) / 1024);
      const what = error ? `failed (${error instanceof Error ? error.message : "unknown"})` : `${files.length} photos, ${size} KB`;
      console.info(`[photo] from the driver's phone, ${req.path}: ${what} in ${Date.now() - startedAt} ms`);
    }
    if (error instanceof multer.MulterError) {
      if (error.code === "LIMIT_FILE_SIZE") {
        next(ApiError.badRequest(CAMERA_PHOTO_TOO_BIG));
        return;
      }
      if (error.code === "LIMIT_FILE_COUNT" || error.code === "LIMIT_UNEXPECTED_FILE") {
        next(ApiError.badRequest(`You can send up to ${DRIVER_PHOTOS_MAX} photos`));
        return;
      }
      next(ApiError.badRequest(error.message));
      return;
    }
    next(error);
  });
}

driverOrdersRouter.use(driverGoodsPaymentsRouter);
driverOrdersRouter.get("/orders", asyncHandler(listDriverOrdersController));
driverOrdersRouter.use(
  "/orders/:id/chats",
  createOrderChatRouter((req) => ({ side: "DRIVER", driverId: req.driverAuth!.driverId, orderId: req.params.id! })),
);
driverOrdersRouter.get("/orders/history", asyncHandler(listDriverOrderHistoryController));
driverOrdersRouter.get("/orders/trip", asyncHandler(getCurrentDriverTripController));
driverOrdersRouter.post("/orders/:id/accept", asyncHandler(acceptDriverOrderController));
driverOrdersRouter.post("/orders/:id/arrived", asyncHandler(arriveDriverOrderController));
driverOrdersRouter.post("/orders/:id/pickup-problem", validateRequest({ body: pickupProblemSchema }), asyncHandler(reportPickupProblemController));
driverOrdersRouter.post("/orders/:id/at-door", asyncHandler(reportAtDoorController));
driverOrdersRouter.post("/delay", validateRequest({ body: reportDelaySchema }), asyncHandler(reportDelayController));
driverOrdersRouter.post("/sos", validateRequest({ body: sosSchema }), asyncHandler(raiseSosController));
driverOrdersRouter.get("/notices", asyncHandler(async (req, res) => sendSuccess(res, 200, "Notices fetched", { items: await noticesForDriver(req.driverAuth!.driverId) })));
driverOrdersRouter.patch(
  "/details",
  validateRequest({ body: updateDriverDetailsSchema }),
  asyncHandler(async (req, res) => sendSuccess(res, 200, "Saved", await updateDriverDetails(req.driverAuth!.driverId, req.body))),
);
driverOrdersRouter.post(
  "/change-email",
  validateRequest({ body: startEmailChangeSchema }),
  asyncHandler(async (req, res) => sendSuccess(res, 200, "Code sent", await startEmailChange({ kind: "Driver", id: req.driverAuth!.driverId }, req.body))),
);
driverOrdersRouter.post(
  "/change-email/confirm",
  validateRequest({ body: finishEmailChangeSchema }),
  asyncHandler(async (req, res) => sendSuccess(res, 200, "Email changed", await finishEmailChange({ kind: "Driver", id: req.driverAuth!.driverId }, req.body))),
);
driverOrdersRouter.post(
  "/change-password",
  validateRequest({ body: changePasswordSchema }),
  asyncHandler(async (req, res) => sendSuccess(res, 200, "Password changed", await changeDriverPassword(req.driverAuth!.driverId, req.body))),
);
driverOrdersRouter.get("/upi", asyncHandler(getDriverUpiController));
driverOrdersRouter.put("/upi", validateRequest({ body: driverUpiSchema }), asyncHandler(updateDriverUpiController));
driverOrdersRouter.post("/orders/:id/pickup", handleDriverPhotoUpload, asyncHandler(pickupDriverOrderController));
driverOrdersRouter.post("/orders/:id/decline", asyncHandler(declineDriverOrderController));
driverOrdersRouter.post(
  "/orders/:id/could-not-deliver",
  validateRequest({ body: couldNotDeliverSchema }),
  asyncHandler(couldNotDeliverDriverOrderController),
);
driverOrdersRouter.post(
  "/orders/:id/deliver",
  handleDriverPhotoUpload,
  asyncHandler(deliverDriverOrderController),
);

driverOrdersRouter.get("/earnings/summary", asyncHandler(getDriverEarningsSummaryController));

// Shop-owned drivers (2026-09-24): the shop this driver works for, if any.
driverOrdersRouter.get("/shop", asyncHandler(getDriverShopController));
driverOrdersRouter.post("/shop/join", validateRequest({ body: joinDriverShopSchema }), asyncHandler(joinDriverShopController));
driverOrdersRouter.post("/shop/leave", asyncHandler(leaveDriverShopController));
driverOrdersRouter.get("/performance/summary", asyncHandler(getDriverPerformanceSummaryController));

driverOrdersRouter.get("/availability", asyncHandler(getDriverAvailabilityController));
driverOrdersRouter.patch(
  "/availability",
  validateRequest({ body: updateDriverAvailabilitySchema }),
  asyncHandler(updateDriverAvailabilityController),
);
driverOrdersRouter.patch(
  "/location",
  validateRequest({ body: updateDriverLocationSchema }),
  asyncHandler(updateDriverLocationController),
);
driverOrdersRouter.post(
  "/device-token",
  validateRequest({ body: deviceTokenSchema }),
  asyncHandler(registerDriverDeviceTokenController),
);
