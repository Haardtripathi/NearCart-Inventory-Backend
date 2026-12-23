import { z } from "zod";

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
  reason: z.enum(["CUSTOMER_UNREACHABLE", "WRONG_ADDRESS", "CUSTOMER_REFUSED", "OTHER"]),
});

export const updateDriverAvailabilitySchema = z.object({
  isAvailableForAssignment: z.boolean(),
});

export const updateDriverLocationSchema = z.object({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
});
