"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.verifyEmailOtpSchema = exports.resetPasswordWithCodeSchema = exports.forgotPasswordSchema = exports.sendEmailOtpSchema = exports.updateMyPreferencesSchema = exports.finishEmailChangeSchema = exports.startEmailChangeSchema = exports.deleteMyAccountSchema = exports.changePasswordSchema = exports.resetPasswordSchema = exports.completeAccountSetupSchema = exports.registerOrganizationOwnerSchema = exports.loginSchema = exports.bootstrapSuperAdminSchema = void 0;
const client_1 = require("@prisma/client");
const zod_1 = require("zod");
const validation_1 = require("../../utils/validation");
const branchInputSchema = zod_1.z.object({
    code: validation_1.optionalTrimmedString, // Optional - not all small stores have branch codes
    name: validation_1.trimmedString,
    type: zod_1.z.nativeEnum(client_1.BranchType),
    phone: validation_1.optionalShopPhoneSchema,
    email: validation_1.optionalEmailSchema,
    addressLine1: validation_1.optionalTrimmedString,
    addressLine2: validation_1.optionalTrimmedString,
    city: validation_1.optionalTrimmedString,
    state: validation_1.optionalTrimmedString,
    country: validation_1.optionalTrimmedString,
    postalCode: validation_1.optionalTrimmedString,
    // Optional at registration time — a shop owner may not have coordinates handy while signing
    // up; can be backfilled later via PATCH /branches/:id. See branches.validation.ts.
    latitude: validation_1.optionalLatitudeSchema,
    longitude: validation_1.optionalLongitudeSchema,
});
exports.bootstrapSuperAdminSchema = zod_1.z.object({
    secret: validation_1.trimmedString,
    fullName: validation_1.trimmedString,
    email: zod_1.z.string().trim().email(),
    password: zod_1.z.string().min(8),
});
exports.loginSchema = zod_1.z.object({
    email: zod_1.z.string().trim().email(),
    password: zod_1.z.string().min(8),
    organizationId: validation_1.optionalTrimmedString,
});
exports.registerOrganizationOwnerSchema = zod_1.z.object({
    fullName: validation_1.trimmedString,
    email: zod_1.z.string().trim().email(),
    password: zod_1.z.string().min(8),
    preferredLanguage: zod_1.z.nativeEnum(client_1.LanguageCode).optional(),
    name: validation_1.trimmedString,
    slug: validation_1.optionalTrimmedString,
    legalName: validation_1.optionalTrimmedString,
    phone: validation_1.optionalShopPhoneSchema,
    organizationEmail: validation_1.optionalEmailSchema,
    currencyCode: validation_1.optionalTrimmedString,
    timezone: validation_1.optionalTrimmedString,
    defaultLanguage: zod_1.z.nativeEnum(client_1.LanguageCode).optional(),
    enabledLanguages: (0, validation_1.uniqueLanguageArraySchema)(validation_1.languageCodeSchema).optional(),
    settings: zod_1.z.unknown().optional(),
    primaryIndustryId: validation_1.trimmedString,
    enabledFeatures: zod_1.z.record(zod_1.z.any()).optional(),
    customSettings: zod_1.z.unknown().optional(),
    firstBranch: branchInputSchema,
});
exports.completeAccountSetupSchema = zod_1.z.object({
    token: validation_1.trimmedString,
    password: zod_1.z.string().min(8),
});
exports.resetPasswordSchema = exports.completeAccountSetupSchema;
exports.changePasswordSchema = zod_1.z.object({
    currentPassword: zod_1.z.string().min(1).max(200),
    newPassword: zod_1.z.string().min(8).max(200),
    /** The phone this comes from: it goes on getting alerts. */
    expoPushToken: zod_1.z.string().max(200).optional(),
});
exports.deleteMyAccountSchema = zod_1.z.object({ password: zod_1.z.string().min(1).max(200) });
exports.startEmailChangeSchema = zod_1.z.object({ email: zod_1.z.string().trim().email().max(200), password: zod_1.z.string().min(1).max(200) });
exports.finishEmailChangeSchema = zod_1.z.object({ email: zod_1.z.string().trim().email().max(200), code: zod_1.z.string().trim().length(6) });
exports.updateMyPreferencesSchema = zod_1.z.object({
    preferredLanguage: zod_1.z.nativeEnum(client_1.LanguageCode),
});
exports.sendEmailOtpSchema = zod_1.z.object({
    email: zod_1.z.string().trim().email(),
});
// bcrypt only looks at the first 72 bytes.
const newPassword = zod_1.z.string().min(8, "Use at least 8 characters").max(72, "Use at most 72 characters");
exports.forgotPasswordSchema = zod_1.z.object({ email: zod_1.z.string().trim().email() });
exports.resetPasswordWithCodeSchema = zod_1.z.object({
    email: zod_1.z.string().trim().email(),
    code: zod_1.z.string().trim().length(6),
    password: newPassword,
});
exports.verifyEmailOtpSchema = zod_1.z.object({
    email: zod_1.z.string().trim().email(),
    code: zod_1.z.string().trim().length(6),
});
