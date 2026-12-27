"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.listProducts = listProducts;
exports.createProduct = createProduct;
exports.getProductById = getProductById;
exports.updateProduct = updateProduct;
exports.deleteProduct = deleteProduct;
exports.listVariants = listVariants;
exports.createVariant = createVariant;
exports.updateVariant = updateVariant;
exports.deleteVariant = deleteVariant;
const client_1 = require("@prisma/client");
const prisma_1 = require("../../config/prisma");
const foodType_1 = require("../../utils/foodType");
const looseSizes_1 = require("../../utils/looseSizes");
const notSoldOnline_1 = require("../../utils/notSoldOnline");
const decimal_1 = require("../../utils/decimal");
const ApiError_1 = require("../../utils/ApiError");
const guards_1 = require("../../utils/guards");
const localization_1 = require("../../utils/localization");
const pagination_1 = require("../../utils/pagination");
const freeSlug_1 = require("../../utils/freeSlug");
const slug_1 = require("../../utils/slug");
const translations_1 = require("../../utils/translations");
const json_1 = require("../../utils/json");
const autoTranslate_1 = require("../../utils/autoTranslate");
const marketplace_catalog_query_1 = require("../marketplace/marketplace-catalog.query");
const audit_service_1 = require("../audit/audit.service");
const productInclude = {
    translations: {
        orderBy: {
            language: "asc",
        },
    },
    category: {
        include: {
            translations: {
                orderBy: {
                    language: "asc",
                },
            },
            parent: {
                include: {
                    translations: {
                        orderBy: {
                            language: "asc",
                        },
                    },
                },
            },
        },
    },
    brand: {
        include: {
            translations: {
                orderBy: {
                    language: "asc",
                },
            },
        },
    },
    industry: {
        include: {
            translations: {
                orderBy: {
                    language: "asc",
                },
            },
        },
    },
    taxRate: true,
    primaryUnit: {
        include: {
            translations: {
                orderBy: {
                    language: "asc",
                },
            },
        },
    },
    masterCatalogItem: {
        select: {
            id: true,
            code: true,
            slug: true,
            canonicalName: true,
        },
    },
    variants: {
        where: {
            deletedAt: null,
        },
        include: {
            translations: {
                orderBy: {
                    language: "asc",
                },
            },
            unit: {
                include: {
                    translations: {
                        orderBy: {
                            language: "asc",
                        },
                    },
                },
            },
        },
        orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
    },
};
const INTERACTIVE_TRANSACTION_OPTIONS = {
    maxWait: 10_000,
    timeout: 30_000,
};
function serializeVariant(variant, localeContext) {
    return {
        ...(0, localization_1.serializeLocalizedEntity)(variant, localeContext),
        unit: variant.unit ? (0, localization_1.serializeLocalizedEntity)(variant.unit, localeContext) : null,
    };
}
function serializeProduct(product, localeContext) {
    const localizedProduct = (0, localization_1.serializeLocalizedEntity)(product, localeContext);
    return {
        ...localizedProduct,
        /** Why customers can never buy it on NearCart; null = the shop decides (`shopOnly`). */
        notSoldOnline: (0, notSoldOnline_1.notSoldOnline)(product.name),
        category: product.category
            ? {
                ...(0, localization_1.serializeLocalizedEntity)(product.category, localeContext),
                parent: product.category.parent
                    ? (0, localization_1.serializeLocalizedEntity)(product.category.parent, localeContext)
                    : null,
            }
            : null,
        brand: product.brand ? (0, localization_1.serializeLocalizedEntity)(product.brand, localeContext) : null,
        industry: product.industry ? (0, localization_1.serializeLocalizedEntity)(product.industry, localeContext) : null,
        primaryUnit: product.primaryUnit ? (0, localization_1.serializeLocalizedEntity)(product.primaryUnit, localeContext) : null,
        variants: product.variants.map((variant) => serializeVariant(variant, localeContext)),
    };
}
async function getProductRecordById(organizationId, productId) {
    const product = await prisma_1.prisma.product.findFirst({
        where: {
            id: productId,
            organizationId,
            deletedAt: null,
        },
        include: productInclude,
    });
    if (!product) {
        throw ApiError_1.ApiError.notFound("Product not found");
    }
    return product;
}
async function validateProductReferences(organizationId, input) {
    if (input.categoryId) {
        await (0, guards_1.assertCategoryInOrg)(prisma_1.prisma, organizationId, input.categoryId);
    }
    if (input.brandId) {
        await (0, guards_1.assertBrandInOrg)(prisma_1.prisma, organizationId, input.brandId);
    }
    if (input.taxRateId) {
        await (0, guards_1.assertTaxRateInOrg)(prisma_1.prisma, organizationId, input.taxRateId);
    }
    if (input.industryId) {
        await (0, guards_1.assertIndustryExists)(prisma_1.prisma, input.industryId);
    }
    if (input.primaryUnitId) {
        await (0, guards_1.assertUnitAvailable)(prisma_1.prisma, organizationId, input.primaryUnitId);
    }
}
async function validateVariantReferenceUnits(organizationId, variants) {
    for (const variant of variants) {
        if (variant.unitId) {
            await (0, guards_1.assertUnitAvailable)(prisma_1.prisma, organizationId, variant.unitId);
        }
    }
}
function ensureRequestVariantUniqueness(variants) {
    const skuSet = new Set();
    const barcodeSet = new Set();
    for (const variant of variants) {
        const sku = variant.sku.trim();
        if (skuSet.has(sku)) {
            throw ApiError_1.ApiError.badRequest("Duplicate SKU found in request payload");
        }
        skuSet.add(sku);
        if (variant.barcode) {
            const barcode = variant.barcode.trim();
            if (barcodeSet.has(barcode)) {
                throw ApiError_1.ApiError.badRequest("Duplicate barcode found in request payload");
            }
            barcodeSet.add(barcode);
        }
    }
}
async function ensureVariantUniquenessInDb(organizationId, variants, excludeVariantId) {
    for (const variant of variants) {
        const existingSku = await prisma_1.prisma.productVariant.findFirst({
            where: {
                organizationId,
                sku: variant.sku.trim(),
                deletedAt: null,
                ...(excludeVariantId ? { id: { not: excludeVariantId } } : {}),
            },
            select: { id: true },
        });
        if (existingSku) {
            throw ApiError_1.ApiError.conflict(`SKU ${variant.sku.trim()} already exists`);
        }
        if (variant.barcode) {
            const existingBarcode = await prisma_1.prisma.productVariant.findFirst({
                where: {
                    organizationId,
                    barcode: variant.barcode.trim(),
                    deletedAt: null,
                    ...(excludeVariantId ? { id: { not: excludeVariantId } } : {}),
                },
                select: { id: true },
            });
            if (existingBarcode) {
                throw ApiError_1.ApiError.conflict(`Barcode ${variant.barcode.trim()} already exists`);
            }
        }
    }
}
/**
 * Bug fixed: `decimalInputSchema` (used for costPrice/sellingPrice/mrp/reorderLevel/
 * minStockLevel/maxStockLevel/weight) has no lower-bound check at the Zod level — confirmed live,
 * `sellingPrice: -5` was silently accepted with a 201. Purchases already guards the equivalent
 * `unitCost` at the service layer (`purchases.service.ts` — `if (unitCost.isNegative()) throw
 * ApiError.badRequest(...)`); this mirrors that same pattern for product/variant pricing and
 * stock-level fields, which had no such guard anywhere. Zero is intentionally still allowed
 * (legitimate for promotional/free items and default reorder/min stock levels).
 */
