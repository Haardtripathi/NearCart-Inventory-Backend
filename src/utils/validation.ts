import { LanguageCode } from "@prisma/client";
import { z } from "zod";

// Every one of these (name, description, notes, rejectionReason, address lines, legalName, ...)
// can end up passed straight into LibreTranslate via `enrichWithAutoTranslations` /
// `syncEntityFieldTranslations` (see `utils/libreTranslate.ts`) whenever AUTO_TRANSLATE_ON_WRITE
// is true (it is in this repo's `.env`). Unlike `POST /api/translate-item`, which already caps
// its `text` field at 1000 chars specifically to bound this cost (see
// `modules/translation/translation.validation.ts`), these generic field schemas had no cap at
// all — confirmed by directly creating a product with a ~26,600-char description: the request
// took over 60 seconds (bumping into libreTranslate.ts's own 60s AbortSignal.timeout) because it
// blocked on two real synchronous translation calls (en + hi) with no length limit. Any
// authenticated user able to write a product/category/customer/sales-order/etc. could use this to
// hang a request handler for a minute+ per call, and concurrent large submissions could starve the
// shared 2-thread self-hosted LibreTranslate instance for every organization at once. 1000 chars
// mirrors the existing translate-item cap and comfortably covers real name/description/notes/
// address/reason values.
const TRIMMED_STRING_MAX_LENGTH = 1000;

export const trimmedString = z.string().trim().min(1).max(TRIMMED_STRING_MAX_LENGTH);

export const optionalTrimmedString = z.preprocess((value) => {
  if (typeof value !== "string") {
    return value;
  }

  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}, z.string().trim().min(1).max(TRIMMED_STRING_MAX_LENGTH).optional());

export const nullableTrimmedString = z.preprocess((value) => {
  if (typeof value !== "string") {
    return value;
  }

  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}, z.string().trim().min(1).max(TRIMMED_STRING_MAX_LENGTH).nullable().optional());

/** "name@bank". Empty clears it. */
export const upiIdSchema = z.preprocess(
  (value) => (typeof value === "string" ? value.trim() || null : value),
  z.string().regex(/^[a-zA-Z0-9._-]{2,100}@[a-zA-Z][a-zA-Z0-9.-]{1,60}$/, "That doesn't look like a UPI ID. It looks like name@bank").nullable(),
);

/** Food licence: 14 digits. Empty clears it. */
export const fssaiSchema = z.preprocess(
  (value) => (typeof value === "string" ? value.replace(/\s/g, "") || null : value),
  z.string().regex(/^\d{14}$/, "A food licence (FSSAI) number has 14 digits").nullable(),
);

/** GST number, e.g. 24ABCDE1234F1Z5. Empty clears it. */
export const gstinSchema = z.preprocess(
  (value) => (typeof value === "string" ? value.replace(/\s/g, "").toUpperCase() || null : value),
  z.string().regex(/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/, "That doesn't look like a GST number. It looks like 24ABCDE1234F1Z5").nullable(),
);

// `z.coerce.boolean()` is a common Zod footgun for query params: it does `Boolean(value)`, so the
// literal string "false" (any non-empty string) coerces to `true` instead of `false`. Use this for
// any boolean query/body field where a caller might legitimately send an explicit `false`.
export const strictBooleanQueryParam = z.preprocess((value) => {
  if (typeof value === "boolean") {
    return value;
  }

  if (value === "true") {
    return true;
  }

  if (value === "false") {
    return false;
  }

  return value;
}, z.boolean().optional());

export const optionalEmailSchema = z.preprocess((value) => {
  if (typeof value !== "string") {
    return value;
  }

  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed.toLowerCase();
}, z.string().email().optional());

const isEmptied = (value: unknown) => value === null || (typeof value === "string" && value.trim() === "");

function orCleared<S extends z.ZodTypeAny, C>(schema: S, cleared: C) {
  return z.unknown().transform((value, context): C | z.output<S> => {
    if (isEmptied(value)) return cleared;
    const parsed = schema.safeParse(value);
    if (parsed.success) return parsed.data;
    parsed.error.issues.forEach((issue) => context.addIssue(issue));
    return z.NEVER;
  });
}

/**
 * For edits: a field the person emptied (null or blank) becomes "", which the services store as
 * null. The plain optional schemas read blank as "leave it as it is", so a wrong phone number or
 * note could never be removed, and null was refused (the shop app sends it: saving a product
 * without a description, brand or tax rate failed from 2026-08-15 to 2026-12-26).
 */
