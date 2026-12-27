import { AppFeedbackKind, AppFeedbackSource, AppFeedbackStatus, AuditAction, DriverStatus, OrderCaseStatus, Prisma, SalesOrderStatus, UserRole } from "@prisma/client";
import { Router, type Request, type Response } from "express";
import { z } from "zod";

import { prisma } from "../../config/prisma";
import { validateRequest } from "../../middlewares/validate.middleware";
import { askNearCart } from "../../services/nearcart-client";
import { sendPushToDriver, sendPushToOrgStaff, sendPushToTokens } from "../../services/push-notification.service";
import { sendSuccess } from "../../utils/ApiResponse";
import { ApiError } from "../../utils/ApiError";
import { asyncHandler } from "../../utils/asyncHandler";
import { buildPagination, getPagination } from "../../utils/pagination";
import { clearable, optionalEmailSchema, paginationQuerySchema, strictBooleanQueryParam, trimmedString, upiIdSchema } from "../../utils/validation";
import { createAuditLog } from "../audit/audit.service";
import { recordNotificationLog } from "../notifications/notifications.service";
import { listPlatformDrivers } from "../platform/platform.service";
import { DELETED_DRIVER_PHONE_PREFIX } from "../driver-auth/driver-account-deletion.service";
import { assignDriverToSalesOrder, cancelSalesOrder, dispatchSalesOrder } from "../sales-orders/sales-orders.service";
import { declineDriverOrder } from "../driver-orders/driver-orders.service";
import { decideAdminDriver, getAdminDriver, updateAdminDriver, type DriverDecision } from "./admin.drivers";
import { deleteAdminFeedback, getAdminFeedback, listAdminFeedback, updateAdminFeedback } from "./admin.feedback";
import { activityOf, decideAdminShop, decideAdminShopDetails, getAdminShop, listShopNow, listUnfinishedShops, updateAdminShop, updateShopPerson, type ShopDecision } from "./admin.shops";

/** Everything behind the NearCart Admin app that wasn't there before it. Mounted for SUPER_ADMIN only. */
export const adminRouter = Router();

const adminOf = (req: Request) => req.auth!.userId;
const route = (message: string, work: (req: Request) => Promise<unknown>) => asyncHandler(async (req: Request, res: Response) => sendSuccess(res, 200, message, await work(req)));
/** The Admin app's own filters go on to NearCart as they are; it checks them. */
const queryOf = (req: Request) => Object.fromEntries(Object.entries(req.query).filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1] !== ""));
const nearCart = (path: string, id?: string) => `/api/internal/admin/${path}${id === undefined ? "" : `/${encodeURIComponent(id)}`}`;

const reasoned = <T extends [string, ...string[]]>(decisions: T, free: Array<T[number]>) =>
  z
    .object({ decision: z.enum(decisions), reason: z.string().trim().max(500).optional() })
    .superRefine((value, context) => {
      if (!value.reason && !(free as string[]).includes(String(value.decision))) context.addIssue({ code: z.ZodIssueCode.custom, path: ["reason"], message: "Write the reason, so they know what to do" });
    });

adminRouter.get("/overview", route("Overview fetched", async () => {
  const notDeleted: Prisma.DriverWhereInput = { NOT: { phone: { startsWith: DELETED_DRIVER_PHONE_PREFIX } } };
  const waits: Prisma.DriverWhereInput = { status: DriverStatus.PENDING_VERIFICATION, ...notDeleted, OR: [{ reviewAskedAt: null }, { reviewAnsweredAt: { not: null } }] };
  const [nearcart, driversWaiting, driversFixing, drivers, driversOnline, sos, reports, chatReports, disputes, unread, noDriver, feedbackNew] = await Promise.all([
    // The driver side still works while NearCart is away.
    askNearCart<Record<string, unknown>>(nearCart("overview")).catch(() => null),
    prisma.driver.count({ where: waits }),
    prisma.driver.count({ where: { status: DriverStatus.PENDING_VERIFICATION, ...notDeleted, reviewAskedAt: { not: null }, reviewAnsweredAt: null } }),
    prisma.driver.count({ where: { status: DriverStatus.VERIFIED } }),
    prisma.driver.count({ where: { status: DriverStatus.VERIFIED, isAvailableForAssignment: true } }),
    prisma.driverSosAlert.count({ where: { resolvedAt: null } }),
    prisma.orderCase.count({ where: { status: OrderCaseStatus.WAITING_ADMIN } }),
    prisma.orderChatReport.count({ where: { reviewedAt: null } }),
    prisma.goodsPayment.count({ where: { disputedAt: { not: null } } }),
    prisma.adminAlert.count({ where: { readAt: null } }),
    prisma.salesOrder.count({ where: { status: SalesOrderStatus.READY, assignedDriverId: null, readyAt: { lte: new Date(Date.now() - 5 * 60_000) } } }),
    prisma.appFeedback.count({ where: { status: AppFeedbackStatus.NEW } }),
  ]);
  return { nearcart, driversWaiting, driversFixing, drivers, driversOnline, sos, reports, chatReports, disputes, unread, ordersWithoutDriver: noDriver, feedbackNew };
}));

