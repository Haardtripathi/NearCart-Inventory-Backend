"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.reportAtDoor = reportAtDoor;
exports.reportDelay = reportDelay;
exports.reportPickupProblem = reportPickupProblem;
exports.raiseSos = raiseSos;
exports.getDriverUpi = getDriverUpi;
exports.updateDriverUpi = updateDriverUpi;
exports.sweepLateDeliveries = sweepLateDeliveries;
const client_1 = require("@prisma/client");
const env_1 = require("../../config/env");
const prisma_1 = require("../../config/prisma");
const order_event_webhook_service_1 = require("../../services/order-event-webhook.service");
const push_notification_service_1 = require("../../services/push-notification.service");
const ApiError_1 = require("../../utils/ApiError");
const mailer_1 = require("../../utils/mailer");
const orderPayment_1 = require("../../utils/orderPayment");
const roadReports_1 = require("../../utils/roadReports");
const audit_service_1 = require("../audit/audit.service");
const dispatch_service_1 = require("../dispatch/dispatch.service");
const goods_payments_ledger_1 = require("../goods-payments/goods-payments.ledger");
const notifications_service_1 = require("../notifications/notifications.service");
const driver_orders_service_1 = require("./driver-orders.service");
const shopTitle_1 = require("../../utils/shopTitle");
/** Everything here is saved before anybody is told: a message that fails must not undo it. */
const warn = (about) => (error) => console.warn(`[driver-road] ${about}`, error);
const driverName = async (driverId) => (await prisma_1.prisma.driver.findUnique({ where: { id: driverId }, select: { fullName: true } }))?.fullName ?? "The delivery partner";
/** Same tap twice, or the app's retry of a call whose answer got lost. */
const REPEAT_WINDOW_MS = 60_000;
function tellShop(order, title, body, reason) {
    const data = { salesOrderId: order.id, reason };
    void (0, push_notification_service_1.sendPushToOrgStaff)(order.organizationId, { title, body, data, channelId: "order_alert" }, { branchId: order.branchId }).catch(warn(`Could not push "${title}" for order ${order.id}`));
    void (0, notifications_service_1.recordNotificationLog)(prisma_1.prisma, {
        organizationId: order.organizationId, type: client_1.NotificationLogType.DELIVERY_PROBLEM, title, body, data,
    }).catch(warn(`Could not record "${title}" for order ${order.id}`));
}
/**
 * POST /driver/orders/:id/at-door — "I'm at the door". Rings the customer's phone, and starts the
 * wait after which "customer not reachable" is accepted. A basket from several shops is one visit:
 * all its orders are marked, and the customer is told once, with the sum to pay.
 */
async function reportAtDoor(driverId, orderId) {
    const order = await (0, driver_orders_service_1.findAssignedOrder)(driverId, orderId);
    if (order.status !== client_1.SalesOrderStatus.OUT_FOR_DELIVERY) {
        throw ApiError_1.ApiError.badRequest("Only for an order you are bringing to the customer");
    }
    const together = order.checkoutGroupId
        ? await prisma_1.prisma.salesOrder.findMany({
            where: { checkoutGroupId: order.checkoutGroupId, assignedDriverId: driverId, status: client_1.SalesOrderStatus.OUT_FOR_DELIVERY },
        })
        : [order];
    const { count } = await prisma_1.prisma.salesOrder.updateMany({
        where: { id: { in: together.map(({ id }) => id) }, assignedDriverId: driverId, status: client_1.SalesOrderStatus.OUT_FOR_DELIVERY, arrivedForDropAt: null },
        data: { arrivedForDropAt: new Date() },
    });
    if (count > 0) {
        await (0, audit_service_1.createAuditLog)(prisma_1.prisma, {
            organizationId: order.organizationId, action: client_1.AuditAction.UPDATE, entityType: "SalesOrder", entityId: order.id,
            meta: { driverId, event: "AT_DOOR" },
        });
        const bridged = order.externalOrderId ? order : together.find(({ externalOrderId }) => externalOrderId);
        if (bridged?.externalOrderId) {
            void (0, order_event_webhook_service_1.notifyOrderEvent)({
                externalOrderId: bridged.externalOrderId,
                status: bridged.status,
                eventType: "DRIVER_AT_DOOR",
                road: {
                    driverName: await driverName(driverId),
                    amountToCollect: together.reduce((sum, each) => sum + (0, orderPayment_1.computeAmountToCollect)(each), 0),
                },
            });
        }
    }
    return (0, driver_orders_service_1.serializeDriverOrder)(await (0, driver_orders_service_1.findAssignedOrder)(driverId, orderId));
}
/**
 * POST /driver/delay — "I'm running late", once for everything the driver has. Customers see the new
 * time; shops still waiting for the driver hear it too. A driver who says so is not a no-show.
 */
