import { GoodsPaymentMethod, GoodsResolution } from "@prisma/client";
import { z } from "zod";

import { optionalTrimmedString, paginationQuerySchema, trimmedString } from "../../utils/validation";

const orderIds = z.array(trimmedString).min(1).max(20);
const day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 2026-12-21")
  .refine((value) => !Number.isNaN(Date.parse(`${value}T00:00:00Z`)), "Use a date like 2026-12-21");

export const payShopSchema = z.object({
  orderIds,
  method: z.nativeEnum(GoodsPaymentMethod),
  amount: z.number().nonnegative().max(10_000_000),
});

export const refundAnswerSchema = z.object({ orderIds, received: z.boolean() });

export const goodsAnswerSchema = z.object({ received: z.boolean(), paymentId: optionalTrimmedString });
export const refundGivenSchema = z.object({ paymentId: optionalTrimmedString }).default({});

export const goodsPaymentsQuerySchema = paginationQuerySchema.extend({
  state: z.enum(["open", "all"]).default("open"),
  branchId: optionalTrimmedString,
});

export const disputesQuerySchema = paginationQuerySchema;
export const resolveDisputeSchema = z.object({ outcome: z.nativeEnum(GoodsResolution), note: trimmedString });
export const weeksQuerySchema = z.object({ start: day.optional() });
export const settleWeekSchema = z.object({ driverId: trimmedString, weekStart: day, note: optionalTrimmedString });