// --- alerts ---
adminRouter.get("/alerts", validateRequest({ query: paginationQuerySchema.extend({ unreadOnly: strictBooleanQueryParam }) }), route("Alerts fetched", async (req) => {
  const query = req.query as unknown as { page: number; limit: number; unreadOnly?: boolean };
  const { page, limit, skip } = getPagination(query.page, query.limit);
  const where = query.unreadOnly ? { readAt: null } : {};
  const [items, total, unread] = await Promise.all([
    prisma.adminAlert.findMany({ where, orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip, take: limit }),
    prisma.adminAlert.count({ where }),
    prisma.adminAlert.count({ where: { readAt: null } }),
  ]);
  return { items, unread, pagination: buildPagination(page, limit, total) };
}));
adminRouter.post("/alerts/read", validateRequest({ body: z.object({ id: trimmedString.optional() }) }), route("Marked as read", async (req) => {
  const { count } = await prisma.adminAlert.updateMany({ where: { readAt: null, ...(req.body.id ? { id: req.body.id } : {}) }, data: { readAt: new Date() } });
  return { read: count };
}));
/** "Does my phone ring?" The answer says how many phones it went to. */
adminRouter.post("/alerts/test", route("Test sent", async (req) => {
  const devices = await prisma.deviceToken.findMany({ where: { ownerType: "USER", ownerId: adminOf(req) }, select: { expoPushToken: true } });
  await sendPushToTokens({ tokens: devices.map((device) => device.expoPushToken), title: "Test from NearCart Admin", body: "Alerts reach this phone.", data: { type: "TEST" }, channelId: "order_alert" });
  return { phones: devices.length };
}));

// --- shops ---
adminRouter.get("/shops", route("Shops fetched", (req) => askNearCart(nearCart("shops"), { query: queryOf(req) })));
adminRouter.get("/unfinished-shops", route("Shops fetched", async () => ({ items: await listUnfinishedShops() })));
adminRouter.post("/unfinished-shops/:branchId/list", route("Shop listed", (req) => listShopNow(adminOf(req), req.params.branchId!)));
adminRouter.get("/shops/:id", route("Shop fetched", (req) => getAdminShop(req.params.id!)));
adminRouter.patch("/shops/:id", validateRequest({ body: z.record(z.unknown()) }), route("Shop saved", (req) => updateAdminShop(adminOf(req), req.params.id!, req.body)));
adminRouter.post("/shops/:id/decision", validateRequest({ body: reasoned(["APPROVE", "ASK_FIX", "REJECT", "HIDE", "SHOW"], ["APPROVE", "SHOW"]) }), route("Decision saved", (req) =>
  decideAdminShop(adminOf(req), req.params.id!, req.body.decision as ShopDecision, req.body.reason)));
adminRouter.post("/shops/:id/details-decision", validateRequest({ body: z.object({ approve: z.boolean() }) }), route("Decision saved", (req) => decideAdminShopDetails(adminOf(req), req.params.id!, req.body.approve)));
adminRouter.patch("/people/:id", validateRequest({ body: z.object({ fullName: trimmedString, email: z.string().trim().email("This email address is not right"), isActive: z.boolean() }).partial().strict() }), route("Person saved", (req) =>
  updateShopPerson(adminOf(req), req.params.id!, req.body)));

