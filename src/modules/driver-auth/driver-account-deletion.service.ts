import { randomUUID } from "node:crypto";

import { AuditAction, DriverStatus, GoodsPaymentStatus, Prisma, SalesOrderStatus } from "@prisma/client";
import bcrypt from "bcrypt";

import { prisma } from "../../config/prisma";
import { ApiError } from "../../utils/ApiError";
import { clearDiscardedPhotos, deleteFeedbackOf } from "../app-feedback/app-feedback.service";
import { createAuditLog } from "../audit/audit.service";
import { getDriverCashSummary } from "../goods-payments/driver-weeks.service";
import { OPEN_REFUND_STATUSES } from "../goods-payments/goods-payments.rules";
import { deleteCloudinaryImage } from "../uploads/uploads.service";

/** What a deleted driver's phone starts with; the column is required and unique. */
export const DELETED_DRIVER_PHONE_PREFIX = "deleted-";

// These log rows hold a copy of the name, phone, email or licence.
const PERSONAL_LOG_ACTIONS = [
  AuditAction.DRIVER_REGISTER, AuditAction.DRIVER_VERIFY, AuditAction.DRIVER_SUSPEND, AuditAction.DRIVER_EMAIL_VERIFY,
  AuditAction.DRIVER_VEHICLE_VERIFY, AuditAction.DRIVER_LICENSE_VERIFY,
];

const inHand = { status: { in: [SalesOrderStatus.READY, SalesOrderStatus.OUT_FOR_DELIVERY] } };

async function assertNothingOpen(driverId: string) {
  const [orders, openPayments, summary] = await Promise.all([
    prisma.salesOrder.count({ where: { assignedDriverId: driverId, ...inHand } }),
    prisma.goodsPayment.count({
      where: {
        driverId,
        OR: [
          { refundStatus: { in: OPEN_REFUND_STATUSES } },
          { refundStatus: null, status: { in: [GoodsPaymentStatus.DUE, GoodsPaymentStatus.PAID] }, resolution: null },
          { refundStatus: null, status: GoodsPaymentStatus.NOT_RECEIVED, resolution: null },
        ],
      },
    }),
    getDriverCashSummary(driverId),
  ]);
  if (orders) throw ApiError.conflict("You have an order right now. Finish it first, then delete your account.", { code: "ORDER_IN_HAND" });
  if (openPayments) {
    throw ApiError.conflict("A payment between you and a shop is still open. Close it first, then delete your account.", { code: "SHOP_PAYMENT_OPEN" });
  }
  const unsettled = [summary.week, ...summary.previousWeeks].find((week) => !week.settledAt && week.balance !== 0);
  if (unsettled) {
    const amount = `₹${Math.abs(unsettled.balance)}`;
    throw ApiError.conflict(
      `${unsettled.balance > 0 ? `NearCart still owes you ${amount}` : `You still owe NearCart ${amount}`}. You can delete your account once that week is settled.`,
      { code: "WEEK_NOT_SETTLED" },
    );
  }
}

/**
 * The driver deletes their own account (Google Play asks for this in the app). Name, phone, email,
 * vehicle, licence and both photos go; the row stays, because deliveries and payments point to it.
 */
export async function deleteDriverAccount(driverId: string, password: string) {
  const driver = await prisma.driver.findUniqueOrThrow({
    where: { id: driverId },
    select: { passwordHash: true, vehiclePhotoUrl: true, licensePhotoUrl: true },
  });
  // Not 401: the app reads that as "signed out".
  if (!(await bcrypt.compare(password, driver.passwordHash))) throw ApiError.forbidden("That password is not right.");
  await assertNothingOpen(driverId);

  const passwordHash = await bcrypt.hash(randomUUID(), 12);
  await prisma.$transaction(async (tx) => {
    // An order may have come in since the check above.
    const { count } = await tx.driver.updateMany({
      where: { id: driverId, assignedOrders: { none: inHand } },
      data: {
        fullName: "Deleted driver", phone: `${DELETED_DRIVER_PHONE_PREFIX}${driverId}`, email: null, emailVerified: false, passwordHash,
        vehicleNumber: "", status: DriverStatus.SUSPENDED, isAvailableForAssignment: false,
        lastKnownLatitude: null, lastKnownLongitude: null, lastLocationAt: null,
        vehiclePhotoUrl: null, vehiclePlateNumber: null, vehiclePlateVerified: false, vehiclePhotoClarityOk: null,
        upiId: null, licensePhotoUrl: null, licenseNumber: null, licenseHolderName: null, licenseDob: null, licenseExpiry: null,
        licenseVerified: false, licenseMatchScore: null,
        shopBranchId: null, shopJoinedAt: null,
      },
    });
    if (!count) throw ApiError.conflict("You have an order right now. Finish it first, then delete your account.", { code: "ORDER_IN_HAND" });
    await tx.driverRefreshToken.deleteMany({ where: { driverId } });
    await tx.deviceToken.deleteMany({ where: { ownerType: "DRIVER", ownerId: driverId } });
    await deleteFeedbackOf(tx, "DRIVER", driverId);
    await tx.auditLog.updateMany({
      where: { action: { in: PERSONAL_LOG_ACTIONS }, entityType: "Driver", entityId: driverId },
      data: { before: Prisma.DbNull, after: Prisma.DbNull, meta: Prisma.DbNull },
    });
    await createAuditLog(tx, { action: AuditAction.DELETE, entityType: "Driver", entityId: driverId, meta: { deletedBy: "DRIVER" } });
  });

  // After the account is gone, so a photo store that is down can't keep it open.
  for (const url of [driver.vehiclePhotoUrl, driver.licensePhotoUrl]) {
    if (!url) continue;
    const gone = await deleteCloudinaryImage(url).catch(() => false);
    if (!gone) console.warn(`[driver-account] A photo of deleted driver ${driverId} is still stored: ${url}`);
  }
  void clearDiscardedPhotos();
}
