import { NotificationLogType, type Prisma } from "@prisma/client";

import { prisma } from "../../config/prisma";
import { sendPushToAdmins, sendPushToDriver, sendPushToOrgStaff } from "../../services/push-notification.service";
import { recordNotificationLog } from "../notifications/notifications.service";
import { goodsAmountOf, rupees } from "./goods-payments.rules";

// All of these are fire-and-forget: the money is recorded before anybody is told.

interface About {
  id?: string;
  salesOrderId: string;
  organizationId: string;
  branchId: string;
  driverId: string;
}

const warn = (who: string) => (error: unknown) => console.warn(`[goods-payments] Failed to tell the ${who}`, error);

/** Push to the branch's staff, plus a line in their alerts. */
export function tellShop(about: Omit<About, "driverId">, type: string, title: string, body: string): void {
  const data = { type, salesOrderId: about.salesOrderId, ...(about.id ? { paymentId: about.id } : {}) };
  void sendPushToOrgStaff(about.organizationId, { title, body, data, channelId: "order_alert" }, { branchId: about.branchId }).catch(warn("shop"));
  void recordNotificationLog(prisma, {
    organizationId: about.organizationId, branchId: about.branchId, type: NotificationLogType.GOODS_PAYMENT, title, body, data,
  }).catch(warn("shop"));
}

/** `orderId`, not `salesOrderId`: the driver apps read that key as "new delivery". */
export function tellDriver(about: Pick<About, "salesOrderId" | "driverId">, type: string, title: string, body: string): void {
  void sendPushToDriver(about.driverId, {
    title, body, data: { type, orderId: about.salesOrderId }, channelId: "order_alert",
  }).catch(warn("driver"));
}

export function tellAdmins(about: { id: string } | null, title: string, body: string): void {
  void sendPushToAdmins({ title, body, data: { type: "CASH_DISPUTE", ...(about ? { paymentId: about.id } : {}) } }).catch(warn("admins"));
}

/** Nobody could pay for this order; the shop can solve that itself. */
export function tellShopNoCash(order: { id: string; orderNumber: string; organizationId: string; branchId: string; total: Prisma.Decimal }): void {
  tellShop(
    { salesOrderId: order.id, organizationId: order.organizationId, branchId: order.branchId }, "GOODS_NO_CASH",
    "The driver had too little cash",
    `Order #${order.orderNumber} costs ${rupees(goodsAmountOf(order))} at pickup. We keep looking for a driver, or you can let the driver pay you after delivery.`,
  );
}