// --- drivers ---
adminRouter.get("/drivers", validateRequest({ query: paginationQuerySchema.extend({ status: z.nativeEnum(DriverStatus).optional(), licence: z.literal("ENDED").optional(), fixing: strictBooleanQueryParam, online: strictBooleanQueryParam }) }), route("Drivers fetched", (req) => listPlatformDrivers(req.query as never)));
adminRouter.get("/drivers/:id", route("Driver fetched", (req) => getAdminDriver(req.params.id!)));
const textOrNull = z.string().trim().max(120).nullable();
adminRouter.patch("/drivers/:id", validateRequest({
  body: z.object({
    fullName: trimmedString, phone: trimmedString, email: clearable(optionalEmailSchema).nullable(), vehicleType: trimmedString, vehicleNumber: trimmedString, upiId: upiIdSchema,
    licenseNumber: textOrNull, licenseHolderName: textOrNull, licenseDob: textOrNull, licenseExpiry: textOrNull, vehiclePlateVerified: z.boolean(), licenseVerified: z.boolean(),
  }).partial().strict(),
}), route("Driver saved", (req) => updateAdminDriver(adminOf(req), req.params.id!, req.body)));
adminRouter.post("/drivers/:id/decision", validateRequest({ body: reasoned(["APPROVE", "ASK_FIX", "REJECT", "SUSPEND"], ["APPROVE"]) }), route("Decision saved", (req) =>
  decideAdminDriver(adminOf(req), req.params.id!, req.body.decision as DriverDecision, req.body.reason)));

// --- customers ---
adminRouter.get("/customers", route("Customers fetched", (req) => askNearCart(nearCart("customers"), { query: queryOf(req) })));
adminRouter.get("/customers/:id", route("Customer fetched", async (req) => {
  const [customer, activity] = await Promise.all([askNearCart(nearCart("customers", req.params.id!)), activityOf("Customer", req.params.id!)]);
  return { customer, activity };
}));
adminRouter.patch("/customers/:id", validateRequest({ body: z.record(z.unknown()) }), route("Customer saved", async (req) => {
  const { reason, ...edit } = req.body as Record<string, unknown>;
  const customer = await askNearCart<{ fullName: string }>(nearCart("customers", req.params.id!), { method: "PATCH", body: edit });
  await createAuditLog(prisma, {
    actorUserId: adminOf(req), action: AuditAction.UPDATE, entityType: "Customer", entityId: req.params.id!, after: edit,
    meta: { summary: `${edit.isActive === false ? "Blocked" : edit.isActive === true ? "Unblocked" : "Changed the account of"} customer ${customer.fullName}`, ...(typeof reason === "string" ? { reason } : {}) },
  });
  return { customer, activity: await activityOf("Customer", req.params.id!) };
}));

// --- orders ---
const salesOrderInclude = {
  items: { include: { product: { select: { imageUrl: true } } } },
  branch: { select: { id: true, name: true, phone: true, organization: { select: { id: true, name: true, phone: true } } } },
  assignedDriver: { select: { id: true, fullName: true, phone: true, vehicleType: true, vehicleNumber: true, lastKnownLatitude: true, lastKnownLongitude: true, lastLocationAt: true } },
  cases: { select: { id: true, kind: true, status: true, createdAt: true }, orderBy: { createdAt: "desc" as const } },
  goodsPayments: { select: { id: true, amount: true, method: true, status: true, paidAt: true, refundStatus: true, disputeReason: true } },
  chats: { select: { id: true, kind: true, messages: { orderBy: { seq: "asc" as const }, select: { id: true, side: true, authorName: true, body: true, createdAt: true } } } },
} satisfies Prisma.SalesOrderInclude;

async function getAdminOrder(id: string) {
  const order = await askNearCart<{ id: string }>(nearCart("orders", id));
  const shopOrder = await prisma.salesOrder.findUnique({ where: { externalOrderId: order.id }, include: salesOrderInclude });
  return { order, shopOrder, activity: shopOrder ? await activityOf("SalesOrder", shopOrder.id) : [] };
}
async function shopOrderOf(orderId: string) {
  const order = await prisma.salesOrder.findUnique({ where: { externalOrderId: orderId }, select: { id: true, organizationId: true, branchId: true, orderNumber: true } });
  if (!order) throw ApiError.conflict("The shop never got this order, so it can't be changed from here.");
  return order;
}
const noteOrder = (req: Request, order: { id: string; organizationId: string; orderNumber: string }, what: string, reason?: string) =>
  createAuditLog(prisma, { actorUserId: adminOf(req), organizationId: order.organizationId, action: AuditAction.UPDATE, entityType: "SalesOrder", entityId: order.id, meta: { summary: `${what} order #${order.orderNumber}`, ...(reason ? { reason } : {}) } });

