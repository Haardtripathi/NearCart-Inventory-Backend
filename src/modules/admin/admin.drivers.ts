import { AuditAction, DriverStatus, DriverVerificationStatus, SalesOrderStatus } from "@prisma/client";

import { prisma } from "../../config/prisma";
import { sendPushToDriver } from "../../services/push-notification.service";
import { ApiError } from "../../utils/ApiError";
import { accountPhoneVariants, toAccountPhone } from "../../utils/phone";
import { isUniqueConstraintError } from "../../utils/prismaErrors";
import { shopTitle, shopTitleSelect } from "../../utils/shopTitle";
import { createAuditLog } from "../audit/audit.service";
import { hasAllPapers, isoDate, isPedalCycle, licenceState, NO_PLATE } from "../driver-verification/licence-validity";
import { driverRatings } from "../drivers/driver-ratings.service";
import { askOrRejectDriver, driverWarnings, getDriverOrThrow, serializeDriver, suspendPlatformDriver, verifyPlatformDriver } from "../platform/platform.service";
import { activityOf } from "./admin.shops";

export async function getAdminDriver(driverId: string) {
  const driver = await prisma.driver.findUnique({ where: { id: driverId }, include: { shopBranch: { select: { id: true, ...shopTitleSelect } } } });
  if (!driver) throw ApiError.notFound("Driver not found");
  const [ratings, warnings, byStatus, orders, sos, earned, activity] = await Promise.all([
    driverRatings([driverId]),
    driverWarnings([driver]),
    prisma.salesOrder.groupBy({ by: ["status"], where: { assignedDriverId: driverId }, _count: true }),
    prisma.salesOrder.findMany({
      where: { assignedDriverId: driverId },
      orderBy: { assignedAt: "desc" },
      take: 15,
      select: { id: true, orderNumber: true, externalOrderId: true, externalOrderNumber: true, status: true, total: true, assignedAt: true, deliveredAt: true, driverDeliveryFee: true, driverRating: true, branch: { select: shopTitleSelect } },
    }),
    prisma.driverSosAlert.findMany({ where: { driverId }, orderBy: { createdAt: "desc" }, take: 5 }),
    prisma.salesOrder.aggregate({ where: { assignedDriverId: driverId, status: SalesOrderStatus.DELIVERED }, _sum: { driverDeliveryFee: true } }),
    activityOf("Driver", driverId),
  ]);
  return {
    driver: {
      ...serializeDriver(driver),
      emailVerified: driver.emailVerified,
      upiId: driver.upiId,
      isOnline: driver.isAvailableForAssignment,
      lastKnownLatitude: driver.lastKnownLatitude,
      lastKnownLongitude: driver.lastKnownLongitude,
      lastLocationAt: driver.lastLocationAt,
      shopJoinedAt: driver.shopJoinedAt,
      rating: ratings.get(driverId) ?? null,
      warnings: [...new Set(warnings.get(driverId))],
    },
    shop: driver.shopBranch ? { branchId: driver.shopBranch.id, name: shopTitle(driver.shopBranch) } : null,
    orders: Object.fromEntries(byStatus.map((row) => [row.status, row._count])),
    earnedTotal: Number(earned._sum.driverDeliveryFee ?? 0),
    recentOrders: orders.map(({ branch, total, driverDeliveryFee, ...order }) => ({ ...order, shopName: shopTitle(branch), total: Number(total), fee: driverDeliveryFee === null ? null : Number(driverDeliveryFee) })),
    sos,
    activity,
  };
}

export interface DriverEdit {
  fullName?: string;
  phone?: string;
  email?: string | null;
  vehicleType?: string;
  vehicleNumber?: string;
  upiId?: string | null;
  licenseNumber?: string | null;
  licenseHolderName?: string | null;
  licenseDob?: string | null;
  licenseExpiry?: string | null;
  vehiclePlateVerified?: boolean;
  licenseVerified?: boolean;
}