function assertNonNegativeVariantFields(fields) {
    const checks = [
        ["costPrice", fields.costPrice],
        ["sellingPrice", fields.sellingPrice],
        ["mrp", fields.mrp],
        ["reorderLevel", fields.reorderLevel],
        ["minStockLevel", fields.minStockLevel],
        ["maxStockLevel", fields.maxStockLevel],
        ["weight", fields.weight],
    ];
    for (const [field, value] of checks) {
        if (value !== null && value.isNegative()) {
            throw ApiError_1.ApiError.badRequest(`${field} cannot be negative`);
        }
    }
}
/** Selling above the printed MRP is against the law in India, so the shop hears it here first. */
const decimalOrNull = (value) => (value === null ? null : (0, decimal_1.toDecimal)(value));
function assertNotAboveMrp(sellingPrice, mrp) {
    if (mrp && mrp.greaterThan(0) && sellingPrice.greaterThan(mrp)) {
        throw ApiError_1.ApiError.badRequest(`The selling price can't be more than the MRP (₹${mrp.toString()})`);
    }
}
function normalizeVariantPayload(productName, hasVariants, variants) {
    let defaultIndex = variants.findIndex((variant) => variant.isDefault);
    if (defaultIndex < 0) {
        defaultIndex = 0;
    }
    return variants.map((variant, index) => {
        const costPrice = (0, decimal_1.toDecimal)(variant.costPrice);
        const sellingPrice = (0, decimal_1.toDecimal)(variant.sellingPrice);
        const mrp = variant.mrp != null ? (0, decimal_1.toDecimal)(variant.mrp) : null;
        const reorderLevel = variant.reorderLevel !== undefined ? (0, decimal_1.toDecimal)(variant.reorderLevel) : new client_1.Prisma.Decimal(0);
        const minStockLevel = variant.minStockLevel !== undefined ? (0, decimal_1.toDecimal)(variant.minStockLevel) : new client_1.Prisma.Decimal(0);
        const maxStockLevel = variant.maxStockLevel != null ? (0, decimal_1.toDecimal)(variant.maxStockLevel) : null;
        const weight = variant.weight != null ? (0, decimal_1.toDecimal)(variant.weight) : null;
        assertNonNegativeVariantFields({ costPrice, sellingPrice, mrp, reorderLevel, minStockLevel, maxStockLevel, weight });
        assertNotAboveMrp(sellingPrice, mrp);
        return {
            name: variant.name?.trim() || (hasVariants ? `${productName.trim()} ${index + 1}` : productName.trim()),
            sku: variant.sku.trim(),
            barcode: variant.barcode?.trim() || null,
            attributes: (0, json_1.toNullableJsonValue)(variant.attributes),
            costPrice,
            sellingPrice,
            mrp,
            reorderLevel,
            minStockLevel,
            maxStockLevel,
            weight,
            unitId: variant.unitId ?? null,
            isDefault: index === defaultIndex,
            isActive: variant.isActive ?? true,
            imageUrl: variant.imageUrl ?? null,
            customFields: (0, json_1.toNullableJsonValue)(variant.customFields),
            metadata: (0, json_1.toNullableJsonValue)(variant.metadata),
            translations: variant.translations ?? [],
        };
    });
}
async function upsertProductTranslations(db, productId, translations) {
    await (0, translations_1.upsertTranslations)({
        entries: translations,
        listExisting: () => db.productTranslation.findMany({
            where: {
                productId,
            },
            select: {
                id: true,
                language: true,
            },
        }),
        create: (translation) => db.productTranslation.create({
            data: {
                productId,
                language: translation.language,
                name: translation.name.trim(),
                description: translation.description?.trim() ?? null,
            },
        }),
        update: (existing, translation) => db.productTranslation.update({
            where: {
                id: existing.id,
            },
            data: {
                name: translation.name.trim(),
                description: translation.description?.trim() ?? null,
            },
        }),
    });
}
async function upsertVariantTranslations(db, variantId, translations) {
    await (0, translations_1.upsertTranslations)({
        entries: translations,
        listExisting: () => db.productVariantTranslation.findMany({
            where: {
                variantId,
            },
            select: {
                id: true,
                language: true,
            },
        }),
        create: (translation) => db.productVariantTranslation.create({
            data: {
                variantId,
                language: translation.language,
                name: translation.name.trim(),
            },
        }),
        update: (existing, translation) => db.productVariantTranslation.update({
            where: {
                id: existing.id,
            },
            data: {
                name: translation.name.trim(),
            },
        }),
    });
}
/**
 * Bug fixed 2026-07-28: this used to call `enrichWithAutoTranslations` internally, which reads
 * `Organization.enabledLanguages` via the module-level `prisma` singleton (not the `db`/`tx`
 * client passed in here) and, when `AUTO_TRANSLATE_ON_WRITE` is on, makes an outbound LibreTranslate
 * HTTP call. Both callers of this function (`createProduct`, `createVariant` below) invoke it from
 * inside an open `prisma.$transaction`, so that global-`prisma` read raced the still-open `tx`
 * write transaction on the same DB — the exact bug class already found and fixed once in
 * `resolveEnabledLanguages` (see utils/entityFieldTranslations.ts), which caused 30s+ Turso lock
 * hangs. `master-catalog.service.ts` (see `enrichVariantTemplateTranslations` there) already
 * documents the fix for this exact hazard: resolve translations up front, before opening the
 * transaction, and have the tx-scoped function only ever do DB writes via `db`. Applied the same
 * fix here — `input.translations` is now expected to already be fully resolved by the caller.
 */
