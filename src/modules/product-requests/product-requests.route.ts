import { Prisma } from "@prisma/client";
import { Router, type Request } from "express";
import { z } from "zod";

import { prisma } from "../../config/prisma";
import { READ_WRITE_STAFF_ROLES } from "../../constants/roles";
import { authenticate, requireRoles } from "../../middlewares/auth.middleware";
import { requireInternalServiceAuth } from "../../middlewares/internalService.middleware";
import { requireOrganizationContext } from "../../middlewares/org.middleware";
import { sendPushToOrgStaff } from "../../services/push-notification.service";
import { ApiError } from "../../utils/ApiError";
import { sendSuccess } from "../../utils/ApiResponse";
import { asyncHandler } from "../../utils/asyncHandler";
import { resolveBranchFilter } from "../../utils/branchAccess";
import { isUniqueConstraintError } from "../../utils/prismaErrors";
import { recordNotificationLog } from "../notifications/notifications.service";

const id = z.string().trim().max(100).regex(/^[a-zA-Z0-9_-]+$/);
const note = z.string().trim().min(1).max(500);
const photo = z.string().min(1).max(873_816);
const listQuery = z.object({ before: id.optional() });
const customerListQuery = listQuery.extend({ shopId: id.optional() });
const createBody = z.object({
  organizationId: id,
  branchId: id,
  customerId: id,
  shopId: id,
  shopName: z.string().trim().min(1).max(200),
  requestKey: z.string().regex(/^[a-zA-Z0-9-]{16,80}$/),
  note,
  photoBase64: photo,
});

const summary = {
  id: true, shopName: true, branch: { select: { name: true } }, note: true,
  reply: true, repliedAt: true, createdAt: true,
} satisfies Prisma.ProductRequestSelect;
const detailSelect = { ...summary, photoBase64: true, photoMime: true } as const;
const pageSize = 20;

function getPhotoMime(base64: string) {
  const bytes = Buffer.from(base64, "base64");
  if (bytes.length > 640 * 1024 || bytes.toString("base64") !== base64) {
    throw ApiError.badRequest("Use a photo up to 640 KB.");
  }

  if (bytes.length > 4 && bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])) &&
      bytes.subarray(-2).equals(Buffer.from([0xff, 0xd9]))) return "image/jpeg";
  if (bytes.length > 32 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) &&
      bytes.toString("ascii", 12, 16) === "IHDR" && bytes.subarray(-8, -4).toString("ascii") === "IEND") return "image/png";
  if (bytes.length > 16 && bytes.toString("ascii", 0, 4) === "RIFF" &&
      bytes.readUInt32LE(4) === bytes.length - 8 && bytes.toString("ascii", 8, 12) === "WEBP") return "image/webp";

  throw ApiError.badRequest("Choose a JPEG, PNG, or WebP photo.");
}

async function listRequests(where: Prisma.ProductRequestWhereInput, before?: string) {
  if (before && !(await prisma.productRequest.findFirst({ where: { ...where, id: before }, select: { id: true } }))) {
    throw ApiError.notFound("Product request not found");
  }

  const rows = await prisma.productRequest.findMany({
    where,
    select: summary,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: pageSize + 1,
    ...(before && { cursor: { id: before }, skip: 1 }),
  });
  const items = rows.slice(0, pageSize);
  return { items, nextCursor: rows.length > pageSize ? items.at(-1)!.id : null };
}

async function getRequest(where: Prisma.ProductRequestWhereInput) {
  const row = await prisma.productRequest.findFirst({ where, select: detailSelect });
  if (!row) throw ApiError.notFound("Product request not found");
  const { photoBase64, photoMime, ...item } = row;
  return { ...item, photoDataUrl: `data:${photoMime};base64,${photoBase64}` };
}

export const internalProductRequestsRouter = Router();
internalProductRequestsRouter.use(requireInternalServiceAuth);

