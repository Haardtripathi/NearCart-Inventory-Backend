import type { NextFunction, Request, Response } from "express";
import { Router } from "express";
import multer from "multer";

import { env } from "../../config/env";
import { authenticateDriver } from "../../middlewares/driverAuth.middleware";
import { validateRequest } from "../../middlewares/validate.middleware";
import { asyncHandler } from "../../utils/asyncHandler";
import { ApiError } from "../../utils/ApiError";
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
  updateDriverAvailabilityController,
  updateDriverLocationController,
} from "./driver-orders.controller";
import { couldNotDeliverSchema, updateDriverAvailabilitySchema, updateDriverLocationSchema } from "./driver-orders.validation";
import {
  getDriverShopController,
  joinDriverShopController,
  leaveDriverShopController,
} from "../drivers/driver-shop.controller";
import { joinDriverShopSchema } from "../drivers/drivers.validation";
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
// A phone camera can go past the general 5 MB limit, and a refused photo would strand the driver.
const DRIVER_PHOTO_MAX_BYTES = Math.max(env.IMAGE_UPLOAD_MAX_BYTES, 10 * 1024 * 1024);
const DRIVER_PHOTOS_MAX = 5;
const driverPhotoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: DRIVER_PHOTO_MAX_BYTES, files: DRIVER_PHOTOS_MAX, fields: 1, fieldSize: 8 * 1024 },
  fileFilter: (_req, file, callback) => {
    if (!file.mimetype.startsWith("image/")) {
      callback(ApiError.badRequest("Only image uploads are supported"));
      return;
    }
    callback(null, true);
  },
});

function handleDriverPhotoUpload(req: Request, res: Response, next: NextFunction) {
  // Several files under the same field name: an order can be more bags than fit in one picture.
  driverPhotoUpload.array("photo", DRIVER_PHOTOS_MAX)(req, res, (error: unknown) => {
    if (error instanceof multer.MulterError) {
      if (error.code === "LIMIT_FILE_SIZE") {
        next(ApiError.badRequest(`Photo must be smaller than ${Math.floor(DRIVER_PHOTO_MAX_BYTES / (1024 * 1024))}MB`));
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
