"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.verifyDriverEmailOtpSchema = exports.sendDriverEmailOtpSchema = exports.deleteDriverAccountSchema = exports.logoutDriverSchema = exports.refreshDriverTokenSchema = exports.loginDriverSchema = exports.updateDriverDetailsSchema = exports.registerDriverSchema = void 0;
const zod_1 = require("zod");
const phone_1 = require("../../utils/phone");
const licence_validity_1 = require("../driver-verification/licence-validity");
const validation_1 = require("../../utils/validation");
const accountPhoneSchema = validation_1.trimmedString
    .refine((value) => (0, phone_1.toAccountPhone)(value) !== null, phone_1.INDIAN_MOBILE_MESSAGE)
    .transform((value) => (0, phone_1.toAccountPhone)(value));
exports.registerDriverSchema = zod_1.z.object({
    fullName: validation_1.trimmedString,
    phone: accountPhoneSchema,
    email: validation_1.optionalEmailSchema,
    password: zod_1.z.string().min(8),
    vehicleType: validation_1.trimmedString,
    // A bicycle has none.
    vehicleNumber: zod_1.z.string().trim().max(40).default(""),
    // Optional one-time store code from a shop (2026-09-24): makes this a shop-owned driver. Blank
    // is treated as not given.
    storeCode: zod_1.z.preprocess((value) => (typeof value === "string" && value.trim() === "" ? undefined : value), zod_1.z
        .string()
        .trim()
        .transform((value) => value.replace(/\s+/g, "").toUpperCase())
        .pipe(zod_1.z.string().regex(/^[A-Z0-9]{6}$/, "Store code is 6 letters/numbers"))
        .optional()),
}).refine((value) => (0, licence_validity_1.isPedalCycle)(value.vehicleType) || value.vehicleNumber !== "", { path: ["vehicleNumber"], message: "Type the number on the number plate" });
exports.updateDriverDetailsSchema = zod_1.z.object({
    phone: accountPhoneSchema.optional(),
    vehicleType: validation_1.trimmedString.pipe(zod_1.z.string().max(40)).optional(),
    vehicleNumber: zod_1.z.string().trim().max(40).optional(),
});
exports.loginDriverSchema = zod_1.z
    .object({
    phone: validation_1.trimmedString.optional(),
    email: validation_1.optionalEmailSchema,
    password: zod_1.z.string().min(1),
})
    .refine((value) => Boolean(value.phone || value.email), {
    message: "Either phone or email is required",
    path: ["phone"],
});
exports.refreshDriverTokenSchema = zod_1.z.object({
    refreshToken: validation_1.trimmedString,
});
exports.logoutDriverSchema = zod_1.z.object({
    refreshToken: validation_1.trimmedString,
    // Optional: this phone's Expo push token, so a signed-out phone stops receiving this driver's
    // pushes ("Order cancelled — return it to the shop", offline notices…). Older apps omit it.
    expoPushToken: validation_1.deviceTokenSchema.shape.expoPushToken.optional(),
});
exports.deleteDriverAccountSchema = zod_1.z.object({ password: zod_1.z.string().min(1).max(200) });
exports.sendDriverEmailOtpSchema = zod_1.z.object({
    email: zod_1.z.string().trim().email(),
});
exports.verifyDriverEmailOtpSchema = zod_1.z.object({
    email: zod_1.z.string().trim().email(),
    code: zod_1.z.string().trim().length(6),
});