internalProductRequestsRouter.post("/", asyncHandler(async (req, res) => {
  const input = createBody.parse(req.body);
  const photoMime = getPhotoMime(input.photoBase64);
  const { customerId, shopId, requestKey, organizationId, branchId } = input;
  const key = { customerId_shopId_requestKey: { customerId, shopId, requestKey } };
  const findExisting = () => prisma.productRequest.findUnique({
    where: key, select: { id: true, note: true, photoBase64: true },
  });
  const replay = (existing: NonNullable<Awaited<ReturnType<typeof findExisting>>>) => {
    if (existing.note !== input.note || existing.photoBase64 !== input.photoBase64) {
      throw ApiError.conflict("This request was already sent. Open your requests to see it.");
    }
    return sendSuccess(res, 200, "Request sent", { id: existing.id });
  };
  const existing = await findExisting();
  if (existing) return replay(existing);

  const title = "New product request";
  const body = "A customer sent a photo and asked about an item.";
  try {
    const created = await prisma.$transaction(async (tx) => {
      const branch = await tx.branch.findFirst({
        where: { id: branchId, organizationId, isActive: true, deletedAt: null, organization: { status: "ACTIVE", deletedAt: null } },
        select: { id: true },
      });
      if (!branch) throw ApiError.notFound("Active branch not found for this organization");

      const request = await tx.productRequest.create({ data: { ...input, photoMime }, select: { id: true } });
      await recordNotificationLog(tx, {
        organizationId, branchId, type: "PRODUCT_REQUEST", title, body, data: { productRequestId: request.id },
      });
      return request;
    });
    void sendPushToOrgStaff(organizationId, {
      title, body, data: { type: "PRODUCT_REQUEST", productRequestId: created.id, organizationId },
    }, { branchId }).catch((error: unknown) => {
      console.warn("[product requests] Staff push failed", error);
    });
    return sendSuccess(res, 201, "Request sent", created);
  } catch (error) {
    // A retry may arrive while the original transaction is committing.
    if (error instanceof Prisma.PrismaClientKnownRequestError && isUniqueConstraintError(error)) {
      const duplicate = await findExisting();
      if (duplicate) return replay(duplicate);
    }
    throw error;
  }
}));

internalProductRequestsRouter.get("/customers/:customerId", asyncHandler(async (req, res) => {
  const { before, shopId } = customerListQuery.parse(req.query);
  const customerId = id.parse(req.params.customerId);
  return sendSuccess(res, 200, "Product requests", await listRequests({ customerId, shopId }, before));
}));
internalProductRequestsRouter.get("/customers/:customerId/:id", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  return sendSuccess(res, 200, "Product request", await getRequest({
    customerId: id.parse(req.params.customerId), id: id.parse(req.params.id),
  }));
}));

export const staffProductRequestsRouter = Router();
staffProductRequestsRouter.use(authenticate, requireOrganizationContext, requireRoles(...READ_WRITE_STAFF_ROLES));
staffProductRequestsRouter.use((_req, res, next) => {
  res.set("Cache-Control", "private, no-store");
  next();
});

function staffScope(req: Request): Prisma.ProductRequestWhereInput {
  const branchIds = resolveBranchFilter(req.membership?.branchAccess);
  return {
    organizationId: req.activeOrganization!.id,
    ...(Array.isArray(branchIds) && { branchId: { in: branchIds } }),
  };
}

staffProductRequestsRouter.get("/", asyncHandler(async (req, res) => {
  const { before } = listQuery.parse(req.query);
  return sendSuccess(res, 200, "Product requests", await listRequests(staffScope(req), before));
}));
staffProductRequestsRouter.get("/:id", asyncHandler(async (req, res) => {
  return sendSuccess(res, 200, "Product request", await getRequest({ ...staffScope(req), id: id.parse(req.params.id) }));
}));
staffProductRequestsRouter.patch("/:id/reply", asyncHandler(async (req, res) => {
  const where = { ...staffScope(req), id: id.parse(req.params.id) };
  const { reply } = z.object({ reply: note }).parse(req.body);
  const { count } = await prisma.productRequest.updateMany({
    where: { ...where, reply: null },
    data: { reply, repliedAt: new Date() },
  });
  const row = await prisma.productRequest.findFirst({ where, select: summary });
  if (!row) throw ApiError.notFound("Product request not found");
  if (!count && row.reply !== reply) throw ApiError.conflict("This request already has a reply.");
  return sendSuccess(res, 200, "Reply sent", row);
}));
