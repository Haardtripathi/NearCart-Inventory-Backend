import { DriverStatus, SalesOrderStatus } from "@prisma/client";

import { prisma } from "../../config/prisma";
import { sendPushToDriver } from "../../services/push-notification.service";
import { forceDriverOffline } from "../driver-orders/driver-orders.service";
import { dayText, licenceEndedMessage, licenceState } from "./licence-validity";

const REMIND_DAYS = [30, 7, 1];
const REMIND_HOUR = 10;

/**
 * Every hour: a driver whose licence ended goes offline as soon as no order is in their hands. At
 * 10 in the morning: a reminder 30, 7 and 1 days before, and one on the first day after.
 */
export async function sweepLicences(now = new Date()): Promise<{ reminded: number; wentOffline: number }> {
  const drivers = await prisma.driver.findMany({
    where: { status: DriverStatus.VERIFIED, licenseExpiry: { not: null } },
    select: {
      id: true,
      vehicleType: true,
      licenseExpiry: true,
      isAvailableForAssignment: true,
      _count: { select: { assignedOrders: { where: { status: { in: [SalesOrderStatus.READY, SalesOrderStatus.OUT_FOR_DELIVERY] } } } } },
    },
  });
  const remindNow = Number(now.toLocaleString("en-GB", { hour: "2-digit", hour12: false, timeZone: "Asia/Kolkata" })) === REMIND_HOUR;
  let reminded = 0;
  let wentOffline = 0;

  for (const driver of drivers) {
    const licence = licenceState(driver, now);
    if (!licence) continue;
    if (licence.ended && driver.isAvailableForAssignment) {
      if (driver._count.assignedOrders === 0 && (await forceDriverOffline(driver.id, licenceEndedMessage(licence.endsOn)))) wentOffline += 1;
      continue;
    }
    if (!remindNow || !(REMIND_DAYS.includes(licence.daysLeft) || licence.daysLeft === -1)) continue;
    reminded += 1;
    void sendPushToDriver(driver.id, {
      title: licence.ended ? "Your driving licence has ended" : `Your driving licence ends on ${dayText(licence.endsOn)}`,
      body: licence.ended ? licenceEndedMessage(licence.endsOn) : "Add a photo of the new one under Profile, Documents. Without it you can't go online after that day.",
      data: { type: "LICENCE_ENDING" },
      channelId: "order_alert",
    }).catch(() => undefined);
  }
  return { reminded, wentOffline };
}
