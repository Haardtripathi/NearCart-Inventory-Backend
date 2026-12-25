import { UserRole } from "@prisma/client";
import { Router } from "express";

import { READ_WRITE_STAFF_ROLES } from "../../constants/roles";
import { authenticate, requireRoles } from "../../middlewares/auth.middleware";
import { requireOrganizationContext } from "../../middlewares/org.middleware";
import { validateRequest } from "../../middlewares/validate.middleware";
import { sendSuccess } from "../../utils/ApiResponse";
import { asyncHandler } from "../../utils/asyncHandler";
import { resolveBranchFilter } from "../../utils/branchAccess";
import { idParamSchema } from "../../utils/validation";
import { createNotice, endNotice, listNoticePlaces, listNotices, noticesForShop } from "./notices.service";
import { createNoticeSchema, noticePlacesQuerySchema } from "./notices.validation";

/** For the people of a shop. */
export const noticesRouter = Router();
noticesRouter.get(
  "/",
  authenticate,
  requireOrganizationContext,
  requireRoles(...READ_WRITE_STAFF_ROLES),
  asyncHandler(async (req, res) => {
    const branches = resolveBranchFilter(req.membership?.branchAccess);
    return sendSuccess(res, 200, "Notices fetched", {
      items: await noticesForShop(req.auth!.activeOrganizationId!, branches === undefined ? undefined : [branches].flat()),
    });
  }),
);

/** For NearCart's admins. */
export const platformNoticesRouter = Router();
platformNoticesRouter.use(authenticate, requireRoles(UserRole.SUPER_ADMIN));
platformNoticesRouter.get("/", asyncHandler(async (_req, res) => sendSuccess(res, 200, "Notices fetched", await listNotices())));
platformNoticesRouter.get(
  "/places",
  validateRequest({ query: noticePlacesQuerySchema }),
  asyncHandler(async (req, res) => sendSuccess(res, 200, "Places fetched", { items: await listNoticePlaces(String(req.query.search ?? "")) })),
);
platformNoticesRouter.post(
  "/",
  validateRequest({ body: createNoticeSchema }),
  asyncHandler(async (req, res) => sendSuccess(res, 201, "Notice sent", await createNotice(req.auth!.userId, req.body))),
);
platformNoticesRouter.post(
  "/:id/end",
  validateRequest({ params: idParamSchema }),
  asyncHandler(async (req, res) => sendSuccess(res, 200, "Notice ended", await endNotice(req.params.id!))),
);
