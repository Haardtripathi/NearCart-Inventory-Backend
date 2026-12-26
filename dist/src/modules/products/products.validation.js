"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.updateVariantSchema = exports.createVariantSchema = exports.updateProductSchema = exports.changePricesSchema = exports.looseSizesSchema = exports.applyPriceListSchema = exports.readPriceListSchema = exports.createProductSchema = exports.productQuerySchema = exports.MAX_MORE_PHOTOS = exports.FOOD_TYPES = void 0;
const client_1 = require("@prisma/client");
const zod_1 = require("zod");
const validation_1 = require("../../utils/validation");
const productTranslationSchema = zod_1.z.object({
    language: validation_1.languageCodeSchema,
    name: validation_1.trimmedString,
    description: validation_1.optionalTrimmedString,
});
const variantTranslationSchema = zod_1.z.object({
    language: validation_1.languageCodeSchema,
    name: validation_1.trimmedString,
});
const variantInputSchema = zod_1.z.object({
    name: validation_1.optionalTrimmedString,
    sku: validation_1.trimmedString,
    barcode: validation_1.optionalTrimmedString,
    attributes: zod_1.z.unknown().optional(),
    costPrice: validation_1.decimalInputSchema,
    sellingPrice: validation_1.decimalInputSchema,
    mrp: validation_1.optionalDecimalInputSchema,
    reorderLevel: validation_1.optionalDecimalInputSchema,
    minStockLevel: validation_1.optionalDecimalInputSchema,
    maxStockLevel: validation_1.optionalDecimalInputSchema,
    weight: validation_1.optionalDecimalInputSchema,
    unitId: validation_1.optionalTrimmedString,
    isDefault: zod_1.z.boolean().optional(),
    isActive: zod_1.z.boolean().optional(),
    imageUrl: validation_1.optionalTrimmedString,
    customFields: zod_1.z.unknown().optional(),
    metadata: zod_1.z.unknown().optional(),
    translations: (0, validation_1.uniqueLanguageArraySchema)(variantTranslationSchema).optional(),
    skipAutoTranslate: zod_1.z.boolean().optional(),
});
/** The mark on the pack. Eggs count as non-veg, as on Indian packs. */
exports.FOOD_TYPES = ["VEG", "NON_VEG"];
exports.MAX_MORE_PHOTOS = 5;
const productBaseSchema = zod_1.z.object({
    categoryId: validation_1.optionalTrimmedString,
    brandId: validation_1.optionalTrimmedString,
    taxRateId: validation_1.optionalTrimmedString,
    industryId: validation_1.optionalTrimmedString,
    name: validation_1.trimmedString,
    slug: validation_1.optionalTrimmedString,
    description: validation_1.optionalTrimmedString,
    productType: zod_1.z.nativeEnum(client_1.ProductType),
    status: zod_1.z.nativeEnum(client_1.ProductStatus).optional(),
    hasVariants: zod_1.z.boolean().optional(),
    trackInventory: zod_1.z.boolean().optional(),
    allowBackorder: zod_1.z.boolean().optional(),
    allowNegativeStock: zod_1.z.boolean().optional(),
    shopOnly: zod_1.z.boolean().optional(),
    maxPerOrder: zod_1.z.number().int().min(1).max(999).nullable().optional(),
    foodType: zod_1.z.enum(exports.FOOD_TYPES).nullable().optional(),
    morePhotos: zod_1.z.array(zod_1.z.string().trim().url()).max(exports.MAX_MORE_PHOTOS).optional(),
    trackMethod: zod_1.z.nativeEnum(client_1.TrackMethod).optional(),
    primaryUnitId: validation_1.optionalTrimmedString,
    imageUrl: validation_1.optionalTrimmedString,
    tags: zod_1.z.unknown().optional(),
    customFields: zod_1.z.unknown().optional(),
    metadata: zod_1.z.unknown().optional(),
    translations: (0, validation_1.uniqueLanguageArraySchema)(productTranslationSchema).optional(),
    // Lets the client skip the outbound LibreTranslate call for this request — see
    // utils/autoTranslate.ts's enrichWithAutoTranslations. Defaults to false (unchanged behavior).
    skipAutoTranslate: zod_1.z.boolean().optional(),
});
exports.productQuerySchema = validation_1.paginationQuerySchema.extend({
    status: zod_1.z.nativeEnum(client_1.ProductStatus).optional(),
    categoryId: validation_1.optionalTrimmedString,
    brandId: validation_1.optionalTrimmedString,
    // strictBooleanQueryParam (not z.coerce.boolean()): the latter treats the query string
    // "false" as truthy (Boolean("false") === true), which inverted the "Simple only" filter —
    // ?hasVariants=false was silently behaving identically to ?hasVariants=true.
    hasVariants: validation_1.strictBooleanQueryParam,
    lang: validation_1.optionalTrimmedString,
});
exports.createProductSchema = productBaseSchema.extend({
    defaultVariant: variantInputSchema.optional(),
    variants: zod_1.z.array(variantInputSchema).min(1).optional(),
});
const clearableText = (0, validation_1.clearable)(validation_1.optionalTrimmedString);
const columnNumber = zod_1.z.number().int().min(0).max(59).optional();
/** `columns` arrives as text beside the file: which column the shop says holds what. */
exports.readPriceListSchema = zod_1.z.object({
    branchId: validation_1.trimmedString,
    columns: zod_1.z
        .string()
        .max(500)
        .optional()
        .transform((text, context) => {
        if (!text)
            return undefined;
        try {
            return JSON.parse(text);
        }
        catch {
            context.addIssue({ code: zod_1.z.ZodIssueCode.custom, message: "Choose the columns again" });
            return zod_1.z.NEVER;
        }
    })
        .pipe(zod_1.z.object({ name: columnNumber, size: columnNumber, barcode: columnNumber, code: columnNumber, price: columnNumber, mrp: columnNumber, cost: columnNumber, stock: columnNumber }).optional()),
});
const amount = zod_1.z.number().finite().min(0).max(10_000_000).nullable().optional();
exports.applyPriceListSchema = zod_1.z.object({
    branchId: validation_1.trimmedString,
    lines: zod_1.z
        .array(zod_1.z.object({
        line: zod_1.z.number().int(),
        /** Missing: a product the shop doesn't have yet, made from the name (or the catalog, by barcode). */
        variantId: validation_1.optionalTrimmedString,
        name: zod_1.z.string().trim().max(200).default(""),
        size: zod_1.z.string().trim().max(100).default(""),
        barcode: zod_1.z.string().regex(/^\d{8,14}$/).nullable().optional(),
        price: amount,
        mrp: amount,
        cost: amount,
        stock: amount,
    }))
        .min(1)
        .max(100),
});
/** `sizes` in kg or litres next to the full 1; none = not sold loose any more. */
exports.looseSizesSchema = zod_1.z.object({
    unit: zod_1.z.enum(["KG", "L"]).default("KG"),
    sizes: zod_1.z.array(zod_1.z.number().min(0.05).max(50).multipleOf(0.001)).max(8),
});
exports.changePricesSchema = zod_1.z.object({
    prices: zod_1.z.array(zod_1.z.object({ variantId: validation_1.trimmedString, sellingPrice: validation_1.decimalInputSchema.transform(Number) })).min(1).max(200),
});
exports.updateProductSchema = productBaseSchema.partial().extend({
    categoryId: clearableText,
    brandId: clearableText,
    taxRateId: clearableText,
    industryId: clearableText,
    primaryUnitId: clearableText,
    description: clearableText,
    imageUrl: clearableText,
});
exports.createVariantSchema = variantInputSchema;
exports.updateVariantSchema = variantInputSchema.partial().extend({
    name: clearableText,
    barcode: clearableText,
    unitId: clearableText,
    imageUrl: clearableText,
    mrp: validation_1.clearableDecimalSchema,
    reorderLevel: validation_1.clearableDecimalSchema,
    minStockLevel: validation_1.clearableDecimalSchema,
    maxStockLevel: validation_1.clearableDecimalSchema,
    weight: validation_1.clearableDecimalSchema,
});
