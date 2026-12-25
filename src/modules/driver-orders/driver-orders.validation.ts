import { GoodsPaymentMethod } from "@prisma/client";
import { z } from "zod";

import { PICKUP_PROBLEMS } from "../../utils/roadReports";
import { upiIdSchema } from "../../utils/validation";

export const pickupPackageProofSchema = z.object({
  expectedAssignedAt: z.string().datetime({ offset: true }),
  packageCount: z.number().int().min(1).max(10),
  packages: z.array(z.object({
    number: z.number().int().min(1).max(10),
    photoIndexes: z.array(z.number().int().min(0).max(4)).min(1).max(5),
  })).min(1).max(10),
});

export type PickupPackageProof = z.infer<typeof pickupPackageProofSchema>;

export const couldNotDeliverSchema = z.object({
  reason: z.enum(["CUSTOMER_UNREACHABLE", "WRONG_ADDRESS", "CUSTOMER_REFUSED", "VEHICLE_PROBLEM", "OTHER"]),
});

// Sent with the delivery photos, so every value arrives as text.
export const deliverDetailsSchema = z.object({
  paidBy: z.nativeEnum(GoodsPaymentMethod).optional(),
  latitude: z.coerce.number().min(-90).max(90).optional(),
  longitude: z.coerce.number().min(-180).max(180).optional(),
});

export const reportDelaySchema = z.object({
  minutes: z.number().int().min(5).max(120),
  reason: z.enum(["TRAFFIC", "RAIN", "VEHICLE", "SHOP", "OTHER"]),
});
export const pickupProblemSchema = z.object({ reason: z.enum(PICKUP_PROBLEMS) });
export const sosSchema = z.object({
  kind: z.enum(["ACCIDENT", "UNSAFE", "OTHER"]),
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
});
export const driverUpiSchema = z.object({ upiId: upiIdSchema });

export const updateDriverAvailabilitySchema = z.object({
  isAvailableForAssignment: z.boolean(),
});

export const updateDriverLocationSchema = z.object({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
});