async function reportDelay(driverId, input) {
    const assigned = await prisma_1.prisma.salesOrder.findMany({
        where: { assignedDriverId: driverId, status: { in: [client_1.SalesOrderStatus.READY, client_1.SalesOrderStatus.OUT_FOR_DELIVERY] } },
        include: { branch: { select: shopTitle_1.shopTitleSelect } },
    });
    const accepted = await (0, driver_orders_service_1.findAcceptedAssignments)(assigned);
    const orders = assigned.filter((order) => order.status === client_1.SalesOrderStatus.OUT_FOR_DELIVERY || order.arrivedForPickupAt || accepted.has(order.id));
    if (orders.length === 0)
        throw ApiError_1.ApiError.badRequest("You have no orders on the way right now");
    const now = new Date();
    const until = new Date(now.getTime() + input.minutes * 60_000);
    const last = (0, roadReports_1.parseDelay)(orders[0].deliveryDelay);
    if (last && last.minutes === input.minutes && last.reason === input.reason && now.getTime() - last.at.getTime() < REPEAT_WINDOW_MS) {
        return { ...last, orders: orders.length };
    }
    const deliveryDelay = { reason: input.reason, minutes: input.minutes, at: now.toISOString(), until: until.toISOString() };
    await prisma_1.prisma.salesOrder.updateMany({
        where: { id: { in: orders.map(({ id }) => id) }, assignedDriverId: driverId },
        // The late warning starts over from the new time.
        data: { deliveryDelay, lateAlertLevel: 0 },
    });
    const name = await driverName(driverId);
    const why = roadReports_1.DELAY_REASONS[input.reason];
    const told = new Set();
    for (const order of orders) {
        await (0, audit_service_1.createAuditLog)(prisma_1.prisma, {
            organizationId: order.organizationId, action: client_1.AuditAction.UPDATE, entityType: "SalesOrder", entityId: order.id,
            meta: { driverId, event: "RUNNING_LATE", minutes: input.minutes, reason: input.reason },
        });
        const customer = order.checkoutGroupId ?? order.id;
        if (order.externalOrderId && !told.has(customer)) {
            told.add(customer);
            void (0, order_event_webhook_service_1.notifyOrderEvent)({
                externalOrderId: order.externalOrderId,
                status: order.status,
                eventType: "DRIVER_DELAYED",
                road: { driverName: name, minutes: input.minutes, reason: input.reason },
            });
        }
        if (order.status === client_1.SalesOrderStatus.READY && !order.arrivedForPickupAt) {
            tellShop(order, `${name} is running late`, `About ${input.minutes} minutes later for order #${order.orderNumber}: ${why}.`, "DRIVER_DELAYED");
        }
    }
    return { reason: input.reason, minutes: input.minutes, at: now, until, orders: orders.length };
}
/**
 * POST /driver/orders/:id/pickup-problem — the driver is at the shop and can't get the order.
 * NOT_READY rings the shop. CLOSED takes the order off the driver (nothing against them), stops
 * sending drivers there until the shop asks again, and lets the customer cancel right away.
 */
