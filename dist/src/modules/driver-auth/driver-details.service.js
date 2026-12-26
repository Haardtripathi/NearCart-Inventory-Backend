"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.updateDriverDetails = updateDriverDetails;
const client_1 = require("@prisma/client");
const prisma_1 = require("../../config/prisma");
const driver_notices_service_1 = require("../../services/driver-notices.service");
const ApiError_1 = require("../../utils/ApiError");
const phone_1 = require("../../utils/phone");
const prismaErrors_1 = require("../../utils/prismaErrors");
const audit_service_1 = require("../audit/audit.service");
const licence_validity_1 = require("../driver-verification/licence-validity");
const uploads_service_1 = require("../uploads/uploads.service");
const driver_auth_service_1 = require("./driver-auth.service");
const PHONE_IN_USE = "Another driver account uses this phone number.";
const plate = (text) => text.replace(/[^a-z0-9]/gi, "").toUpperCase();
/**
 * A new SIM, or a new scooter. Not while an order is running: the customer and the shop were told the
 * old number and vehicle. The admins hear about a new vehicle, and its photo has to be taken again.
 */
async function updateDriverDetails(driverId, input) {
    const driver = await prisma_1.prisma.driver.findUniqueOrThrow({ where: { id: driverId } });
    const vehicleType = input.vehicleType ?? driver.vehicleType;
    const next = {
        phone: input.phone ?? driver.phone,
        vehicleType,
        vehicleNumber: (0, licence_validity_1.isPedalCycle)(vehicleType) ? licence_validity_1.NO_PLATE : (input.vehicleNumber ?? driver.vehicleNumber),
    };
    const newPhone = next.phone !== driver.phone;
    const newVehicle = next.vehicleType !== driver.vehicleType || plate(next.vehicleNumber) !== plate(driver.vehicleNumber);
    if (!newPhone && !newVehicle && next.vehicleNumber === driver.vehicleNumber)
        return (0, driver_auth_service_1.serializeDriver)(driver);
    if (!(0, licence_validity_1.isPedalCycle)(next.vehicleType)) {
        if (!plate(next.vehicleNumber) || next.vehicleNumber === licence_validity_1.NO_PLATE)
            throw ApiError_1.ApiError.badRequest("Type the number on the number plate.");
        if (newVehicle && (0, licence_validity_1.isPedalCycle)(driver.vehicleType) && !driver.licensePhotoUrl) {
            throw ApiError_1.ApiError.conflict("You need a driving licence for this vehicle. Add a photo of it under Documents first.", { code: "LICENCE_NEEDED" });
        }
    }
    if (newPhone && (await prisma_1.prisma.driver.count({ where: { id: { not: driverId }, phone: { in: (0, phone_1.accountPhoneVariants)(next.phone) } } }))) {
        throw ApiError_1.ApiError.conflict(PHONE_IN_USE);
    }
    const updated = await prisma_1.prisma.driver
        .updateMany({
        where: { id: driverId, assignedOrders: { none: { status: { in: [client_1.SalesOrderStatus.READY, client_1.SalesOrderStatus.OUT_FOR_DELIVERY] } } } },
        data: {
            ...next,
            ...(newVehicle
                ? {
                    vehiclePhotoUrl: null, vehiclePlateNumber: null, vehiclePlateVerified: false, vehiclePhotoClarityOk: null,
                    onboardingVerificationStatus: client_1.DriverVerificationStatus.PENDING_VERIFICATION,
                }
                : {}),
        },
    })
        .catch((error) => {
        if ((0, prismaErrors_1.isUniqueConstraintError)(error))
            throw ApiError_1.ApiError.conflict(PHONE_IN_USE);
        throw error;
    });
    if (updated.count === 0)
        throw ApiError_1.ApiError.conflict("You have an order right now. Finish it first, then change this.", { code: "ORDER_IN_HAND" });
    await (0, audit_service_1.createAuditLog)(prisma_1.prisma, {
        // One of the kinds whose copies go when the driver deletes the account.
        action: client_1.AuditAction.DRIVER_VEHICLE_VERIFY,
        entityType: "Driver",
        entityId: driverId,
        before: { phone: driver.phone, vehicleType: driver.vehicleType, vehicleNumber: driver.vehicleNumber },
        after: next,
    });
    if (newVehicle) {
        if (driver.vehiclePhotoUrl)
            void (0, uploads_service_1.deleteCloudinaryImage)(driver.vehiclePhotoUrl).catch(() => undefined);
        void (0, driver_notices_service_1.tellAdminsAboutChangedDriver)(driver, `${next.vehicleType} ${next.vehicleNumber}`.trim());
    }
    return (0, driver_auth_service_1.serializeDriver)({ ...driver, ...next });
}
