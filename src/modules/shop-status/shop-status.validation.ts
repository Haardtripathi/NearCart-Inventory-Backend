import { z } from "zod";

import { optionalTrimmedString, trimmedString } from "../../utils/validation";

export const shopStatusQuerySchema = z.object({
  branchId: optionalTrimmedString,
});

// Mirrors NearCart's own updateShopTodayStatusSchema (isOpen + optional free-text reason, 200
// char cap) so a payload that passes here can never bounce off NearCart's validation with a
// confusing proxied 400.
// 24h "HH:MM", same rule as NearCart's schema. Optional hours the owner confirms when opening.
const shopClockTime = z.string().trim().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use 24-hour HH:MM");

export const updateShopStatusSchema = z.object({
  branchId: optionalTrimmedString,
  isOpen: z.boolean(),
  reason: z.string().trim().max(200).optional(),
  openingTime: shopClockTime.optional(),
  closingTime: shopClockTime.optional(),
});

const shopDay = z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");

/** Same rules as NearCart's updateShopScheduleSchema. Only the fields sent are changed. */
export const updateShopScheduleSchema = z.object({
  branchId: optionalTrimmedString,
  breakTime: z
    .object({ from: shopClockTime, to: shopClockTime })
    .refine((value) => value.from !== value.to, "The break needs a start and an end")
    .nullish(),
  weeklyOffDays: z.array(z.number().int().min(0).max(6)).max(6, "Choose at most six days off").optional(),
  holidays: z
    .array(
      z
        .object({ from: shopDay, to: shopDay, reason: z.string().trim().max(60).optional() })
        .refine((value) => value.from <= value.to, "The last day is before the first"),
    )
    .max(20, "You can plan up to 20 holidays")
    .optional(),
  pauseMinutes: z.number().int().min(0).max(240).nullish(),
});

/** "I fixed it": this branch goes back to NearCart's admin. */
export const shopFixedSchema = z.object({ branchId: trimmedString });

export type UpdateShopScheduleInput = z.infer<typeof updateShopScheduleSchema>;
export type UpdateShopStatusInput = z.infer<typeof updateShopStatusSchema>;