async function reportPickupProblem(driverId, orderId, reason) {
    const order = await (0, driver_orders_service_1.findAssignedOrder)(driverId, orderId);
    if (order.status !== client_1.SalesOrderStatus.READY || !order.arrivedForPickupAt) {
        throw ApiError_1.ApiError.badRequest("Slide \"I've reached the shop\" first");
    }
    const name = await driverName(driverId);
    const at = new Date();
    if (reason === "NOT_READY") {
        const last = (0, roadReports_1.parsePickupProblem)(order.pickupProblem);
        if (!last || at.getTime() - last.at.getTime() >= REPEAT_WINDOW_MS) {
            await prisma_1.prisma.salesOrder.updateMany({
                where: { id: order.id, assignedDriverId: driverId, status: client_1.SalesOrderStatus.READY },
                data: { pickupProblem: { reason, at: at.toISOString() } },
            });
            const minutes = Math.max(1, Math.round((at.getTime() - order.arrivedForPickupAt.getTime()) / 60_000));
            tellShop(order, `${name} is waiting for order #${order.orderNumber}`, `At your counter for ${minutes} min. Please hand the order over now.`, "DRIVER_WAITING");
        }
        return (0, driver_orders_service_1.serializeDriverOrder)(await (0, driver_orders_service_1.findAssignedOrder)(driverId, orderId));
    }
    let refunds = [];
    const updated = await prisma_1.prisma.$transaction(async (tx) => {
        const { count } = await tx.salesOrder.updateMany({
            where: { id: order.id, assignedDriverId: driverId, status: client_1.SalesOrderStatus.READY },
            data: {
                assignedDriverId: null, assignedById: null, assignedAt: null, arrivedForPickupAt: null, deliveryTripId: null,
                deliveryDelay: client_1.Prisma.DbNull,
                pickupProblem: { reason, at: at.toISOString() },
            },
        });
        if (count === 0)
            throw ApiError_1.ApiError.conflict("This order isn't yours any more");
        refunds = await (0, goods_payments_ledger_1.openGoodsRefunds)(tx, driverId, [order], "DRIVER_CHANGED");
        await (0, audit_service_1.createAuditLog)(tx, {
            organizationId: order.organizationId, action: client_1.AuditAction.ORDER_DRIVER_DECLINE, entityType: "SalesOrder", entityId: order.id,
            before: { assignedDriverId: driverId }, after: { assignedDriverId: null },
            meta: { driverId, reason: "SHOP_CLOSED" },
        });
        return tx.salesOrder.findUniqueOrThrow({ where: { id: order.id }, include: driver_orders_service_1.driverOrderInclude });
    });
    void (0, goods_payments_ledger_1.tellAboutRefunds)(refunds);
    tellShop(order, `${name} found your shop closed`, `Order #${order.orderNumber} is packed but nobody was there to hand it over. Open the order and ask for a driver again, or the customer may cancel.`, "SHOP_CLOSED");
    void (0, push_notification_service_1.sendPushToAdmins)({
        title: `Shop closed at pickup: ${(0, shopTitle_1.shopTitle)({ name: order.branch.name, organization: order.organization })}`,
        body: `${name} could not collect order #${order.orderNumber}. Call the shop${order.branch.phone ? `: ${order.branch.phone}` : ""}.`,
        data: { type: "SHOP_CLOSED", salesOrderId: order.id },
    }).catch(warn(`Could not tell admins about the closed shop of order ${order.id}`));
    if (order.externalOrderId) {
        void (0, order_event_webhook_service_1.notifyOrderEvent)({ externalOrderId: order.externalOrderId, status: updated.status, eventType: "PICKUP_FAILED" });
    }
    void (0, dispatch_service_1.refreshTrip)(order.deliveryTripId).then(() => (0, dispatch_service_1.runDispatch)("shop-closed")).catch(warn("Dispatch after a closed shop failed"));
    return (0, driver_orders_service_1.serializeDriverOrder)(updated);
}
const SOS_KINDS = { ACCIDENT: "Accident", UNSAFE: "Doesn't feel safe", OTHER: "Needs help" };
/** Pressing again within this time updates the place of the same alert. */
const SOS_REPEAT_MS = 15 * 60_000;
/** POST /driver/sos — tells every NearCart admin (push and email) and the shops of the driver's orders. */
async function raiseSos(driverId, input) {
    const driver = await prisma_1.prisma.driver.findUniqueOrThrow({ where: { id: driverId } });
    const orders = await prisma_1.prisma.salesOrder.findMany({
        where: { assignedDriverId: driverId, status: { in: [client_1.SalesOrderStatus.READY, client_1.SalesOrderStatus.OUT_FOR_DELIVERY] } },
        select: { id: true, organizationId: true, branchId: true, orderNumber: true },
    });
    const place = input.latitude != null && input.longitude != null
        ? { latitude: input.latitude, longitude: input.longitude }
        : { latitude: driver.lastKnownLatitude, longitude: driver.lastKnownLongitude };
    const open = await prisma_1.prisma.driverSosAlert.findFirst({
        where: { driverId, resolvedAt: null, createdAt: { gte: new Date(Date.now() - SOS_REPEAT_MS) } },
        orderBy: { createdAt: "desc" },
    });
    if (open) {
        const alert = await prisma_1.prisma.driverSosAlert.update({ where: { id: open.id }, data: { kind: input.kind, ...place } });
        return { id: alert.id, createdAt: alert.createdAt };
    }
    const alert = await prisma_1.prisma.driverSosAlert.create({
        data: { driverId, kind: input.kind, ...place, orderNumbers: orders.map(({ orderNumber }) => orderNumber).join(", ") || null },
    });
    const title = `SOS from driver ${driver.fullName}: ${SOS_KINDS[input.kind]}`;
    const map = place.latitude != null ? `https://www.google.com/maps/search/?api=1&query=${place.latitude},${place.longitude}` : null;
    void (0, push_notification_service_1.sendPushToAdmins)({ title, body: `Call ${driver.phone} now.`, data: { type: "DRIVER_SOS", alertId: alert.id } }).catch(warn(`Could not push SOS ${alert.id}`));
    void (async () => {
        const admins = await prisma_1.prisma.user.findMany({ where: { platformRole: "SUPER_ADMIN", isActive: true }, select: { email: true } });
        const lines = [
            `Call ${driver.fullName} now: ${driver.phone}`,
            `Vehicle: ${driver.vehicleType}, ${driver.vehicleNumber}`,
            map ? `Where: ${map}` : "The phone did not send a place.",
            orders.length > 0 ? `Orders with the driver: ${orders.map(({ orderNumber }) => orderNumber).join(", ")}` : "No orders with the driver.",
        ];
        for (const { email } of admins)
            await (0, mailer_1.sendMail)({ to: email, subject: title, ...(0, mailer_1.renderNoticeEmail)({ heading: title, lines }) });
    })().catch(warn(`Could not email SOS ${alert.id}`));
    const seen = new Set();
    for (const order of orders) {
        if (seen.has(order.branchId))
            continue;
        seen.add(order.branchId);
        tellShop(order, `${driver.fullName} needs help on the road`, `Order #${order.orderNumber} may come late or come back. Call ${driver.phone}.`, "DRIVER_SOS");
    }
    return { id: alert.id, createdAt: alert.createdAt };
}
async function getDriverUpi(driverId) {
    const driver = await prisma_1.prisma.driver.findUniqueOrThrow({ where: { id: driverId }, select: { upiId: true, fullName: true } });
    return { upiId: driver.upiId, payeeName: driver.fullName };
}
async function updateDriverUpi(driverId, upiId) {
    await prisma_1.prisma.driver.update({ where: { id: driverId }, data: { upiId } });
    return getDriverUpi(driverId);
}
const LATE_SWEEP_BATCH = 200;
const SECOND_WARNING_MS = 30 * 60_000;
/**
 * Orders that have been on the road too long, counted from pickup or from the time a "running late"
 * driver promised. First the driver and the shop hear about it, half an hour later the admins too:
 * before, an order a driver forgot (or walked away with) stayed "on its way" and nobody noticed.
 */
