"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.settleWeekSchema = exports.weeksQuerySchema = exports.resolveDisputeSchema = exports.disputesQuerySchema = exports.goodsPaymentsQuerySchema = exports.refundGivenSchema = exports.goodsAnswerSchema = exports.refundAnswerSchema = exports.payShopSchema = void 0;
const client_1 = require("@prisma/client");
const zod_1 = require("zod");
const validation_1 = require("../../utils/validation");
const orderIds = zod_1.z.array(validation_1.trimmedString).min(1).max(20);
const day = zod_1.z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 2026-12-21")
    .refine((value) => !Number.isNaN(Date.parse(`${value}T00:00:00Z`)), "Use a date like 2026-12-21");
exports.payShopSchema = zod_1.z.object({
    orderIds,
    method: zod_1.z.nativeEnum(client_1.GoodsPaymentMethod),
    amount: zod_1.z.number().nonnegative().max(10_000_000),
});
exports.refundAnswerSchema = zod_1.z.object({ orderIds, received: zod_1.z.boolean() });
exports.goodsAnswerSchema = zod_1.z.object({ received: zod_1.z.boolean(), paymentId: validation_1.optionalTrimmedString });
exports.refundGivenSchema = zod_1.z.object({ paymentId: validation_1.optionalTrimmedString }).default({});
exports.goodsPaymentsQuerySchema = validation_1.paginationQuerySchema.extend({
    state: zod_1.z.enum(["open", "all"]).default("open"),
    branchId: validation_1.optionalTrimmedString,
});
exports.disputesQuerySchema = validation_1.paginationQuerySchema;
exports.resolveDisputeSchema = zod_1.z.object({ outcome: zod_1.z.nativeEnum(client_1.GoodsResolution), note: validation_1.trimmedString });
exports.weeksQuerySchema = zod_1.z.object({ start: day.optional() });
exports.settleWeekSchema = zod_1.z.object({ driverId: validation_1.trimmedString, weekStart: day, note: validation_1.optionalTrimmedString });
