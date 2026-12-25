import { AuditAction } from "@prisma/client";
import { Router } from "express";
import { z } from "zod";

import { prisma } from "../../config/prisma";
import { validateRequest } from "../../middlewares/validate.middleware";
import { askNearCart } from "../../services/nearcart-client";
import { sendSuccess } from "../../utils/ApiResponse";
import { asyncHandler } from "../../utils/asyncHandler";
import { createAuditLog } from "../audit/audit.service";

/** NearCart admins only: reviews somebody reported. The reviews live in NearCart. */

const REPORTED_PATH = "/api/internal/reviews/reported";

export interface ReportedReview {
  id: string;
  shopName: string;
  orderNumber: string;
  reviewerName: string;
  rating: number;
  comment: string | null;
  reply: string | null;
  createdAt: string;
  reportedAt: string;
  reports: Array<{ from: "SHOP" | "CUSTOMER"; reason: string }>;
}

const decisionBody = z.object({ decision: z.enum(["KEEP", "REMOVE_WORDS", "REMOVE_ANSWER"]) });

export const reviewReportsRouter = Router();

reviewReportsRouter.get(
  "/",
  asyncHandler(async (_req, res) => sendSuccess(res, 200, "Reported reviews fetched", await askNearCart<{ items: ReportedReview[] }>(REPORTED_PATH))),
);

reviewReportsRouter.post(
  "/:id",
  validateRequest({ body: decisionBody }),
  asyncHandler(async (req, res) => {
    const { decision } = req.body as z.infer<typeof decisionBody>;
    const id = req.params.id!;
    await askNearCart(`${REPORTED_PATH}/${encodeURIComponent(id)}`, { method: "POST", body: { decision } });
    await createAuditLog(prisma, { actorUserId: req.auth!.userId, action: AuditAction.UPDATE, entityType: "ShopReview", entityId: id, meta: { event: "REPORTED_REVIEW_DECIDED", decision } });
    return sendSuccess(res, 200, "Done", { id, decision });
  }),
);
