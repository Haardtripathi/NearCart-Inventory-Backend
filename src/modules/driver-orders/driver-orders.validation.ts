import { z } from "zod";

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
