"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.shopFixedSchema = exports.updateShopScheduleSchema = exports.updateShopStatusSchema = exports.shopStatusQuerySchema = void 0;
const zod_1 = require("zod");
const validation_1 = require("../../utils/validation");
exports.shopStatusQuerySchema = zod_1.z.object({
    branchId: validation_1.optionalTrimmedString,
});
// Mirrors NearCart's own updateShopTodayStatusSchema (isOpen + optional free-text reason, 200
// char cap) so a payload that passes here can never bounce off NearCart's validation with a
// confusing proxied 400.
// 24h "HH:MM", same rule as NearCart's schema. Optional hours the owner confirms when opening.
const shopClockTime = zod_1.z.string().trim().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use 24-hour HH:MM");
exports.updateShopStatusSchema = zod_1.z.object({
    branchId: validation_1.optionalTrimmedString,
    isOpen: zod_1.z.boolean(),
    reason: zod_1.z.string().trim().max(200).optional(),
    openingTime: shopClockTime.optional(),
    closingTime: shopClockTime.optional(),
});
const shopDay = zod_1.z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");
/** Same rules as NearCart's updateShopScheduleSchema. Only the fields sent are changed. */
exports.updateShopScheduleSchema = zod_1.z.object({
    branchId: validation_1.optionalTrimmedString,
    breakTime: zod_1.z
        .object({ from: shopClockTime, to: shopClockTime })
        .refine((value) => value.from !== value.to, "The break needs a start and an end")
        .nullish(),
    weeklyOffDays: zod_1.z.array(zod_1.z.number().int().min(0).max(6)).max(6, "Choose at most six days off").optional(),
    holidays: zod_1.z
        .array(zod_1.z
        .object({ from: shopDay, to: shopDay, reason: zod_1.z.string().trim().max(60).optional() })
        .refine((value) => value.from <= value.to, "The last day is before the first"))
        .max(20, "You can plan up to 20 holidays")
        .optional(),
    pauseMinutes: zod_1.z.number().int().min(0).max(240).nullish(),
});
/** "I fixed it": this branch goes back to NearCart's admin. */
exports.shopFixedSchema = zod_1.z.object({ branchId: validation_1.trimmedString });
