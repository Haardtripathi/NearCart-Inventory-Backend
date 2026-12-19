import { Router, type Request } from "express";
import { OrderCaseKind } from "@prisma/client";
import { z } from "zod";

import { sendSuccess } from "../../utils/ApiResponse";
import { asyncHandler } from "../../utils/asyncHandler";
import { validateRequest } from "../../middlewares/validate.middleware";
import {
  acceptCaseAnswer,
  askAdmin,
  decideCase,
  getCase,
  getOrderHelp,
  listCases,
  openOrderCase,
  sendCustomerCaseMessage,
  sendStaffCaseMessage,
  type CaseViewer,
  type CustomerScope,
} from "./order-help.service";

const text = z.string().trim().max(500, "Please use up to 500 characters");
const messageBody = z.object({ clientId: z.string().trim().min(8).max(64), text: text.min(1, "Write a message first") });
const openBody = z.object({
  clientRequestId: z.string().trim().min(8).max(64),
  kind: z.nativeEnum(OrderCaseKind),
  items: z.array(z.object({ id: z.string().min(1), quantity: z.number().int().min(1).max(999) })).max(100).default([]),
  text: text.default(""),
  // NearCart has checked that they are this customer's own uploads.
  photos: z.array(z.string().url().max(500)).max(5).default([]),
});
const askAdminBody = z.object({ text: text.nullish() });
const decideBody = z.object({ paybackAmount: z.number().int().min(0), note: text.default("") });
const listQuery = z.object({ open: z.enum(["true", "false"]).default("true") });

/** The customer's side, reached through NearCart, which checked whose order it is. */
export function createOrderHelpRouter(scopeOf: (req: Request) => CustomerScope) {
  const router = Router({ mergeParams: true });
  router.get("/", asyncHandler(async (req, res) => sendSuccess(res, 200, "Help fetched successfully", await getOrderHelp(scopeOf(req)))));
  router.post(
    "/cases",
    validateRequest({ body: openBody }),
    asyncHandler(async (req, res) => sendSuccess(res, 201, "Report sent", await openOrderCase(scopeOf(req), req.body))),
  );
  router.post(
    "/cases/:caseId/messages",
    validateRequest({ body: messageBody }),
    asyncHandler(async (req, res) => sendSuccess(res, 201, "Message sent", await sendCustomerCaseMessage(scopeOf(req), req.params.caseId!, req.body))),
  );
  router.post(
    "/cases/:caseId/accept",
    asyncHandler(async (req, res) => sendSuccess(res, 200, "Report closed", await acceptCaseAnswer(scopeOf(req), req.params.caseId!))),
  );
  router.post(
    "/cases/:caseId/ask-nearcart",
    validateRequest({ body: askAdminBody }),
    asyncHandler(async (req, res) => sendSuccess(res, 200, "NearCart will look at it", await askAdmin(scopeOf(req), req.params.caseId!, req.body.text || null))),
  );
  return router;
}

/** The same routes for the shop and for NearCart's admins; the caller is already signed in. */
export function createCasesRouter(viewerOf: (req: Request) => CaseViewer) {
  const router = Router();
  router.get(
    "/",
    asyncHandler(async (req, res) => sendSuccess(res, 200, "Reports fetched successfully", await listCases(viewerOf(req), listQuery.parse(req.query).open === "true"))),
  );
  router.get("/:caseId", asyncHandler(async (req, res) => sendSuccess(res, 200, "Report fetched successfully", await getCase(viewerOf(req), req.params.caseId!))));
  router.post(
    "/:caseId/messages",
    validateRequest({ body: messageBody }),
    asyncHandler(async (req, res) => sendSuccess(res, 201, "Message sent", await sendStaffCaseMessage(viewerOf(req), req.params.caseId!, req.body))),
  );
  router.post(
    "/:caseId/decide",
    validateRequest({ body: decideBody }),
    asyncHandler(async (req, res) => sendSuccess(res, 200, "Answer sent", await decideCase(viewerOf(req), req.params.caseId!, req.body))),
  );
  return router;
}
