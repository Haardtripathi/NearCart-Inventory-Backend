import { ProductStatus, ProductType, TrackMethod } from "@prisma/client";
import { z } from "zod";

import {
  clearable,
  clearableDecimalSchema,
  decimalInputSchema,
  languageCodeSchema,
  optionalDecimalInputSchema,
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
  sellingPrice: decimalInputSchema,
  mrp: optionalDecimalInputSchema,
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

export const changePricesSchema = z.object({
  prices: z.array(z.object({ variantId: trimmedString, sellingPrice: decimalInputSchema.transform(Number) })).min(1).max(200),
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
  mrp: clearableDecimalSchema,
  reorderLevel: clearableDecimalSchema,
  minStockLevel: clearableDecimalSchema,
  maxStockLevel: clearableDecimalSchema,
  weight: clearableDecimalSchema,
});
