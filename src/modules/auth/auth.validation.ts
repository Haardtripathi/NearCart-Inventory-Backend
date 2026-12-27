import { BranchType, LanguageCode } from "@prisma/client";
import { z } from "zod";

import {
  languageCodeSchema,
  optionalEmailSchema,
  optionalLatitudeSchema,
  optionalLongitudeSchema,
  optionalShopPhoneSchema,
  optionalTrimmedString,
  trimmedString,
  uniqueLanguageArraySchema,
} from "../../utils/validation";

const branchInputSchema = z.object({
  code: optionalTrimmedString, // Optional - not all small stores have branch codes
  name: trimmedString,
  type: z.nativeEnum(BranchType),
  phone: optionalShopPhoneSchema,
  email: optionalEmailSchema,
  addressLine1: optionalTrimmedString,
  addressLine2: optionalTrimmedString,
  city: optionalTrimmedString,
  state: optionalTrimmedString,
  country: optionalTrimmedString,
  postalCode: optionalTrimmedString,
  // Optional at registration time — a shop owner may not have coordinates handy while signing
  // up; can be backfilled later via PATCH /branches/:id. See branches.validation.ts.
  latitude: optionalLatitudeSchema,
  longitude: optionalLongitudeSchema,
});

export const bootstrapSuperAdminSchema = z.object({
  secret: trimmedString,
  fullName: trimmedString,
  email: z.string().trim().email(),
  password: z.string().min(8),
});

export const loginSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(8),
  organizationId: optionalTrimmedString,
});

export const registerOrganizationOwnerSchema = z.object({
  fullName: trimmedString,
  email: z.string().trim().email(),
  password: z.string().min(8),
  preferredLanguage: z.nativeEnum(LanguageCode).optional(),
  name: trimmedString,
  slug: optionalTrimmedString,
  legalName: optionalTrimmedString,
  phone: optionalShopPhoneSchema,
  organizationEmail: optionalEmailSchema,
  currencyCode: optionalTrimmedString,
  timezone: optionalTrimmedString,
  defaultLanguage: z.nativeEnum(LanguageCode).optional(),
  enabledLanguages: uniqueLanguageArraySchema(languageCodeSchema).optional(),
  settings: z.unknown().optional(),
  primaryIndustryId: trimmedString,
  enabledFeatures: z.record(z.any()).optional(),
  customSettings: z.unknown().optional(),
  firstBranch: branchInputSchema,
});

export const completeAccountSetupSchema = z.object({
  token: trimmedString,
  password: z.string().min(8),
});

export const resetPasswordSchema = completeAccountSetupSchema;

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(200),
  newPassword: z.string().min(8).max(200),
  /** The phone this comes from: it goes on getting alerts. */
  expoPushToken: z.string().max(200).optional(),
});

export const deleteMyAccountSchema = z.object({ password: z.string().min(1).max(200) });

export const startEmailChangeSchema = z.object({ email: z.string().trim().email().max(200), password: z.string().min(1).max(200) });
export const finishEmailChangeSchema = z.object({ email: z.string().trim().email().max(200), code: z.string().trim().length(6) });

export const updateMyPreferencesSchema = z.object({
  preferredLanguage: z.nativeEnum(LanguageCode),
});

export const sendEmailOtpSchema = z.object({
  email: z.string().trim().email(),
});

// bcrypt only looks at the first 72 bytes.
const newPassword = z.string().min(8, "Use at least 8 characters").max(72, "Use at most 72 characters");

export const forgotPasswordSchema = z.object({ email: z.string().trim().email() });

export const resetPasswordWithCodeSchema = z.object({
  email: z.string().trim().email(),
  code: z.string().trim().length(6),
  password: newPassword,
});

export const verifyEmailOtpSchema = z.object({
  email: z.string().trim().email(),
  code: z.string().trim().length(6),
});
