"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.updateDriverLocationSchema = exports.updateDriverAvailabilitySchema = exports.driverUpiSchema = exports.sosSchema = exports.pickupProblemSchema = exports.reportDelaySchema = exports.deliverDetailsSchema = exports.couldNotDeliverSchema = exports.pickupPackageProofSchema = void 0;
const client_1 = require("@prisma/client");
const zod_1 = require("zod");
const roadReports_1 = require("../../utils/roadReports");
const validation_1 = require("../../utils/validation");
exports.pickupPackageProofSchema = zod_1.z.object({
    expectedAssignedAt: zod_1.z.string().datetime({ offset: true }),
    packageCount: zod_1.z.number().int().min(1).max(10),
    packages: zod_1.z.array(zod_1.z.object({
        number: zod_1.z.number().int().min(1).max(10),
        photoIndexes: zod_1.z.array(zod_1.z.number().int().min(0).max(4)).min(1).max(5),
    })).min(1).max(10),
});
exports.couldNotDeliverSchema = zod_1.z.object({
    reason: zod_1.z.enum(["CUSTOMER_UNREACHABLE", "WRONG_ADDRESS", "CUSTOMER_REFUSED", "VEHICLE_PROBLEM", "OTHER"]),
});
// Sent with the delivery photos, so every value arrives as text.
exports.deliverDetailsSchema = zod_1.z.object({
    paidBy: zod_1.z.nativeEnum(client_1.GoodsPaymentMethod).optional(),
    latitude: zod_1.z.coerce.number().min(-90).max(90).optional(),
    longitude: zod_1.z.coerce.number().min(-180).max(180).optional(),
});
exports.reportDelaySchema = zod_1.z.object({
    minutes: zod_1.z.number().int().min(5).max(120),
    reason: zod_1.z.enum(["TRAFFIC", "RAIN", "VEHICLE", "SHOP", "OTHER"]),
});
exports.pickupProblemSchema = zod_1.z.object({ reason: zod_1.z.enum(roadReports_1.PICKUP_PROBLEMS) });
exports.sosSchema = zod_1.z.object({
    kind: zod_1.z.enum(["ACCIDENT", "UNSAFE", "OTHER"]),
    latitude: zod_1.z.number().min(-90).max(90).optional(),
    longitude: zod_1.z.number().min(-180).max(180).optional(),
});
exports.driverUpiSchema = zod_1.z.object({ upiId: validation_1.upiIdSchema });
exports.updateDriverAvailabilitySchema = zod_1.z.object({
    isAvailableForAssignment: zod_1.z.boolean(),
});
exports.updateDriverLocationSchema = zod_1.z.object({
    latitude: zod_1.z.number().min(-90).max(90),
    longitude: zod_1.z.number().min(-180).max(180),
});