async function createVariantRecord(db, organizationId, productId, input) {
    const variant = await db.productVariant.create({
        data: {
            organizationId,
            productId,
            name: input.name,
            sku: input.sku,
            barcode: input.barcode,
            attributes: input.attributes,
            costPrice: input.costPrice,
            sellingPrice: input.sellingPrice,
            mrp: input.mrp,
            reorderLevel: input.reorderLevel,
            minStockLevel: input.minStockLevel,
            maxStockLevel: input.maxStockLevel,
            weight: input.weight,
            unitId: input.unitId,
            isDefault: input.isDefault,
            isActive: input.isActive,
            imageUrl: input.imageUrl,
            customFields: input.customFields,
            metadata: input.metadata,
        },
    });
    await upsertVariantTranslations(db, variant.id, input.translations);
    return variant;
}
/** Resolves auto-translations for a batch of variants before any transaction opens (see the
 * `createVariantRecord` comment above for why this must happen up front). */
async function enrichVariantPayloadTranslations(organizationId, variants, skipAutoTranslate) {
    return Promise.all(variants.map(async (variant) => ({
        ...variant,
        translations: await (0, autoTranslate_1.enrichWithAutoTranslations)({
            organizationId,
            baseName: variant.name,
            existingTranslations: variant.translations,
            skipAutoTranslate,
        }),
    })));
}
async function listProducts(organizationId, query, localeContext) {
    const { page, limit, skip } = (0, pagination_1.getPagination)(query.page, query.limit);
    if (query.search?.trim()) {
        const { search, status, categoryId, brandId, hasVariants } = query;
        const { ids, totalItems } = await (0, marketplace_catalog_query_1.searchOwnProducts)(organizationId, { search, status, categoryId, brandId, hasVariants, limit, offset: skip });
        const products = await prisma_1.prisma.product.findMany({ where: { id: { in: ids } }, include: productInclude });
        const productById = new Map(products.map((product) => [product.id, product]));
        return {
            items: ids.flatMap((id) => productById.get(id) ?? []).map((item) => serializeProduct(item, localeContext)),
            pagination: (0, pagination_1.buildPagination)(page, limit, totalItems),
        };
    }
    const where = {
        organizationId,
        deletedAt: null,
        ...(query.status ? { status: query.status } : {}),
        ...(query.categoryId ? { categoryId: query.categoryId } : {}),
        ...(query.brandId ? { brandId: query.brandId } : {}),
        ...(query.hasVariants !== undefined ? { hasVariants: query.hasVariants } : {}),
    };
    const [items, totalItems] = await prisma_1.prisma.$transaction([
        prisma_1.prisma.product.findMany({
            where,
            include: productInclude,
            orderBy: {
                createdAt: "desc",
            },
            skip,
            take: limit,
        }),
        prisma_1.prisma.product.count({ where }),
    ]);
    return {
        items: items.map((item) => serializeProduct(item, localeContext)),
        pagination: (0, pagination_1.buildPagination)(page, limit, totalItems),
    };
}
async function createProduct(organizationId, actorUserId, input, localeContext) {
    await validateProductReferences(organizationId, input);
    const computedHasVariants = input.productType === client_1.ProductType.VARIABLE || input.hasVariants === true;
    if (computedHasVariants && input.productType !== client_1.ProductType.VARIABLE) {
        throw ApiError_1.ApiError.badRequest("Products with variants must use productType VARIABLE");
    }
    const rawVariants = (computedHasVariants
        ? input.variants ?? (input.defaultVariant ? [input.defaultVariant] : [])
        : input.defaultVariant
            ? [input.defaultVariant]
            : input.variants?.length
                ? [input.variants[0]]
                : []).filter((variant) => Boolean(variant));
    if (rawVariants.length === 0) {
        throw ApiError_1.ApiError.badRequest(computedHasVariants
            ? "Variable products require at least one variant"
            : "Simple products require a default variant");
    }
    if (!computedHasVariants && rawVariants.length > 1) {
        throw ApiError_1.ApiError.badRequest("Simple products can only have one active default variant");
    }
    await validateVariantReferenceUnits(organizationId, rawVariants);
    ensureRequestVariantUniqueness(rawVariants);
    await ensureVariantUniquenessInDb(organizationId, rawVariants);
    const translations = await (0, autoTranslate_1.enrichWithAutoTranslations)({
        organizationId,
        baseName: input.name,
        baseDescription: input.description,
        existingTranslations: input.translations,
        skipAutoTranslate: input.skipAutoTranslate,
    });
    const normalizedVariants = await enrichVariantPayloadTranslations(organizationId, normalizeVariantPayload(input.name, computedHasVariants, rawVariants), input.skipAutoTranslate);
    const slug = await (0, freeSlug_1.freeSlug)({
        kind: "product",
        name: input.name,
        slug: input.slug,
        findOwners: (base) => prisma_1.prisma.product.findMany({ where: (0, freeSlug_1.slugOwnersWhere)(organizationId, base), select: freeSlug_1.slugOwnerSelect }),
    });
    const categorySlug = input.categoryId && input.foodType === undefined
        ? (await prisma_1.prisma.category.findUnique({ where: { id: input.categoryId }, select: { slug: true } }))?.slug
        : null;
    const productId = await prisma_1.prisma.$transaction(async (tx) => {
        const product = await tx.product.create({
            data: {
                organizationId,
                categoryId: input.categoryId ?? null,
                brandId: input.brandId ?? null,
                taxRateId: input.taxRateId ?? null,
                industryId: input.industryId ?? null,
                name: input.name.trim(),
                slug,
                description: input.description ?? null,
                productType: input.productType,
                sourceType: client_1.ProductSourceType.MANUAL,
                status: input.status ?? client_1.ProductStatus.ACTIVE,
                hasVariants: computedHasVariants,
                trackInventory: input.trackInventory ?? true,
                allowBackorder: input.allowBackorder ?? false,
                allowNegativeStock: input.allowNegativeStock ?? false,
                shopOnly: Boolean(input.shopOnly || (0, notSoldOnline_1.notSoldOnline)(input.name)),
                maxPerOrder: input.maxPerOrder ?? null,
                foodType: input.foodType === undefined ? (0, foodType_1.certainFoodType)(input.name, categorySlug) : input.foodType,
                morePhotos: (0, json_1.toNullableJsonValue)(input.morePhotos),
                trackMethod: input.trackMethod ?? client_1.TrackMethod.PIECE,
                primaryUnitId: input.primaryUnitId ?? null,
                imageUrl: input.imageUrl ?? null,
                tags: (0, json_1.toNullableJsonValue)(input.tags),
                customFields: (0, json_1.toNullableJsonValue)(input.customFields),
                metadata: (0, json_1.toNullableJsonValue)(input.metadata),
                createdById: actorUserId,
                updatedById: actorUserId,
            },
        });
        await upsertProductTranslations(tx, product.id, translations);
        for (const variant of normalizedVariants) {
            await createVariantRecord(tx, organizationId, product.id, variant);
        }
        return product.id;
    }, INTERACTIVE_TRANSACTION_OPTIONS);
    const product = await getProductRecordById(organizationId, productId);
    await (0, audit_service_1.createAuditLog)(prisma_1.prisma, {
        organizationId,
        actorUserId,
        action: client_1.AuditAction.CREATE,
        entityType: "Product",
        entityId: product.id,
        after: product,
    });
    return serializeProduct(product, localeContext);
}
async function getProductById(organizationId, productId, localeContext) {
    return serializeProduct(await getProductRecordById(organizationId, productId), localeContext);
}
async function updateProduct(organizationId, productId, actorUserId, input, localeContext) {
    const existing = await getProductRecordById(organizationId, productId);
    const translations = await (0, autoTranslate_1.enrichWithAutoTranslations)({
        organizationId,
        baseName: input.name ?? existing.name,
        baseDescription: (input.description ?? existing.description) || undefined,
        existingTranslations: (0, translations_1.translationsAfterEdit)(existing, input),
    });
    await validateProductReferences(organizationId, input);
    const nextHasVariants = input.hasVariants ?? existing.hasVariants;
    const nextProductType = input.productType ?? existing.productType;
    if (nextHasVariants && nextProductType !== client_1.ProductType.VARIABLE) {
        throw ApiError_1.ApiError.badRequest("Products with variants must use productType VARIABLE");
    }
    if (!nextHasVariants && existing.variants.length > 1) {
        throw ApiError_1.ApiError.badRequest("Cannot convert a product with multiple variants into a simple product");
    }
    await prisma_1.prisma.$transaction(async (tx) => {
        await tx.product.update({
            where: { id: productId },
            data: {
                ...(input.categoryId !== undefined ? { categoryId: input.categoryId || null } : {}),
                ...(input.brandId !== undefined ? { brandId: input.brandId || null } : {}),
                ...(input.taxRateId !== undefined ? { taxRateId: input.taxRateId || null } : {}),
                ...(input.industryId !== undefined ? { industryId: input.industryId || null } : {}),
                ...(input.name ? { name: input.name.trim() } : {}),
                ...(input.slug ? { slug: (0, slug_1.slugify)(input.slug) } : {}),
                ...(input.description !== undefined ? { description: input.description || null } : {}),
                ...(input.productType ? { productType: input.productType } : {}),
                ...(input.status ? { status: input.status } : {}),
                ...(input.hasVariants !== undefined ? { hasVariants: input.hasVariants } : {}),
                ...(input.trackInventory !== undefined ? { trackInventory: input.trackInventory } : {}),
                ...(input.allowBackorder !== undefined ? { allowBackorder: input.allowBackorder } : {}),
                ...(input.allowNegativeStock !== undefined ? { allowNegativeStock: input.allowNegativeStock } : {}),
                ...((0, notSoldOnline_1.notSoldOnline)(input.name ?? existing.name)
                    ? { shopOnly: true }
                    : input.shopOnly !== undefined ? { shopOnly: input.shopOnly } : {}),
                ...(input.maxPerOrder !== undefined ? { maxPerOrder: input.maxPerOrder } : {}),
                // Renamed to something with meat or egg in it: the old green dot must not stay.
                ...(input.foodType !== undefined
                    ? { foodType: input.foodType }
                    : input.name && (0, foodType_1.certainFoodType)(input.name) === "NON_VEG" ? { foodType: "NON_VEG" } : {}),
                ...(input.morePhotos !== undefined ? { morePhotos: (0, json_1.toNullableJsonValue)(input.morePhotos) } : {}),
                ...(input.trackMethod ? { trackMethod: input.trackMethod } : {}),
                ...(input.primaryUnitId !== undefined ? { primaryUnitId: input.primaryUnitId || null } : {}),
                ...(input.imageUrl !== undefined ? { imageUrl: input.imageUrl || null } : {}),
                ...(input.tags !== undefined ? { tags: (0, json_1.toNullableJsonValue)(input.tags) } : {}),
                ...(input.customFields !== undefined ? { customFields: (0, json_1.toNullableJsonValue)(input.customFields) } : {}),
                ...(input.metadata !== undefined ? { metadata: (0, json_1.toNullableJsonValue)(input.metadata) } : {}),
                updatedById: actorUserId,
            },
        });
        await upsertProductTranslations(tx, productId, translations);
        // A size nobody named carries the product's name; left as it was, customers would read the
        // old name as the size.
        const newName = input.name?.trim();
        if (newName && newName !== existing.name) {
            for (const variant of existing.variants.filter((row) => row.name === existing.name)) {
                await tx.productVariant.update({ where: { id: variant.id }, data: { name: newName } });
                await tx.productVariantTranslation.deleteMany({ where: { variantId: variant.id } });
                await upsertVariantTranslations(tx, variant.id, translations.map(({ language, name }) => ({ language, name })));
            }
        }
    }, INTERACTIVE_TRANSACTION_OPTIONS);
    const updated = await getProductRecordById(organizationId, productId);
    await (0, audit_service_1.createAuditLog)(prisma_1.prisma, {
        organizationId,
        actorUserId,
        action: client_1.AuditAction.UPDATE,
        entityType: "Product",
        entityId: updated.id,
        before: existing,
        after: updated,
    });
    return serializeProduct(updated, localeContext);
}
async function deleteProduct(organizationId, productId, actorUserId) {
    const existing = await getProductRecordById(organizationId, productId);
    const deleted = await prisma_1.prisma.$transaction(async (tx) => {
        await tx.productVariant.updateMany({
            where: {
                productId,
                deletedAt: null,
            },
            data: {
                isActive: false,
                deletedAt: new Date(),
            },
        });
        return tx.product.update({
            where: { id: productId },
            data: {
                status: client_1.ProductStatus.ARCHIVED,
                deletedAt: new Date(),
                updatedById: actorUserId,
            },
        });
    }, INTERACTIVE_TRANSACTION_OPTIONS);
    await (0, audit_service_1.createAuditLog)(prisma_1.prisma, {
        organizationId,
        actorUserId,
        action: client_1.AuditAction.DELETE,
        entityType: "Product",
        entityId: deleted.id,
        before: existing,
        after: deleted,
    });
    return deleted;
}
async function listVariants(organizationId, productId, localeContext) {
    const product = await getProductRecordById(organizationId, productId);
    return product.variants.map((variant) => serializeVariant(variant, localeContext));
}
async function createVariant(organizationId, productId, actorUserId, input, localeContext) {
    const product = await getProductRecordById(organizationId, productId);
    if (product.status === client_1.ProductStatus.ARCHIVED) {
        throw ApiError_1.ApiError.badRequest("Cannot create variant for archived product");
    }
    if (!product.hasVariants || product.productType !== client_1.ProductType.VARIABLE) {
        throw ApiError_1.ApiError.badRequest("Variants can only be added to variable products");
    }
    await validateVariantReferenceUnits(organizationId, [input]);
    ensureRequestVariantUniqueness([input]);
    await ensureVariantUniquenessInDb(organizationId, [input]);
    const shouldBeDefault = input.isDefault ?? product.variants.every((variant) => !variant.isDefault);
    const normalized = (await enrichVariantPayloadTranslations(organizationId, normalizeVariantPayload(product.name, true, [{ ...input, isDefault: shouldBeDefault }])))[0];
    const created = await prisma_1.prisma.$transaction(async (tx) => {
        if (shouldBeDefault) {
            await tx.productVariant.updateMany({
                where: {
                    organizationId,
                    productId,
                    deletedAt: null,
                },
                data: {
                    isDefault: false,
                },
            });
        }
        return createVariantRecord(tx, organizationId, productId, normalized);
    }, INTERACTIVE_TRANSACTION_OPTIONS);
    const createdVariant = await prisma_1.prisma.productVariant.findUniqueOrThrow({
        where: { id: created.id },
        include: {
            translations: {
                orderBy: {
                    language: "asc",
                },
            },
        },
    });
    await (0, audit_service_1.createAuditLog)(prisma_1.prisma, {
        organizationId,
        actorUserId,
        action: client_1.AuditAction.CREATE,
        entityType: "ProductVariant",
        entityId: created.id,
        after: createdVariant,
    });
    return serializeVariant(createdVariant, localeContext);
}
async function updateVariant(organizationId, productId, variantId, actorUserId, input, localeContext) {
    const product = await getProductRecordById(organizationId, productId);
    const existing = await (0, guards_1.assertVariantInOrg)(prisma_1.prisma, organizationId, variantId);
    const existingVariant = product.variants.find((variant) => variant.id === variantId);
    if (existing.productId !== productId) {
        throw ApiError_1.ApiError.badRequest("Variant does not belong to the selected product");
    }
    if (!existingVariant) {
        throw ApiError_1.ApiError.notFound("Variant not found");
    }
    if (product.status === client_1.ProductStatus.ARCHIVED) {
        throw ApiError_1.ApiError.badRequest("Cannot edit variants for archived product");
    }
    if (input.unitId) {
        await (0, guards_1.assertUnitAvailable)(prisma_1.prisma, organizationId, input.unitId);
    }
    // A form sends the old price back unchanged; only a new one is refused.
    if (existing.stockVariantId) {
        if (input.sellingPrice !== undefined && !(0, decimal_1.toDecimal)(input.sellingPrice).equals(existing.sellingPrice))
            throw ApiError_1.ApiError.badRequest(looseSizes_1.SIZE_PRICE_MESSAGE);
        const { sellingPrice: _price, mrp: _mrp, costPrice: _cost, isDefault: _default, ...rest } = input;
        input = rest;
    }
    // Same guard as normalizeVariantPayload (create path) — see assertNonNegativeVariantFields.
    assertNonNegativeVariantFields({
        costPrice: input.costPrice !== undefined ? (0, decimal_1.toDecimal)(input.costPrice) : existing.costPrice,
        sellingPrice: input.sellingPrice !== undefined ? (0, decimal_1.toDecimal)(input.sellingPrice) : existing.sellingPrice,
        mrp: input.mrp !== undefined ? decimalOrNull(input.mrp) : existing.mrp,
        reorderLevel: input.reorderLevel !== undefined ? (0, decimal_1.toDecimal)(input.reorderLevel) : existing.reorderLevel,
        minStockLevel: input.minStockLevel !== undefined ? (0, decimal_1.toDecimal)(input.minStockLevel) : existing.minStockLevel,
        maxStockLevel: input.maxStockLevel !== undefined ? decimalOrNull(input.maxStockLevel) : existing.maxStockLevel,
        weight: input.weight !== undefined ? decimalOrNull(input.weight) : existing.weight,
    });
    // Old rows above their MRP stay editable: only a new price or a new MRP is checked.
    const sellingPrice = input.sellingPrice !== undefined ? (0, decimal_1.toDecimal)(input.sellingPrice) : existing.sellingPrice;
    const mrp = input.mrp !== undefined ? decimalOrNull(input.mrp) : existing.mrp;
    if (!sellingPrice.equals(existing.sellingPrice) || (mrp && !(existing.mrp && mrp.equals(existing.mrp)))) {
        assertNotAboveMrp(sellingPrice, mrp);
    }
    await ensureVariantUniquenessInDb(organizationId, [
        {
            sku: input.sku ?? existing.sku,
            barcode: input.barcode ?? existing.barcode ?? undefined,
            costPrice: input.costPrice ?? existing.costPrice,
            sellingPrice: input.sellingPrice ?? existing.sellingPrice,
        },
    ], variantId);
    const nextName = input.name !== undefined ? input.name.trim() || product.name : existingVariant.name;
    const renamed = nextName !== existingVariant.name;
    const storedTranslations = existingVariant.translations.map(({ language, name }) => ({ language, name }));
    // Customers read the translated size, so a corrected size drops the translations of the wrong one
    // (also when a form sends them back unchanged) and keeps only what the shop retyped.
    const translations = await (0, autoTranslate_1.enrichWithAutoTranslations)({
        organizationId,
        baseName: nextName,
        existingTranslations: renamed
            ? (input.translations ?? []).filter((sent) => !storedTranslations.some((stored) => stored.language === sent.language && stored.name === sent.name.trim()))
            : (0, translations_1.mergeTranslationsForUpdate)(storedTranslations, input.translations),
    });
    const shouldBeDefault = input.isDefault === true;
    const updated = await prisma_1.prisma.$transaction(async (tx) => {
        if (shouldBeDefault) {
            await tx.productVariant.updateMany({
                where: {
                    organizationId,
                    productId,
                    deletedAt: null,
                },
                data: {
                    isDefault: false,
                },
            });
        }
        if (!product.hasVariants && input.isActive === false) {
            throw ApiError_1.ApiError.badRequest("Simple products must keep one active default variant");
        }
        const variant = await tx.productVariant.update({
            where: { id: variantId },
            data: {
                name: nextName,
                ...(input.sku ? { sku: input.sku.trim() } : {}),
                ...(input.barcode !== undefined ? { barcode: input.barcode || null } : {}),
                ...(input.attributes !== undefined ? { attributes: (0, json_1.toNullableJsonValue)(input.attributes) } : {}),
                ...(input.costPrice !== undefined ? { costPrice: (0, decimal_1.toDecimal)(input.costPrice) } : {}),
                ...(input.sellingPrice !== undefined ? { sellingPrice: (0, decimal_1.toDecimal)(input.sellingPrice) } : {}),
                ...(input.mrp !== undefined ? { mrp: decimalOrNull(input.mrp) } : {}),
                ...(input.reorderLevel !== undefined ? { reorderLevel: (0, decimal_1.toDecimal)(input.reorderLevel) } : {}),
                ...(input.minStockLevel !== undefined ? { minStockLevel: (0, decimal_1.toDecimal)(input.minStockLevel) } : {}),
                ...(input.maxStockLevel !== undefined ? { maxStockLevel: decimalOrNull(input.maxStockLevel) } : {}),
                ...(input.weight !== undefined ? { weight: decimalOrNull(input.weight) } : {}),
                ...(input.unitId !== undefined
                    ? input.unitId
                        ? { unit: { connect: { id: input.unitId } } }
                        : { unit: { disconnect: true } }
                    : {}),
                ...(input.isDefault !== undefined ? { isDefault: input.isDefault } : {}),
                ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
                ...(input.imageUrl !== undefined ? { imageUrl: input.imageUrl || null } : {}),
                ...(input.customFields !== undefined ? { customFields: (0, json_1.toNullableJsonValue)(input.customFields) } : {}),
                ...(input.metadata !== undefined ? { metadata: (0, json_1.toNullableJsonValue)(input.metadata) } : {}),
            },
        });
        if (product.hasVariants)
            await (0, looseSizes_1.copyPricesToSizes)(tx, [variantId]);
        if (renamed)
            await tx.productVariantTranslation.deleteMany({ where: { variantId } });
        await upsertVariantTranslations(tx, variantId, translations);
        return variant;
    }, INTERACTIVE_TRANSACTION_OPTIONS);
    const updatedVariant = await prisma_1.prisma.productVariant.findUniqueOrThrow({
        where: {
            id: updated.id,
        },
        include: {
            translations: {
                orderBy: {
                    language: "asc",
                },
            },
        },
    });
    await (0, audit_service_1.createAuditLog)(prisma_1.prisma, {
        organizationId,
        actorUserId,
        action: client_1.AuditAction.UPDATE,
        entityType: "ProductVariant",
        entityId: updated.id,
        before: existing,
        after: updatedVariant,
    });
    return serializeVariant(updatedVariant, localeContext);
}
async function deleteVariant(organizationId, productId, variantId, actorUserId) {
    const product = await getProductRecordById(organizationId, productId);
    const existing = await (0, guards_1.assertVariantInOrg)(prisma_1.prisma, organizationId, variantId);
    if (existing.productId !== productId) {
        throw ApiError_1.ApiError.badRequest("Variant does not belong to the selected product");
    }
    const activeVariants = product.variants;
    if (activeVariants.some((variant) => variant.stockVariantId === variantId)) {
        throw ApiError_1.ApiError.badRequest("The other sizes are taken from this one. Stop selling it loose first.");
    }
    if (!product.hasVariants || activeVariants.length <= 1) {
        throw ApiError_1.ApiError.badRequest("Simple products must keep exactly one active default variant");
    }
    const deleted = await prisma_1.prisma.$transaction(async (tx) => {
        const removed = await tx.productVariant.update({
            where: { id: variantId },
            data: {
                isActive: false,
                deletedAt: new Date(),
                isDefault: false,
            },
        });
        if (existing.isDefault) {
            const fallback = await tx.productVariant.findFirst({
                where: {
                    organizationId,
                    productId,
                    deletedAt: null,
                    id: {
                        not: variantId,
                    },
                },
                orderBy: {
                    createdAt: "asc",
                },
            });
            if (fallback) {
                await tx.productVariant.update({
                    where: { id: fallback.id },
                    data: {
                        isDefault: true,
                    },
                });
            }
        }
        return removed;
    }, INTERACTIVE_TRANSACTION_OPTIONS);
    await (0, audit_service_1.createAuditLog)(prisma_1.prisma, {
        organizationId,
        actorUserId,
        action: client_1.AuditAction.DELETE,
        entityType: "ProductVariant",
        entityId: deleted.id,
        before: existing,
        after: deleted,
    });
    return deleted;
}
