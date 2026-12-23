"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.tellShop = tellShop;
exports.tellDriver = tellDriver;
exports.tellAdmins = tellAdmins;
exports.tellShopNoCash = tellShopNoCash;
const client_1 = require("@prisma/client");
const prisma_1 = require("../../config/prisma");
const push_notification_service_1 = require("../../services/push-notification.service");
const notifications_service_1 = require("../notifications/notifications.service");
const goods_payments_rules_1 = require("./goods-payments.rules");
const warn = (who) => (error) => console.warn(`[goods-payments] Failed to tell the ${who}`, error);
/** Push to the branch's staff, plus a line in their alerts. */
function tellShop(about, type, title, body) {
    const data = { type, salesOrderId: about.salesOrderId, ...(about.id ? { paymentId: about.id } : {}) };
    void (0, push_notification_service_1.sendPushToOrgStaff)(about.organizationId, { title, body, data, channelId: "order_alert" }, { branchId: about.branchId }).catch(warn("shop"));
    void (0, notifications_service_1.recordNotificationLog)(prisma_1.prisma, {
        organizationId: about.organizationId, branchId: about.branchId, type: client_1.NotificationLogType.GOODS_PAYMENT, title, body, data,
    }).catch(warn("shop"));
}
/** `orderId`, not `salesOrderId`: the driver apps read that key as "new delivery". */
function tellDriver(about, type, title, body) {
    void (0, push_notification_service_1.sendPushToDriver)(about.driverId, {
        title, body, data: { type, orderId: about.salesOrderId }, channelId: "order_alert",
    }).catch(warn("driver"));
}
function tellAdmins(about, title, body) {
    void (0, push_notification_service_1.sendPushToAdmins)({ title, body, data: { type: "CASH_DISPUTE", ...(about ? { paymentId: about.id } : {}) } }).catch(warn("admins"));
}
/** Nobody could pay for this order; the shop can solve that itself. */
function tellShopNoCash(order) {
    tellShop({ salesOrderId: order.id, organizationId: order.organizationId, branchId: order.branchId }, "GOODS_NO_CASH", "The driver had too little cash", `Order #${order.orderNumber} costs ${(0, goods_payments_rules_1.rupees)((0, goods_payments_rules_1.goodsAmountOf)(order))} at pickup. We keep looking for a driver, or you can let the driver pay you after delivery.`);
}
