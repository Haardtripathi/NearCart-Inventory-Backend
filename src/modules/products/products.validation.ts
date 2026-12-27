import { ProductStatus, ProductType, TrackMethod } from "@prisma/client";
import { z } from "zod";

import {
  clearable,
  clearableDecimalSchema,
  clearablePriceSchema,
  decimalInputSchema,
  languageCodeSchema,
  optionalDecimalInputSchema,
  optionalPriceInputSchema,
  priceInputSchema,
  optionalTrimmedString,
  paginationQuerySchema,
  strictBooleanQueryParam,
  trimmedString,
  uniqueLanguageArraySchema,
} from "../../utils/validation";

const productTranslationSchema = z.object({
  language: languageCodeSchema,
  name: trimmedString,
  description: optionalTrimmedString,
});

const variantTranslationSchema = z.object({
  language: languageCodeSchema,
  name: trimmedString,
});

const variantInputSchema = z.object({
  name: optionalTrimmedString,
  sku: trimmedString,
  barcode: optionalTrimmedString,
  attributes: z.unknown().optional(),
  costPrice: decimalInputSchema,
  sellingPrice: priceInputSchema,
  mrp: optionalPriceInputSchema,
  reorderLevel: optionalDecimalInputSchema,
  minStockLevel: optionalDecimalInputSchema,
  maxStockLevel: optionalDecimalInputSchema,
  weight: optionalDecimalInputSchema,
  unitId: optionalTrimmedString,
  isDefault: z.boolean().optional(),
  isActive: z.boolean().optional(),
  imageUrl: optionalTrimmedString,
  customFields: z.unknown().optional(),
  metadata: z.unknown().optional(),
  translations: uniqueLanguageArraySchema(variantTranslationSchema).optional(),
  skipAutoTranslate: z.boolean().optional(),
});

/** The mark on the pack. Eggs count as non-veg, as on Indian packs. */
export const FOOD_TYPES = ["VEG", "NON_VEG"] as const;
export const MAX_MORE_PHOTOS = 5;

const productBaseSchema = z.object({
  categoryId: optionalTrimmedString,
  brandId: optionalTrimmedString,
  taxRateId: optionalTrimmedString,
  industryId: optionalTrimmedString,
  name: trimmedString,
  slug: optionalTrimmedString,
  description: optionalTrimmedString,
  productType: z.nativeEnum(ProductType),
  status: z.nativeEnum(ProductStatus).optional(),
  hasVariants: z.boolean().optional(),
  trackInventory: z.boolean().optional(),
  allowBackorder: z.boolean().optional(),
  allowNegativeStock: z.boolean().optional(),
  shopOnly: z.boolean().optional(),
  maxPerOrder: z.number().int().min(1).max(999).nullable().optional(),
  foodType: z.enum(FOOD_TYPES).nullable().optional(),
  morePhotos: z.array(z.string().trim().url()).max(MAX_MORE_PHOTOS).optional(),
  trackMethod: z.nativeEnum(TrackMethod).optional(),
  primaryUnitId: optionalTrimmedString,
  imageUrl: optionalTrimmedString,
  tags: z.unknown().optional(),
  customFields: z.unknown().optional(),
  metadata: z.unknown().optional(),
  translations: uniqueLanguageArraySchema(productTranslationSchema).optional(),
  // Lets the client skip the outbound LibreTranslate call for this request — see
  // utils/autoTranslate.ts's enrichWithAutoTranslations. Defaults to false (unchanged behavior).
  skipAutoTranslate: z.boolean().optional(),
});

export const productQuerySchema = paginationQuerySchema.extend({
  status: z.nativeEnum(ProductStatus).optional(),
  categoryId: optionalTrimmedString,
  brandId: optionalTrimmedString,
  // strictBooleanQueryParam (not z.coerce.boolean()): the latter treats the query string
  // "false" as truthy (Boolean("false") === true), which inverted the "Simple only" filter —
  // ?hasVariants=false was silently behaving identically to ?hasVariants=true.
  hasVariants: strictBooleanQueryParam,
  lang: optionalTrimmedString,
});

export const createProductSchema = productBaseSchema.extend({
  defaultVariant: variantInputSchema.optional(),
  variants: z.array(variantInputSchema).min(1).optional(),
});

const clearableText = clearable(optionalTrimmedString);

const columnNumber = z.number().int().min(0).max(59).optional();
/** `columns` arrives as text beside the file: which column the shop says holds what. */
export const readPriceListSchema = z.object({
  branchId: trimmedString,
  columns: z
    .string()
    .max(500)
    .optional()
    .transform((text, context) => {
      if (!text) return undefined;
      try {
        return JSON.parse(text) as unknown;
      } catch {
        context.addIssue({ code: z.ZodIssueCode.custom, message: "Choose the columns again" });
        return z.NEVER;
      }
    })
    .pipe(z.object({ name: columnNumber, size: columnNumber, barcode: columnNumber, code: columnNumber, price: columnNumber, mrp: columnNumber, cost: columnNumber, stock: columnNumber }).optional()),
});

const amount = z.number().finite().min(0).max(10_000_000).nullable().optional();
export const applyPriceListSchema = z.object({
  branchId: trimmedString,
  lines: z
    .array(
      z.object({
        line: z.number().int(),
        /** Missing: a product the shop doesn't have yet, made from the name (or the catalog, by barcode). */
        variantId: optionalTrimmedString,
        name: z.string().trim().max(200).default(""),
        size: z.string().trim().max(100).default(""),
        barcode: z.string().regex(/^\d{8,14}$/).nullable().optional(),
        price: amount,
        mrp: amount,
        cost: amount,
        stock: amount,
      }),
    )
    .min(1)
    .max(100),
});

/** `sizes` in kg or litres next to the full 1; none = not sold loose any more. */
export const looseSizesSchema = z.object({
  unit: z.enum(["KG", "L"]).default("KG"),
  sizes: z.array(z.number().min(0.05).max(50).multipleOf(0.001)).max(8),
});

export const changePricesSchema = z.object({
  prices: z.array(z.object({ variantId: trimmedString, sellingPrice: priceInputSchema })).min(1).max(200),
});

export const updateProductSchema = productBaseSchema.partial().extend({
  categoryId: clearableText,
  brandId: clearableText,
  taxRateId: clearableText,
  industryId: clearableText,
  primaryUnitId: clearableText,
  description: clearableText,
  imageUrl: clearableText,
});

export const createVariantSchema = variantInputSchema;
export const updateVariantSchema = variantInputSchema.partial().extend({
  name: clearableText,
  barcode: clearableText,
  unitId: clearableText,
  imageUrl: clearableText,
  mrp: clearablePriceSchema,
  reorderLevel: clearableDecimalSchema,
  minStockLevel: clearableDecimalSchema,
  maxStockLevel: clearableDecimalSchema,
  weight: clearableDecimalSchema,
});