async function sweepLateDeliveries(now = Date.now()) {
    const lateMs = env_1.env.DELIVERY_LATE_MINUTES * 60_000;
    const orders = await prisma_1.prisma.salesOrder.findMany({
        where: { status: client_1.SalesOrderStatus.OUT_FOR_DELIVERY, assignedDriverId: { not: null }, pickedUpAt: { lt: new Date(now - lateMs) }, lateAlertLevel: { lt: 2 } },
        include: { assignedDriver: { select: { id: true, fullName: true, phone: true } }, branch: { select: shopTitle_1.shopTitleSelect } },
        orderBy: { pickedUpAt: "asc" },
        take: LATE_SWEEP_BATCH,
    });
    let warned = 0;
    for (const order of orders) {
        const driver = order.assignedDriver;
        const lateFrom = Math.max(order.pickedUpAt.getTime() + lateMs, (0, roadReports_1.parseDelay)(order.deliveryDelay)?.until.getTime() ?? 0);
        const level = now >= lateFrom + SECOND_WARNING_MS ? 2 : now >= lateFrom ? 1 : 0;
        if (level <= order.lateAlertLevel)
            continue;
        const { count } = await prisma_1.prisma.salesOrder.updateMany({
            where: { id: order.id, status: client_1.SalesOrderStatus.OUT_FOR_DELIVERY, lateAlertLevel: order.lateAlertLevel },
            data: { lateAlertLevel: level },
        });
        if (count === 0)
            continue;
        warned += 1;
        const minutes = Math.round((now - order.pickedUpAt.getTime()) / 60_000);
        void (0, push_notification_service_1.sendPushToDriver)(driver.id, {
            title: `Order #${order.orderNumber} is still open`,
            body: "Delivered? Slide to finish it. Still on the way? Tap \"I'm late\" so the customer knows.",
            data: { type: "ORDER_LATE", orderId: order.id },
            channelId: "order_alert",
        }).catch(warn(`Could not nudge the driver of order ${order.id}`));
        tellShop(order, `Order #${order.orderNumber} is not delivered yet`, `${driver.fullName} picked it up ${minutes} minutes ago. Call ${driver.phone} to ask.`, "ORDER_LATE");
        if (level === 2) {
            void (0, push_notification_service_1.sendPushToAdmins)({
                title: `Order #${order.orderNumber} is ${minutes} min on the road`,
                body: `${driver.fullName} (${driver.phone}) has it, from ${(0, shopTitle_1.shopTitle)(order.branch)}.`,
                data: { type: "ORDER_LATE", salesOrderId: order.id },
            }).catch(warn(`Could not tell admins about late order ${order.id}`));
        }
    }
    return { warned };
}
