import { UserRole } from "@prisma/client";
import { Router } from "express";

import { READ_WRITE_STAFF_ROLES } from "../../constants/roles";
import { authenticate, requireRoles } from "../../middlewares/auth.middleware";
import { requireOrganizationContext } from "../../middlewares/org.middleware";
import { validateRequest } from "../../middlewares/validate.middleware";
import { sendSuccess } from "../../utils/ApiResponse";
import { asyncHandler } from "../../utils/asyncHandler";
import { resolveBranchFilter } from "../../utils/branchAccess";
import { getDriverCashSummary, listDriverWeeks, settleDriverWeek } from "./driver-weeks.service";
import { listGoodsDisputes, resolveGoodsDispute } from "./goods-disputes.service";
import { answerRefund, listGoodsPayments, payShop } from "./goods-payments.service";
import {
  disputesQuerySchema,
  goodsPaymentsQuerySchema,
  payShopSchema,
  refundAnswerSchema,
  resolveDisputeSchema,
  settleWeekSchema,
  weeksQuerySchema,
} from "./goods-payments.validation";

/** Mounted inside the driver router, behind its login. */
export const driverGoodsPaymentsRouter = Router();

driverGoodsPaymentsRouter.post(
  "/orders/goods-payments",
  validateRequest({ body: payShopSchema }),
  asyncHandler(async (req, res) => sendSuccess(res, 200, "Payment recorded", await payShop(req.driverAuth!.driverId, req.body))),
);
driverGoodsPaymentsRouter.post(
  "/orders/goods-payments/refund-answer",
  validateRequest({ body: refundAnswerSchema }),
  asyncHandler(async (req, res) => {
    const { driverId } = req.driverAuth!;
    await answerRefund(driverId, req.body);
    const { refundsDue } = await getDriverCashSummary(driverId);
    return sendSuccess(res, 200, "Answer recorded", { refundsDue });
  }),
);
driverGoodsPaymentsRouter.get(
  "/cash/summary",
  asyncHandler(async (req, res) => sendSuccess(res, 200, "Cash summary fetched successfully", await getDriverCashSummary(req.driverAuth!.driverId))),
);

/** The shop's money with drivers. What it does about one order is under /sales-orders/:id. */
export const goodsPaymentsRouter = Router();

goodsPaymentsRouter.get(
  "/",
  authenticate,
  requireOrganizationContext,
  requireRoles(...READ_WRITE_STAFF_ROLES),
  validateRequest({ query: goodsPaymentsQuerySchema }),
  asyncHandler(async (req, res) => {
    const query = req.query as unknown as { state: "open" | "all"; page: number; limit: number; branchId?: string };
    const branchId = resolveBranchFilter(req.membership?.branchAccess, query.branchId);
    return sendSuccess(res, 200, "Payments fetched successfully", await listGoodsPayments(req.auth!.activeOrganizationId!, { ...query, branchId }));
  }),
);

export const platformCashRouter = Router();

platformCashRouter.use(authenticate, requireRoles(UserRole.SUPER_ADMIN));
platformCashRouter.get(
  "/disputes",
  validateRequest({ query: disputesQuerySchema }),
  asyncHandler(async (req, res) =>
    sendSuccess(res, 200, "Disputes fetched successfully", await listGoodsDisputes(req.query as unknown as { page: number; limit: number }))),
);
platformCashRouter.post(
  "/disputes/:paymentId/resolve",
  validateRequest({ body: resolveDisputeSchema }),
  asyncHandler(async (req, res) =>
    sendSuccess(res, 200, "Decision saved", await resolveGoodsDispute(req.auth!.userId, req.params.paymentId!, req.body))),
);
platformCashRouter.get(
  "/weeks",
  validateRequest({ query: weeksQuerySchema }),
  asyncHandler(async (req, res) => sendSuccess(res, 200, "Weeks fetched successfully", await listDriverWeeks((req.query as { start?: string }).start))),
);
platformCashRouter.post(
  "/weeks/settle",
  validateRequest({ body: settleWeekSchema }),
  asyncHandler(async (req, res) => sendSuccess(res, 200, "Week settled", await settleDriverWeek(req.auth!.userId, req.body))),
);
