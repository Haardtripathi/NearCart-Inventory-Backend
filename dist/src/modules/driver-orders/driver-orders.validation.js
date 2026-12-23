"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.updateDriverLocationSchema = exports.updateDriverAvailabilitySchema = exports.couldNotDeliverSchema = exports.pickupPackageProofSchema = void 0;
const zod_1 = require("zod");
exports.pickupPackageProofSchema = zod_1.z.object({
    expectedAssignedAt: zod_1.z.string().datetime({ offset: true }),
    packageCount: zod_1.z.number().int().min(1).max(10),
    packages: zod_1.z.array(zod_1.z.object({
        number: zod_1.z.number().int().min(1).max(10),
        photoIndexes: zod_1.z.array(zod_1.z.number().int().min(0).max(4)).min(1).max(5),
    })).min(1).max(10),
});
exports.couldNotDeliverSchema = zod_1.z.object({
    reason: zod_1.z.enum(["CUSTOMER_UNREACHABLE", "WRONG_ADDRESS", "CUSTOMER_REFUSED", "OTHER"]),
});
exports.updateDriverAvailabilitySchema = zod_1.z.object({
    isAvailableForAssignment: zod_1.z.boolean(),
});
exports.updateDriverLocationSchema = zod_1.z.object({
    latitude: zod_1.z.number().min(-90).max(90),
    longitude: zod_1.z.number().min(-180).max(180),
});
