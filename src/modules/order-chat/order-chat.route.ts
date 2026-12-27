import { Router, type NextFunction, type Request, type Response } from "express";
import multer from "multer";
import { z } from "zod";

import { CAMERA_PHOTO_MAX_BYTES, CAMERA_PHOTO_TOO_BIG } from "../../utils/cameraPhoto";
import { ApiError } from "../../utils/ApiError";
import { sendSuccess } from "../../utils/ApiResponse";
import { asyncHandler } from "../../utils/asyncHandler";
import { validateRequest } from "../../middlewares/validate.middleware";
import {
  listOrderChats,
  listOrderChatReports,
  markOrderChatRead,
  readOrderChat,
  reportOrderChatMessage,
  reviewOrderChatReport,
  sendOrderChatMessage,
  sendOrderChatPhoto,
  type ChatViewer,
} from "./order-chat.service";

const seq = z.coerce.number().int().min(0);
const pageQuery = z.object({ after: seq.optional(), before: seq.optional() });
const readBody = z.object({ seq });
const reportBody = z.object({ reason: z.string().trim().min(1).max(500) });
const messageBody = z.object({
  clientMessageId: z.string().trim().min(8).max(64),
  text: z.string().trim().min(1, "Write a message first").max(500, "A message can have up to 500 characters"),
});

const photoBody = z.object({
  clientMessageId: messageBody.shape.clientMessageId,
  // Only NearCart's own server sends it this way, already made smaller.
  photo: z.string().base64("Choose a valid photo").optional(),
});

const photoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: CAMERA_PHOTO_MAX_BYTES, files: 1, fields: 2, fieldSize: 1024 },
}).single("photo");

/** One camera photo in the field `photo`. */
export function handlePhotoUpload(req: Request, res: Response, next: NextFunction) {
  photoUpload(req, res, (error: unknown) => {
    if (error instanceof multer.MulterError) {
      next(ApiError.badRequest(error.code === "LIMIT_FILE_SIZE" ? CAMERA_PHOTO_TOO_BIG : "Send one photo at a time"));
      return;
    }
    next(error);
  });
}

/**
 * Shared routes for the shop, the driver and (through NearCart) the customer. The router it
 * is mounted on has already signed the caller in; `viewerOf` says who that is.
 */
export function createOrderChatRouter(viewerOf: (req: Request) => ChatViewer) {
  const router = Router({ mergeParams: true });

  router.get(
    "/",
    asyncHandler(async (req: Request, res: Response) =>
      sendSuccess(res, 200, "Chats fetched successfully", await listOrderChats(viewerOf(req))),
    ),
  );
  router.get(
    "/:room/messages",
    asyncHandler(async (req: Request, res: Response) =>
      sendSuccess(res, 200, "Messages fetched successfully", await readOrderChat(viewerOf(req), req.params.room!, pageQuery.parse(req.query))),
    ),
  );
  router.post(
    "/:room/messages/:messageId/report",
    validateRequest({ body: reportBody }),
    asyncHandler(async (req: Request, res: Response) =>
      sendSuccess(res, 201, "Message reported", await reportOrderChatMessage(viewerOf(req), req.params.room!, req.params.messageId!, req.body.reason)),
    ),
  );
  router.post(
    "/:room/messages",
    validateRequest({ body: messageBody }),
    asyncHandler(async (req: Request, res: Response) =>
      sendSuccess(res, 201, "Message sent", await sendOrderChatMessage(viewerOf(req), req.params.room!, req.body)),
    ),
  );
  router.post(
    "/:room/photos",
    handlePhotoUpload,
    asyncHandler(async (req: Request, res: Response) => {
      const { clientMessageId, photo } = photoBody.parse({ ...req.query, ...req.body });
      const image = req.file?.buffer ?? (photo ? Buffer.from(photo, "base64") : null);
      if (!image) throw ApiError.badRequest("Choose a photo first");
      sendSuccess(res, 201, "Photo sent", await sendOrderChatPhoto(viewerOf(req), req.params.room!, { clientMessageId, image }));
    }),
  );
  router.post(
    "/:room/read",
    validateRequest({ body: readBody }),
    asyncHandler(async (req: Request, res: Response) =>
      sendSuccess(res, 200, "Marked as read", await markOrderChatRead(viewerOf(req), req.params.room!, req.body.seq)),
    ),
  );
  return router;
}

export const orderChatReportsRouter = Router();
orderChatReportsRouter.get("/", asyncHandler(async (_req, res) =>
  sendSuccess(res, 200, "Chat reports fetched", await listOrderChatReports()),
));
orderChatReportsRouter.post("/:reportId/review", asyncHandler(async (req, res) =>
  sendSuccess(res, 200, "Chat report reviewed", await reviewOrderChatReport(req.params.reportId!, req.auth!.userId)),
));