adminRouter.get("/orders", route("Orders fetched", (req) => askNearCart(nearCart("orders"), { query: queryOf(req) })));
adminRouter.get("/orders/:id", route("Order fetched", (req) => getAdminOrder(req.params.id!)));
adminRouter.post("/orders/:id/cancel", validateRequest({ body: z.object({ reason: z.string().trim().min(3, "Write the reason").max(500) }) }), route("Order cancelled", async (req) => {
  const order = await shopOrderOf(req.params.id!);
  await cancelSalesOrder(order.organizationId, order.id, adminOf(req));
  await noteOrder(req, order, "Cancelled", req.body.reason);
  const notice = { title: `NearCart cancelled order #${order.orderNumber}`, body: `Reason: ${req.body.reason}. Don't pack it.`, data: { type: "ORDER_CUSTOMER_CANCELLED", salesOrderId: order.id } };
  await recordNotificationLog(prisma, { organizationId: order.organizationId, branchId: order.branchId, type: "ORDER_CUSTOMER_CANCELLED", ...notice });
  void sendPushToOrgStaff(order.organizationId, { ...notice, channelId: "order_alert" }, { branchId: order.branchId }).catch((error: unknown) =>
    console.warn(`[admin] Could not tell the shop about cancelled order ${order.id}`, error));
  return getAdminOrder(req.params.id!);
}));
/** With a driver: this one. Without: the nearest free one. */
adminRouter.post("/orders/:id/driver", validateRequest({ body: z.object({ driverId: trimmedString.optional() }) }), route("Driver asked", async (req) => {
  const order = await shopOrderOf(req.params.id!);
  if (req.body.driverId) await assignDriverToSalesOrder(order.organizationId, order.id, adminOf(req), req.body.driverId);
  else await dispatchSalesOrder(order.organizationId, order.id, adminOf(req), { mode: "NEARCART" });
  await noteOrder(req, order, req.body.driverId ? "Picked a driver for" : "Looked for a driver for");
  return getAdminOrder(req.params.id!);
}));

/** The driver doesn't move: as if they had said no, so the next one is looked for at once. */
adminRouter.post("/orders/:id/driver/remove", route("Driver removed", async (req) => {
  const { id } = await shopOrderOf(req.params.id!);
  const order = await prisma.salesOrder.findUniqueOrThrow({ where: { id }, select: { id: true, organizationId: true, orderNumber: true, assignedDriverId: true, status: true } });
  if (!order.assignedDriverId) throw ApiError.conflict("This order has no driver.");
  if (order.status !== SalesOrderStatus.READY) throw ApiError.conflict("The driver already has the goods. Call them, or cancel the order.");
  await declineDriverOrder(order.assignedDriverId, order.id);
  await noteOrder(req, order, "Took the driver off");
  void sendPushToDriver(order.assignedDriverId, {
    title: `Order #${order.orderNumber} went to another driver`, body: "NearCart changed it. Don't go to the shop for it.", data: { type: "ORDER_REMOVED" }, channelId: "order_alert",
  }).catch(() => undefined);
  return getAdminOrder(req.params.id!);
}));

// --- bugs and ideas ---
adminRouter.get("/feedback", validateRequest({
  query: paginationQuerySchema.extend({ kind: z.nativeEnum(AppFeedbackKind).optional(), source: z.nativeEnum(AppFeedbackSource).optional(), status: z.nativeEnum(AppFeedbackStatus).optional() }),
}), route("Reports fetched", (req) => listAdminFeedback(req.query as never)));
adminRouter.get("/feedback/:id", route("Report fetched", (req) => getAdminFeedback(req.params.id!)));
adminRouter.patch("/feedback/:id", validateRequest({
  body: z.object({
    status: z.nativeEnum(AppFeedbackStatus),
    answer: z.string().trim().min(1, "Write an answer first").max(1000, "An answer can have up to 1000 letters"),
    privateNote: z.string().trim().max(1000, "A note can have up to 1000 letters"),
  }).partial().strict(),
}), route("Report saved", (req) => updateAdminFeedback(adminOf(req), req.params.id!, req.body)));
adminRouter.delete("/feedback/:id", route("Report deleted", (req) => deleteAdminFeedback(adminOf(req), req.params.id!)));

// --- what the admins did ---
adminRouter.get("/activity", validateRequest({ query: paginationQuerySchema }), route("Activity fetched", async (req) => {
  const query = req.query as unknown as { page: number; limit: number };
  const { page, limit, skip } = getPagination(query.page, query.limit);
  const where: Prisma.AuditLogWhereInput = { actorUser: { is: { platformRole: UserRole.SUPER_ADMIN } }, action: { not: AuditAction.LOGIN } };
  const [items, total] = await Promise.all([
    prisma.auditLog.findMany({ where, orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip, take: limit, select: { id: true, action: true, entityType: true, entityId: true, before: true, after: true, meta: true, createdAt: true, actorUser: { select: { fullName: true } }, organization: { select: { name: true } } } }),
    prisma.auditLog.count({ where }),
  ]);
  return { items, pagination: buildPagination(page, limit, total) };
}));
