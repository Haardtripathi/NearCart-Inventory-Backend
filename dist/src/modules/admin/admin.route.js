"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.adminRouter = void 0;
const client_1 = require("@prisma/client");
const express_1 = require("express");
const zod_1 = require("zod");
const prisma_1 = require("../../config/prisma");
const validate_middleware_1 = require("../../middlewares/validate.middleware");
const nearcart_client_1 = require("../../services/nearcart-client");
const push_notification_service_1 = require("../../services/push-notification.service");
const ApiResponse_1 = require("../../utils/ApiResponse");
const ApiError_1 = require("../../utils/ApiError");
const asyncHandler_1 = require("../../utils/asyncHandler");
const pagination_1 = require("../../utils/pagination");
const validation_1 = require("../../utils/validation");
const audit_service_1 = require("../audit/audit.service");
const notifications_service_1 = require("../notifications/notifications.service");
const platform_service_1 = require("../platform/platform.service");
const driver_account_deletion_service_1 = require("../driver-auth/driver-account-deletion.service");
const sales_orders_service_1 = require("../sales-orders/sales-orders.service");
const driver_orders_service_1 = require("../driver-orders/driver-orders.service");
const admin_drivers_1 = require("./admin.drivers");
const admin_feedback_1 = require("./admin.feedback");
const admin_shops_1 = require("./admin.shops");
/** Everything behind the NearCart Admin app that wasn't there before it. Mounted for SUPER_ADMIN only. */
exports.adminRouter = (0, express_1.Router)();
const adminOf = (req) => req.auth.userId;
const route = (message, work) => (0, asyncHandler_1.asyncHandler)(async (req, res) => (0, ApiResponse_1.sendSuccess)(res, 200, message, await work(req)));
/** The Admin app's own filters go on to NearCart as they are; it checks them. */
const queryOf = (req) => Object.fromEntries(Object.entries(req.query).filter((entry) => typeof entry[1] === "string" && entry[1] !== ""));
const nearCart = (path, id) => `/api/internal/admin/${path}${id === undefined ? "" : `/${encodeURIComponent(id)}`}`;
const reasoned = (decisions, free) => zod_1.z
    .object({ decision: zod_1.z.enum(decisions), reason: zod_1.z.string().trim().max(500).optional() })
    .superRefine((value, context) => {
    if (!value.reason && !free.includes(String(value.decision)))
        context.addIssue({ code: zod_1.z.ZodIssueCode.custom, path: ["reason"], message: "Write the reason, so they know what to do" });
});
exports.adminRouter.get("/overview", route("Overview fetched", async () => {
    const notDeleted = { NOT: { phone: { startsWith: driver_account_deletion_service_1.DELETED_DRIVER_PHONE_PREFIX } } };
    const waits = { status: client_1.DriverStatus.PENDING_VERIFICATION, ...notDeleted, OR: [{ reviewAskedAt: null }, { reviewAnsweredAt: { not: null } }] };
    const [nearcart, driversWaiting, driversFixing, drivers, driversOnline, sos, reports, chatReports, disputes, unread, noDriver, feedbackNew] = await Promise.all([
        // The driver side still works while NearCart is away.
        (0, nearcart_client_1.askNearCart)(nearCart("overview")).catch(() => null),
        prisma_1.prisma.driver.count({ where: waits }),
        prisma_1.prisma.driver.count({ where: { status: client_1.DriverStatus.PENDING_VERIFICATION, ...notDeleted, reviewAskedAt: { not: null }, reviewAnsweredAt: null } }),
        prisma_1.prisma.driver.count({ where: { status: client_1.DriverStatus.VERIFIED } }),
        prisma_1.prisma.driver.count({ where: { status: client_1.DriverStatus.VERIFIED, isAvailableForAssignment: true } }),
        prisma_1.prisma.driverSosAlert.count({ where: { resolvedAt: null } }),
        prisma_1.prisma.orderCase.count({ where: { status: client_1.OrderCaseStatus.WAITING_ADMIN } }),
        prisma_1.prisma.orderChatReport.count({ where: { reviewedAt: null } }),
        prisma_1.prisma.goodsPayment.count({ where: { disputedAt: { not: null } } }),
        prisma_1.prisma.adminAlert.count({ where: { readAt: null } }),
        prisma_1.prisma.salesOrder.count({ where: { status: client_1.SalesOrderStatus.READY, assignedDriverId: null, readyAt: { lte: new Date(Date.now() - 5 * 60_000) } } }),
        prisma_1.prisma.appFeedback.count({ where: { status: client_1.AppFeedbackStatus.NEW } }),
    ]);
    return { nearcart, driversWaiting, driversFixing, drivers, driversOnline, sos, reports, chatReports, disputes, unread, ordersWithoutDriver: noDriver, feedbackNew };
}));
// --- alerts ---
exports.adminRouter.get("/alerts", (0, validate_middleware_1.validateRequest)({ query: validation_1.paginationQuerySchema.extend({ unreadOnly: validation_1.strictBooleanQueryParam }) }), route("Alerts fetched", async (req) => {
    const query = req.query;
    const { page, limit, skip } = (0, pagination_1.getPagination)(query.page, query.limit);
    const where = query.unreadOnly ? { readAt: null } : {};
    const [items, total, unread] = await Promise.all([
        prisma_1.prisma.adminAlert.findMany({ where, orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip, take: limit }),
        prisma_1.prisma.adminAlert.count({ where }),
        prisma_1.prisma.adminAlert.count({ where: { readAt: null } }),
    ]);
    return { items, unread, pagination: (0, pagination_1.buildPagination)(page, limit, total) };
}));
exports.adminRouter.post("/alerts/read", (0, validate_middleware_1.validateRequest)({ body: zod_1.z.object({ id: validation_1.trimmedString.optional() }) }), route("Marked as read", async (req) => {
    const { count } = await prisma_1.prisma.adminAlert.updateMany({ where: { readAt: null, ...(req.body.id ? { id: req.body.id } : {}) }, data: { readAt: new Date() } });
    return { read: count };
}));
/** "Does my phone ring?" The answer says how many phones it went to. */
exports.adminRouter.post("/alerts/test", route("Test sent", async (req) => {
    const devices = await prisma_1.prisma.deviceToken.findMany({ where: { ownerType: "USER", ownerId: adminOf(req) }, select: { expoPushToken: true } });
    await (0, push_notification_service_1.sendPushToTokens)({ tokens: devices.map((device) => device.expoPushToken), title: "Test from NearCart Admin", body: "Alerts reach this phone.", data: { type: "TEST" }, channelId: "order_alert" });
    return { phones: devices.length };
}));
// --- shops ---
exports.adminRouter.get("/shops", route("Shops fetched", (req) => (0, nearcart_client_1.askNearCart)(nearCart("shops"), { query: queryOf(req) })));
exports.adminRouter.get("/unfinished-shops", route("Shops fetched", async () => ({ items: await (0, admin_shops_1.listUnfinishedShops)() })));
exports.adminRouter.post("/unfinished-shops/:branchId/list", route("Shop listed", (req) => (0, admin_shops_1.listShopNow)(adminOf(req), req.params.branchId)));
exports.adminRouter.get("/shops/:id", route("Shop fetched", (req) => (0, admin_shops_1.getAdminShop)(req.params.id)));
exports.adminRouter.patch("/shops/:id", (0, validate_middleware_1.validateRequest)({ body: zod_1.z.record(zod_1.z.unknown()) }), route("Shop saved", (req) => (0, admin_shops_1.updateAdminShop)(adminOf(req), req.params.id, req.body)));
exports.adminRouter.post("/shops/:id/decision", (0, validate_middleware_1.validateRequest)({ body: reasoned(["APPROVE", "ASK_FIX", "REJECT", "HIDE", "SHOW"], ["APPROVE", "SHOW"]) }), route("Decision saved", (req) => (0, admin_shops_1.decideAdminShop)(adminOf(req), req.params.id, req.body.decision, req.body.reason)));
exports.adminRouter.post("/shops/:id/details-decision", (0, validate_middleware_1.validateRequest)({ body: zod_1.z.object({ approve: zod_1.z.boolean() }) }), route("Decision saved", (req) => (0, admin_shops_1.decideAdminShopDetails)(adminOf(req), req.params.id, req.body.approve)));
exports.adminRouter.patch("/people/:id", (0, validate_middleware_1.validateRequest)({ body: zod_1.z.object({ fullName: validation_1.trimmedString, email: zod_1.z.string().trim().email("This email address is not right"), isActive: zod_1.z.boolean() }).partial().strict() }), route("Person saved", (req) => (0, admin_shops_1.updateShopPerson)(adminOf(req), req.params.id, req.body)));
// --- drivers ---
exports.adminRouter.get("/drivers", (0, validate_middleware_1.validateRequest)({ query: validation_1.paginationQuerySchema.extend({ status: zod_1.z.nativeEnum(client_1.DriverStatus).optional(), licence: zod_1.z.literal("ENDED").optional(), fixing: validation_1.strictBooleanQueryParam, online: validation_1.strictBooleanQueryParam }) }), route("Drivers fetched", (req) => (0, platform_service_1.listPlatformDrivers)(req.query)));
exports.adminRouter.get("/drivers/:id", route("Driver fetched", (req) => (0, admin_drivers_1.getAdminDriver)(req.params.id)));
const textOrNull = zod_1.z.string().trim().max(120).nullable();
exports.adminRouter.patch("/drivers/:id", (0, validate_middleware_1.validateRequest)({
    body: zod_1.z.object({
        fullName: validation_1.trimmedString, phone: validation_1.trimmedString, email: (0, validation_1.clearable)(validation_1.optionalEmailSchema).nullable(), vehicleType: validation_1.trimmedString, vehicleNumber: validation_1.trimmedString, upiId: validation_1.upiIdSchema,
        licenseNumber: textOrNull, licenseHolderName: textOrNull, licenseDob: textOrNull, licenseExpiry: textOrNull, vehiclePlateVerified: zod_1.z.boolean(), licenseVerified: zod_1.z.boolean(),
    }).partial().strict(),
}), route("Driver saved", (req) => (0, admin_drivers_1.updateAdminDriver)(adminOf(req), req.params.id, req.body)));
exports.adminRouter.post("/drivers/:id/decision", (0, validate_middleware_1.validateRequest)({ body: reasoned(["APPROVE", "ASK_FIX", "REJECT", "SUSPEND"], ["APPROVE"]) }), route("Decision saved", (req) => (0, admin_drivers_1.decideAdminDriver)(adminOf(req), req.params.id, req.body.decision, req.body.reason)));
// --- customers ---
exports.adminRouter.get("/customers", route("Customers fetched", (req) => (0, nearcart_client_1.askNearCart)(nearCart("customers"), { query: queryOf(req) })));
exports.adminRouter.get("/customers/:id", route("Customer fetched", async (req) => {
    const [customer, activity] = await Promise.all([(0, nearcart_client_1.askNearCart)(nearCart("customers", req.params.id)), (0, admin_shops_1.activityOf)("Customer", req.params.id)]);
    return { customer, activity };
}));
exports.adminRouter.patch("/customers/:id", (0, validate_middleware_1.validateRequest)({ body: zod_1.z.record(zod_1.z.unknown()) }), route("Customer saved", async (req) => {
    const { reason, ...edit } = req.body;
    const customer = await (0, nearcart_client_1.askNearCart)(nearCart("customers", req.params.id), { method: "PATCH", body: edit });
    await (0, audit_service_1.createAuditLog)(prisma_1.prisma, {
        actorUserId: adminOf(req), action: client_1.AuditAction.UPDATE, entityType: "Customer", entityId: req.params.id, after: edit,
        meta: { summary: `${edit.isActive === false ? "Blocked" : edit.isActive === true ? "Unblocked" : "Changed the account of"} customer ${customer.fullName}`, ...(typeof reason === "string" ? { reason } : {}) },
    });
    return { customer, activity: await (0, admin_shops_1.activityOf)("Customer", req.params.id) };
}));
// --- orders ---
const salesOrderInclude = {
    items: { include: { product: { select: { imageUrl: true } } } },
    branch: { select: { id: true, name: true, phone: true, organization: { select: { id: true, name: true, phone: true } } } },
    assignedDriver: { select: { id: true, fullName: true, phone: true, vehicleType: true, vehicleNumber: true, lastKnownLatitude: true, lastKnownLongitude: true, lastLocationAt: true } },
    cases: { select: { id: true, kind: true, status: true, createdAt: true }, orderBy: { createdAt: "desc" } },
    goodsPayments: { select: { id: true, amount: true, method: true, status: true, paidAt: true, refundStatus: true, disputeReason: true } },
    chats: { select: { id: true, kind: true, messages: { orderBy: { seq: "asc" }, select: { id: true, side: true, authorName: true, body: true, createdAt: true } } } },
};
async function getAdminOrder(id) {
    const order = await (0, nearcart_client_1.askNearCart)(nearCart("orders", id));
    const shopOrder = await prisma_1.prisma.salesOrder.findUnique({ where: { externalOrderId: order.id }, include: salesOrderInclude });
    return { order, shopOrder, activity: shopOrder ? await (0, admin_shops_1.activityOf)("SalesOrder", shopOrder.id) : [] };
}
async function shopOrderOf(orderId) {
    const order = await prisma_1.prisma.salesOrder.findUnique({ where: { externalOrderId: orderId }, select: { id: true, organizationId: true, branchId: true, orderNumber: true } });
    if (!order)
        throw ApiError_1.ApiError.conflict("The shop never got this order, so it can't be changed from here.");
    return order;
}
const noteOrder = (req, order, what, reason) => (0, audit_service_1.createAuditLog)(prisma_1.prisma, { actorUserId: adminOf(req), organizationId: order.organizationId, action: client_1.AuditAction.UPDATE, entityType: "SalesOrder", entityId: order.id, meta: { summary: `${what} order #${order.orderNumber}`, ...(reason ? { reason } : {}) } });
exports.adminRouter.get("/orders", route("Orders fetched", (req) => (0, nearcart_client_1.askNearCart)(nearCart("orders"), { query: queryOf(req) })));
exports.adminRouter.get("/orders/:id", route("Order fetched", (req) => getAdminOrder(req.params.id)));
exports.adminRouter.post("/orders/:id/cancel", (0, validate_middleware_1.validateRequest)({ body: zod_1.z.object({ reason: zod_1.z.string().trim().min(3, "Write the reason").max(500) }) }), route("Order cancelled", async (req) => {
    const order = await shopOrderOf(req.params.id);
    await (0, sales_orders_service_1.cancelSalesOrder)(order.organizationId, order.id, adminOf(req));
    await noteOrder(req, order, "Cancelled", req.body.reason);
    const notice = { title: `NearCart cancelled order #${order.orderNumber}`, body: `Reason: ${req.body.reason}. Don't pack it.`, data: { type: "ORDER_CUSTOMER_CANCELLED", salesOrderId: order.id } };
    await (0, notifications_service_1.recordNotificationLog)(prisma_1.prisma, { organizationId: order.organizationId, branchId: order.branchId, type: "ORDER_CUSTOMER_CANCELLED", ...notice });
    void (0, push_notification_service_1.sendPushToOrgStaff)(order.organizationId, { ...notice, channelId: "order_alert" }, { branchId: order.branchId }).catch((error) => console.warn(`[admin] Could not tell the shop about cancelled order ${order.id}`, error));
    return getAdminOrder(req.params.id);
}));
/** With a driver: this one. Without: the nearest free one. */
exports.adminRouter.post("/orders/:id/driver", (0, validate_middleware_1.validateRequest)({ body: zod_1.z.object({ driverId: validation_1.trimmedString.optional() }) }), route("Driver asked", async (req) => {
    const order = await shopOrderOf(req.params.id);
    if (req.body.driverId)
        await (0, sales_orders_service_1.assignDriverToSalesOrder)(order.organizationId, order.id, adminOf(req), req.body.driverId);
    else
        await (0, sales_orders_service_1.dispatchSalesOrder)(order.organizationId, order.id, adminOf(req), { mode: "NEARCART" });
    await noteOrder(req, order, req.body.driverId ? "Picked a driver for" : "Looked for a driver for");
    return getAdminOrder(req.params.id);
}));
/** The driver doesn't move: as if they had said no, so the next one is looked for at once. */
exports.adminRouter.post("/orders/:id/driver/remove", route("Driver removed", async (req) => {
    const { id } = await shopOrderOf(req.params.id);
    const order = await prisma_1.prisma.salesOrder.findUniqueOrThrow({ where: { id }, select: { id: true, organizationId: true, orderNumber: true, assignedDriverId: true, status: true } });
    if (!order.assignedDriverId)
        throw ApiError_1.ApiError.conflict("This order has no driver.");
    if (order.status !== client_1.SalesOrderStatus.READY)
        throw ApiError_1.ApiError.conflict("The driver already has the goods. Call them, or cancel the order.");
    await (0, driver_orders_service_1.declineDriverOrder)(order.assignedDriverId, order.id);
    await noteOrder(req, order, "Took the driver off");
    void (0, push_notification_service_1.sendPushToDriver)(order.assignedDriverId, {
        title: `Order #${order.orderNumber} went to another driver`, body: "NearCart changed it. Don't go to the shop for it.", data: { type: "ORDER_REMOVED" }, channelId: "order_alert",
    }).catch(() => undefined);
    return getAdminOrder(req.params.id);
}));
// --- bugs and ideas ---
exports.adminRouter.get("/feedback", (0, validate_middleware_1.validateRequest)({
    query: validation_1.paginationQuerySchema.extend({ kind: zod_1.z.nativeEnum(client_1.AppFeedbackKind).optional(), source: zod_1.z.nativeEnum(client_1.AppFeedbackSource).optional(), status: zod_1.z.nativeEnum(client_1.AppFeedbackStatus).optional() }),
}), route("Reports fetched", (req) => (0, admin_feedback_1.listAdminFeedback)(req.query)));
exports.adminRouter.get("/feedback/:id", route("Report fetched", (req) => (0, admin_feedback_1.getAdminFeedback)(req.params.id)));
exports.adminRouter.patch("/feedback/:id", (0, validate_middleware_1.validateRequest)({
    body: zod_1.z.object({
        status: zod_1.z.nativeEnum(client_1.AppFeedbackStatus),
        answer: zod_1.z.string().trim().min(1, "Write an answer first").max(1000, "An answer can have up to 1000 letters"),
        privateNote: zod_1.z.string().trim().max(1000, "A note can have up to 1000 letters"),
    }).partial().strict(),
}), route("Report saved", (req) => (0, admin_feedback_1.updateAdminFeedback)(adminOf(req), req.params.id, req.body)));
exports.adminRouter.delete("/feedback/:id", route("Report deleted", (req) => (0, admin_feedback_1.deleteAdminFeedback)(adminOf(req), req.params.id)));
// --- what the admins did ---
exports.adminRouter.get("/activity", (0, validate_middleware_1.validateRequest)({ query: validation_1.paginationQuerySchema }), route("Activity fetched", async (req) => {
    const query = req.query;
    const { page, limit, skip } = (0, pagination_1.getPagination)(query.page, query.limit);
    const where = { actorUser: { is: { platformRole: client_1.UserRole.SUPER_ADMIN } }, action: { not: client_1.AuditAction.LOGIN } };
    const [items, total] = await Promise.all([
        prisma_1.prisma.auditLog.findMany({ where, orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip, take: limit, select: { id: true, action: true, entityType: true, entityId: true, before: true, after: true, meta: true, createdAt: true, actorUser: { select: { fullName: true } }, organization: { select: { name: true } } } }),
        prisma_1.prisma.auditLog.count({ where }),
    ]);
    return { items, pagination: (0, pagination_1.buildPagination)(page, limit, total) };
}));
