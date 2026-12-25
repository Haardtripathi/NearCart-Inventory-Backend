import { AuditAction } from "@prisma/client";
import { Router, type Request } from "express";
import { z } from "zod";

import { prisma } from "../../config/prisma";
import { MANAGER_ROLES, READ_WRITE_STAFF_ROLES } from "../../constants/roles";
import { authenticate, requireRoles } from "../../middlewares/auth.middleware";
import { requireOrganizationContext } from "../../middlewares/org.middleware";
import { validateRequest } from "../../middlewares/validate.middleware";
import { askNearCart } from "../../services/nearcart-client";
import { sendSuccess } from "../../utils/ApiResponse";
import { asyncHandler } from "../../utils/asyncHandler";
import { resolveBranchFilter } from "../../utils/branchAccess";
import { createAuditLog } from "../audit/audit.service";

/** What customers wrote about the shop, and the shop's public answer. The reviews live in NearCart. */

const REVIEWS_PATH = "/api/internal/shops/reviews";

export interface ShopReview {
  id: string;
  rating: number;
  comment: string | null;
  createdAt: string;
  reviewerName: string;
  orderNumber: string;
  shopName: string;
  reply: string | null;
  repliedAt: string | null;
}

interface ReviewPage {
  items: ShopReview[];
  meta: { page: number; totalPages: number; averageRating: number | null; reviewCount: number; toAnswer: number };
}

const listQuery = z.object({
  branchId: z.string().trim().min(1).optional(),
  page: z.coerce.number().int().min(1).default(1),
  /** Only reviews with words and no answer yet. */
  toAnswer: z.enum(["true", "false"]).default("false"),
});
const replyBody = z.object({ text: z.string().trim().max(500, "Please use up to 500 characters") });

const reportBody = z.object({ reason: z.enum(["RUDE", "PRIVATE", "NOT_TRUE", "OTHER"]) });

const branchIds = (req: Request, branchId?: string) => {
  const branches = resolveBranchFilter(req.membership?.branchAccess, branchId);
  return branches === undefined ? undefined : [branches].flat().join(",");
};

export const reviewsRouter = Router();
reviewsRouter.use(authenticate, requireOrganizationContext);

reviewsRouter.get(
  "/",
  requireRoles(...READ_WRITE_STAFF_ROLES),
  validateRequest({ query: listQuery }),
  asyncHandler(async (req, res) => {
    const { branchId, page, toAnswer } = req.query as unknown as z.infer<typeof listQuery>;
    const answer = await askNearCart<ReviewPage>(REVIEWS_PATH, {
      query: { organizationId: req.auth!.activeOrganizationId!, branchIds: branchIds(req, branchId), page, toAnswer },
    });
    return sendSuccess(res, 200, "Reviews fetched successfully", answer);
  }),
);

// Everyone who works there may report: the NearCart admin decides.
reviewsRouter.post(
  "/:id/report",
  requireRoles(...READ_WRITE_STAFF_ROLES),
  validateRequest({ body: reportBody }),
  asyncHandler(async (req, res) => {
    const organizationId = req.auth!.activeOrganizationId!;
    await askNearCart(`${REVIEWS_PATH}/${encodeURIComponent(req.params.id!)}/report`, {
      method: "POST",
      body: { organizationId, branchIds: branchIds(req), reason: (req.body as z.infer<typeof reportBody>).reason },
    });
    return sendSuccess(res, 200, "Thank you. NearCart will look at it.", null);
  }),
);

reviewsRouter.put(
  "/:id/reply",
  requireRoles(...MANAGER_ROLES),
  validateRequest({ body: replyBody }),
  asyncHandler(async (req, res) => {
    const organizationId = req.auth!.activeOrganizationId!;
    const { text } = req.body as z.infer<typeof replyBody>;
    const { item } = await askNearCart<{ item: ShopReview }>(`${REVIEWS_PATH}/${encodeURIComponent(req.params.id!)}/reply`, {
      method: "PUT",
      body: { organizationId, branchIds: branchIds(req), text },
    });
    await createAuditLog(prisma, {
      organizationId, actorUserId: req.auth!.userId, action: AuditAction.UPDATE, entityType: "ShopReview", entityId: item.id,
      meta: { event: text ? "REVIEW_ANSWERED" : "REVIEW_ANSWER_REMOVED", text },
    });
    return sendSuccess(res, 200, text ? "Answer sent" : "Answer removed", item);
  }),
);
