import { AppFeedbackKind } from "@prisma/client";
import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";

import { prisma } from "../../config/prisma";
import { authenticate } from "../../middlewares/auth.middleware";
import { authenticateDriverForVerification } from "../../middlewares/driverAuth.middleware";
import { requireOrganizationContext } from "../../middlewares/org.middleware";
import { ApiError } from "../../utils/ApiError";
import { sendSuccess } from "../../utils/ApiResponse";
import { asyncHandler } from "../../utils/asyncHandler";
import { handlePhotoUpload } from "../order-chat/order-chat.route";
import {
  addFeedbackPhoto,
  clearDiscardedPhotos,
  deleteFeedbackOf,
  listMyFeedback,
  markMyAnswersSeen,
  sendFeedback,
  type FeedbackSender,
} from "./app-feedback.service";

const about = (max: number) => z.string().trim().max(max).nullish();
const feedbackBody = z.object({
  clientRequestId: z.string().trim().min(8).max(64),
  kind: z.nativeEnum(AppFeedbackKind),
  text: z.string().trim().min(10, "Write at least 10 letters").max(1000, "You can write up to 1000 letters"),
  photoIds: z.array(z.string()).max(5, "You can add up to 5 photos").default([]),
  appVersion: about(40),
  device: about(120),
  screen: about(80),
});
const photoBody = z.object({ photo: z.string().base64("Choose a valid photo").optional() });

/** Shared by the three apps. The router it is mounted on has already signed the caller in. */
function createFeedbackRouter(senderOf: (req: Request) => FeedbackSender) {
  const router = Router();

  router.post(
    "/photos",
    handlePhotoUpload,
    asyncHandler(async (req: Request, res: Response) => {
      const sender = senderOf(req);
      // Only NearCart's own server sends it as text, already made smaller.
      const photo = sender.source === "CUSTOMER" ? photoBody.parse(req.body).photo : undefined;
      const image = req.file?.buffer ?? (photo ? Buffer.from(photo, "base64") : null);
      if (!image) throw ApiError.badRequest("Choose a photo first");
      sendSuccess(res, 201, "Photo added", await addFeedbackPhoto(sender, image));
    }),
  );
  router.post(
    "/",
    asyncHandler(async (req: Request, res: Response) =>
      sendSuccess(res, 201, "Sent to NearCart", await sendFeedback(senderOf(req), feedbackBody.parse(req.body))),
    ),
  );
  router.get(
    "/mine",
    asyncHandler(async (req: Request, res: Response) =>
      sendSuccess(res, 200, "Reports fetched", await listMyFeedback(senderOf(req))),
    ),
  );
  router.post(
    "/mine/seen",
    asyncHandler(async (req: Request, res: Response) =>
      sendSuccess(res, 200, "Marked as seen", await markMyAnswersSeen(senderOf(req))),
    ),
  );
  return router;
}

/** Somebody without a shop yet can write too; a shop that is named must be theirs. */
function checkNamedOrganization(req: Request, res: Response, next: NextFunction) {
  if (req.headers["x-organization-id"]) void requireOrganizationContext(req, res, next);
  else next();
}

export const shopFeedbackRouter = Router();
shopFeedbackRouter.use(
  authenticate,
  checkNamedOrganization,
  createFeedbackRouter((req) => ({
    source: "SHOP",
    reporterId: req.auth!.userId,
    organizationId: req.activeOrganization?.id ?? null,
  })),
);

export const driverFeedbackRouter = Router();
driverFeedbackRouter.use(
  authenticateDriverForVerification,
  createFeedbackRouter((req) => ({ source: "DRIVER", reporterId: req.driverAuth!.driverId })),
);

const reporterId = z.string().trim().min(1).max(64);
const customer = z.object({
  reporterId,
  reporterName: z.string().trim().transform((name) => name.slice(0, 120)).nullish(),
  reporterPhone: z.string().trim().transform((phone) => phone.slice(0, 40)).nullish(),
});

/** NearCart's server only (marketplace router). It has checked who the customer is. */
export const customerFeedbackRouter = createFeedbackRouter((req) => {
  const { reporterId: id, reporterName, reporterPhone } = customer.parse(req.method === "GET" ? req.query : req.body);
  return { source: "CUSTOMER", reporterId: id, name: reporterName || "Customer", phone: reporterPhone || null };
});
customerFeedbackRouter.delete(
  "/",
  asyncHandler(async (req: Request, res: Response) => {
    const { reporterId: id } = z.object({ reporterId }).parse(req.body);
    await prisma.$transaction((tx) => deleteFeedbackOf(tx, "CUSTOMER", id));
    void clearDiscardedPhotos();
    sendSuccess(res, 200, "Reports deleted", { ok: true });
  }),
);
