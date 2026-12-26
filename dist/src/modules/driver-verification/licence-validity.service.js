"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.sweepLicences = sweepLicences;
const client_1 = require("@prisma/client");
const prisma_1 = require("../../config/prisma");
const push_notification_service_1 = require("../../services/push-notification.service");
const driver_orders_service_1 = require("../driver-orders/driver-orders.service");
const licence_validity_1 = require("./licence-validity");
const REMIND_DAYS = [30, 7, 1];
const REMIND_HOUR = 10;
/**
 * Every hour: a driver whose licence ended goes offline as soon as no order is in their hands. At
 * 10 in the morning: a reminder 30, 7 and 1 days before, and one on the first day after.
 */
async function sweepLicences(now = new Date()) {
    const drivers = await prisma_1.prisma.driver.findMany({
        where: { status: client_1.DriverStatus.VERIFIED, licenseExpiry: { not: null } },
        select: {
            id: true,
            vehicleType: true,
            licenseExpiry: true,
            isAvailableForAssignment: true,
            _count: { select: { assignedOrders: { where: { status: { in: [client_1.SalesOrderStatus.READY, client_1.SalesOrderStatus.OUT_FOR_DELIVERY] } } } } },
        },
    });
    const remindNow = Number(now.toLocaleString("en-GB", { hour: "2-digit", hour12: false, timeZone: "Asia/Kolkata" })) === REMIND_HOUR;
    let reminded = 0;
    let wentOffline = 0;
    for (const driver of drivers) {
        const licence = (0, licence_validity_1.licenceState)(driver, now);
        if (!licence)
            continue;
        if (licence.ended && driver.isAvailableForAssignment) {
            if (driver._count.assignedOrders === 0 && (await (0, driver_orders_service_1.forceDriverOffline)(driver.id, (0, licence_validity_1.licenceEndedMessage)(licence.endsOn))))
                wentOffline += 1;
            continue;
        }
        if (!remindNow || !(REMIND_DAYS.includes(licence.daysLeft) || licence.daysLeft === -1))
            continue;
        reminded += 1;
        void (0, push_notification_service_1.sendPushToDriver)(driver.id, {
            title: licence.ended ? "Your driving licence has ended" : `Your driving licence ends on ${(0, licence_validity_1.dayText)(licence.endsOn)}`,
            body: licence.ended ? (0, licence_validity_1.licenceEndedMessage)(licence.endsOn) : "Add a photo of the new one under Profile, Documents. Without it you can't go online after that day.",
            data: { type: "LICENCE_ENDING" },
            channelId: "order_alert",
        }).catch(() => undefined);
    }
    return { reminded, wentOffline };
}
