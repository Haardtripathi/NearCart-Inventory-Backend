import { AuditAction, DriverVerificationStatus, SalesOrderStatus } from "@prisma/client";

import { prisma } from "../../config/prisma";
import { tellAdminsAboutChangedDriver } from "../../services/driver-notices.service";
import { ApiError } from "../../utils/ApiError";
import { accountPhoneVariants } from "../../utils/phone";
import { isUniqueConstraintError } from "../../utils/prismaErrors";
import { createAuditLog } from "../audit/audit.service";
import { isPedalCycle, NO_PLATE } from "../driver-verification/licence-validity";
import { deleteCloudinaryImage } from "../uploads/uploads.service";
import { serializeDriver } from "./driver-auth.service";

const PHONE_IN_USE = "Another driver account uses this phone number.";
const plate = (text: string) => text.replace(/[^a-z0-9]/gi, "").toUpperCase();

/**
 * A new SIM, or a new scooter. Not while an order is running: the customer and the shop were told the
 * old number and vehicle. The admins hear about a new vehicle, and its photo has to be taken again.
 */
export async function updateDriverDetails(driverId: string, input: { phone?: string; vehicleType?: string; vehicleNumber?: string }) {
  const driver = await prisma.driver.findUniqueOrThrow({ where: { id: driverId } });
  const vehicleType = input.vehicleType ?? driver.vehicleType;
  const next = {
    phone: input.phone ?? driver.phone,
    vehicleType,
    vehicleNumber: isPedalCycle(vehicleType) ? NO_PLATE : (input.vehicleNumber ?? driver.vehicleNumber),
  };
  const newPhone = next.phone !== driver.phone;
  const newVehicle = next.vehicleType !== driver.vehicleType || plate(next.vehicleNumber) !== plate(driver.vehicleNumber);
  if (!newPhone && !newVehicle && next.vehicleNumber === driver.vehicleNumber) return serializeDriver(driver);

  if (!isPedalCycle(next.vehicleType)) {
    if (!plate(next.vehicleNumber) || next.vehicleNumber === NO_PLATE) throw ApiError.badRequest("Type the number on the number plate.");
    if (newVehicle && isPedalCycle(driver.vehicleType) && !driver.licensePhotoUrl) {
      throw ApiError.conflict("You need a driving licence for this vehicle. Add a photo of it under Documents first.", { code: "LICENCE_NEEDED" });
    }
  }
  if (newPhone && (await prisma.driver.count({ where: { id: { not: driverId }, phone: { in: accountPhoneVariants(next.phone) } } }))) {
    throw ApiError.conflict(PHONE_IN_USE);
  }

  const updated = await prisma.driver
    .updateMany({
      where: { id: driverId, assignedOrders: { none: { status: { in: [SalesOrderStatus.READY, SalesOrderStatus.OUT_FOR_DELIVERY] } } } },
      data: {
        ...next,
        ...(newVehicle
          ? {
              vehiclePhotoUrl: null, vehiclePlateNumber: null, vehiclePlateVerified: false, vehiclePhotoClarityOk: null,
              onboardingVerificationStatus: DriverVerificationStatus.PENDING_VERIFICATION,
            }
          : {}),
      },
    })
    .catch((error: unknown) => {
      if (isUniqueConstraintError(error)) throw ApiError.conflict(PHONE_IN_USE);
      throw error;
    });
  if (updated.count === 0) throw ApiError.conflict("You have an order right now. Finish it first, then change this.", { code: "ORDER_IN_HAND" });

  await createAuditLog(prisma, {
    // One of the kinds whose copies go when the driver deletes the account.
    action: AuditAction.DRIVER_VEHICLE_VERIFY,
    entityType: "Driver",
    entityId: driverId,
    before: { phone: driver.phone, vehicleType: driver.vehicleType, vehicleNumber: driver.vehicleNumber },
    after: next,
  });
  if (newVehicle) {
    if (driver.vehiclePhotoUrl) void deleteCloudinaryImage(driver.vehiclePhotoUrl).catch(() => undefined);
    void tellAdminsAboutChangedDriver(driver, `${next.vehicleType} ${next.vehicleNumber}`.trim());
  }
  return serializeDriver({ ...driver, ...next });
}