export async function updateAdminDriver(adminId: string, driverId: string, edit: DriverEdit) {
  const driver = await getDriverOrThrow(driverId);
  const phone = edit.phone === undefined ? undefined : toAccountPhone(edit.phone);
  if (phone === null) throw ApiError.badRequest("Type a 10-digit mobile number");
  if (phone && (await prisma.driver.count({ where: { id: { not: driverId }, phone: { in: accountPhoneVariants(phone) } } }))) {
    throw ApiError.conflict("Another driver account uses this phone number.");
  }
  const day = (text: string | null | undefined) => {
    if (!text) return text === undefined ? undefined : null;
    const iso = isoDate(text);
    if (!iso) throw ApiError.badRequest("Type the day like 20/05/2031.");
    return iso;
  };
  const vehicleType = edit.vehicleType ?? driver.vehicleType;
  const wanted = {
    ...edit,
    phone,
    email: edit.email === undefined ? undefined : edit.email?.toLowerCase() || null,
    licenseDob: day(edit.licenseDob),
    licenseExpiry: day(edit.licenseExpiry),
    vehicleNumber: isPedalCycle(vehicleType) ? NO_PLATE : edit.vehicleNumber,
  };
  const next = Object.fromEntries(Object.entries(wanted).filter(([key, value]) => value !== undefined && value !== driver[key as keyof typeof driver])) as Partial<typeof driver>;
  if (Object.keys(next).length === 0) return getAdminDriver(driverId);

  const after = { ...driver, ...next };
  if (!isPedalCycle(after.vehicleType) && (!after.vehicleNumber || after.vehicleNumber === NO_PLATE)) throw ApiError.badRequest("Type the number on the number plate.");
  if (after.licenseVerified && licenceState(after)?.ended) {
    if (next.licenseVerified) throw ApiError.conflict("This licence has ended. Set until when it is valid first.");
    after.licenseVerified = false;
    next.licenseVerified = false;
  }
  const isChecked = hasAllPapers(after) && after.vehiclePlateVerified && (after.licenseVerified || isPedalCycle(after.vehicleType));
  const wasEnded = licenceState(driver)?.ended ?? false;
  try {
    await prisma.driver.update({
      where: { id: driverId },
      data: {
        ...next,
        // A new address still has to prove itself.
        ...(next.email === undefined ? {} : { emailVerified: false }),
        onboardingVerificationStatus: isChecked ? DriverVerificationStatus.VERIFIED : driver.onboardingVerificationStatus === DriverVerificationStatus.VERIFIED ? DriverVerificationStatus.PENDING_VERIFICATION : driver.onboardingVerificationStatus,
      },
    });
  } catch (error) {
    if (isUniqueConstraintError(error)) throw ApiError.conflict("Another driver account uses this phone number or email address.");
    throw error;
  }
  await createAuditLog(prisma, {
    actorUserId: adminId, action: AuditAction.UPDATE, entityType: "Driver", entityId: driverId,
    before: Object.fromEntries(Object.keys(next).map((key) => [key, driver[key as keyof typeof driver]])), after: next,
    meta: { summary: `Changed details of driver ${driver.fullName}` },
  });
  const isFineAgain = wasEnded && !licenceState(after)?.ended;
  void sendPushToDriver(driverId, {
    title: isFineAgain ? "Your driving licence is fine" : "NearCart changed your details",
    body: isFineAgain ? "You can go online again." : "See them under Profile. Something wrong? Contact NearCart support.",
    data: { type: isFineAgain ? "LICENCE_OK" : "DRIVER_ACCOUNT" },
    channelId: "order_alert",
  }).catch(() => undefined);
  return getAdminDriver(driverId);
}

export type DriverDecision = "APPROVE" | "ASK_FIX" | "REJECT" | "SUSPEND";

export async function decideAdminDriver(adminId: string, driverId: string, decision: DriverDecision, reason?: string) {
  if (decision === "APPROVE") await verifyPlatformDriver(adminId, driverId);
  else if (decision === "SUSPEND") {
    const driver = await getDriverOrThrow(driverId);
    if (driver.status !== DriverStatus.VERIFIED) throw ApiError.conflict("Only an approved driver can be suspended.");
    await suspendPlatformDriver(adminId, driverId, reason);
  } else await askOrRejectDriver(adminId, driverId, decision, reason!);
  return getAdminDriver(driverId);
}