export const clearable = <S extends z.ZodTypeAny>(schema: S) => orCleared(schema, "" as const);
export const jsonValueSchema = z.record(z.any()).or(z.array(z.any())).or(z.string()).or(z.number()).or(z.boolean()).or(z.null());

export const optionalJsonSchema = z.unknown().optional();

export const paginationQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  search: optionalTrimmedString,
});

// Upper limit for any typed quantity or amount. Mostly there for a barcode scanned into the wrong
// box: 8901030895566 units would otherwise be saved as real stock.
const MAX_DECIMAL_INPUT = 10_000_000;

export const decimalInputSchema = z
  .union([z.number(), z.string().trim().min(1)])
  // Text used to reach `new Prisma.Decimal(...)`, which throws: a 500 for a typing mistake.
  .refine((value) => Number.isFinite(Number(value)), { message: "Please enter quantities and amounts as numbers" })
  .refine((value) => !(Math.abs(Number(value)) > MAX_DECIMAL_INPUT), {
    message: "That number is too large. Check the quantity and price.",
  });

/** Money on a price tag: whole paise, so a bill never carries a fraction of one. */
export const priceInputSchema = decimalInputSchema.transform((value) => Math.round(Number(value) * 100 + 1e-6) / 100);
export const optionalPriceInputSchema = priceInputSchema.optional();
export const clearablePriceSchema = orCleared(optionalPriceInputSchema, null);

export const optionalDecimalInputSchema = decimalInputSchema.optional();
/** As `clearable`, for amounts: an emptied one becomes null. */
export const clearableDecimalSchema = orCleared(optionalDecimalInputSchema, null);

export const dateInputSchema = z.coerce.date();

/** A shop's own number: customers and drivers call it, so a landline is fine but a note is not. */
export const optionalShopPhoneSchema = optionalTrimmedString.refine(
  (value) => value === undefined || (/^\+?[\d\s\-().]+$/.test(value) && /^\d{10,13}$/.test(value.replace(/\D/g, ""))),
  { message: "Enter a valid phone number with 10 digits" },
);

export const optionalDateInputSchema = z.coerce.date().optional();

export const idParamSchema = z.object({
  id: z.string().trim().min(1),
});

export const languageCodeSchema = z.nativeEnum(LanguageCode);

// Optional pickup-point coordinates (e.g. `Branch.latitude`/`longitude`, used by
// nearest-free-driver auto-assignment). `z.coerce.number()` so a raw form input or querystring
// value still validates, but an explicit `null` is preserved (rather than coerced to 0) so a
// caller can intentionally clear a previously-set coordinate.
export const optionalLatitudeSchema = z.preprocess(
  (value) => (value === "" ? undefined : value),
  z.coerce.number().min(-90).max(90).nullable().optional(),
);

export const optionalLongitudeSchema = z.preprocess(
  (value) => (value === "" ? undefined : value),
  z.coerce.number().min(-180).max(180).nullable().optional(),
);

// Shared by both the shop-staff (`/api/users/device-token`) and driver
// (`/api/driver/device-token`) registration endpoints — same payload shape either side of the
// polymorphic DeviceToken model (see prisma schema: ownerType discriminates 'USER' vs 'DRIVER').
// The prefix check isn't load-bearing (send-time code already filters non-Expo-format tokens
// before calling Expo's API) but rejecting junk at registration gives the client immediate,
// actionable feedback instead of a silent no-op days later when a push never arrives.
export const deviceTokenSchema = z.object({
  // "fcm:…" is a phone that gets its pushes straight from Firebase: the Admin app.
  expoPushToken: trimmedString.regex(
    /^(ExponentPushToken\[.+\]|fcm:[\w:.-]{20,})$/,
    "expoPushToken must be a valid Expo push token (ExponentPushToken[...])",
  ),
  platform: z.enum(["android", "ios"]).optional(),
});

export function uniqueLanguageArraySchema<TSchema extends z.ZodTypeAny>(itemSchema: TSchema) {
  return z.array(itemSchema).superRefine((entries, ctx) => {
    const seen = new Set<string>();

    entries.forEach((entry, index) => {
      const language = (entry as { language?: string }).language;

      if (!language) {
        return;
      }

      if (seen.has(language)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate translation for language ${language}`,
          path: [index, "language"],
        });
        return;
      }

      seen.add(language);
    });
  });
}
