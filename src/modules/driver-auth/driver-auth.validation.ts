import { z } from "zod";

import { INDIAN_MOBILE_MESSAGE, toAccountPhone } from "../../utils/phone";
import { isPedalCycle } from "../driver-verification/licence-validity";
import { deviceTokenSchema, optionalEmailSchema, trimmedString } from "../../utils/validation";

const accountPhoneSchema = trimmedString
  .refine((value) => toAccountPhone(value) !== null, INDIAN_MOBILE_MESSAGE)
  .transform((value) => toAccountPhone(value) as string);

export const registerDriverSchema = z.object({
  fullName: trimmedString,
  phone: accountPhoneSchema,
  email: optionalEmailSchema,
  password: z.string().min(8),
  vehicleType: trimmedString,
  // A bicycle has none.
  vehicleNumber: z.string().trim().max(40).default(""),
  // Optional one-time store code from a shop (2026-09-24): makes this a shop-owned driver. Blank
  // is treated as not given.
  storeCode: z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z
      .string()
      .trim()
      .transform((value) => value.replace(/\s+/g, "").toUpperCase())
      .pipe(z.string().regex(/^[A-Z0-9]{6}$/, "Store code is 6 letters/numbers"))
      .optional(),
  ),
}).refine((value) => isPedalCycle(value.vehicleType) || value.vehicleNumber !== "", { path: ["vehicleNumber"], message: "Type the number on the number plate" });

export const updateDriverDetailsSchema = z.object({
  phone: accountPhoneSchema.optional(),
  vehicleType: trimmedString.pipe(z.string().max(40)).optional(),
  vehicleNumber: z.string().trim().max(40).optional(),
});

export const loginDriverSchema = z
  .object({
    phone: trimmedString.optional(),
    email: optionalEmailSchema,
    password: z.string().min(1),
  })
  .refine((value) => Boolean(value.phone || value.email), {
    message: "Either phone or email is required",
    path: ["phone"],
  });

export const refreshDriverTokenSchema = z.object({
  refreshToken: trimmedString,
});

export const logoutDriverSchema = z.object({
  refreshToken: trimmedString,
  // Optional: this phone's Expo push token, so a signed-out phone stops receiving this driver's
  // pushes ("Order cancelled — return it to the shop", offline notices…). Older apps omit it.
  expoPushToken: deviceTokenSchema.shape.expoPushToken.optional(),
});

export const deleteDriverAccountSchema = z.object({ password: z.string().min(1).max(200) });

export const sendDriverEmailOtpSchema = z.object({
  email: z.string().trim().email(),
});

export const verifyDriverEmailOtpSchema = z.object({
  email: z.string().trim().email(),
  code: z.string().trim().length(6),
});
