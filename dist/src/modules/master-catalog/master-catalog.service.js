"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.serializeMasterCatalogCategory = serializeMasterCatalogCategory;
exports.serializeMasterCatalogItem = serializeMasterCatalogItem;
exports.getMasterCatalogCategories = getMasterCatalogCategories;
exports.getMasterCatalogCategoryTree = getMasterCatalogCategoryTree;
exports.createMasterCatalogCategory = createMasterCatalogCategory;
exports.updateMasterCatalogCategory = updateMasterCatalogCategory;
exports.findMasterItemsToAdd = findMasterItemsToAdd;
exports.getMasterCatalogItems = getMasterCatalogItems;
exports.getMasterCatalogBrands = getMasterCatalogBrands;
exports.getMasterCatalogItemByBarcode = getMasterCatalogItemByBarcode;
exports.getMasterCatalogItemById = getMasterCatalogItemById;
exports.createMasterCatalogItem = createMasterCatalogItem;
exports.updateMasterCatalogItem = updateMasterCatalogItem;
exports.getFeaturedMasterCatalogItems = getFeaturedMasterCatalogItems;
const client_1 = require("@prisma/client");
const prisma_1 = require("../../config/prisma");
const ApiError_1 = require("../../utils/ApiError");
const decimal_1 = require("../../utils/decimal");
const localization_1 = require("../../utils/localization");
const masterCatalog_1 = require("../../utils/masterCatalog");
const pagination_1 = require("../../utils/pagination");
const slug_1 = require("../../utils/slug");
const translations_1 = require("../../utils/translations");
const json_1 = require("../../utils/json");
const autoTranslate_1 = require("../../utils/autoTranslate");
const audit_service_1 = require("../audit/audit.service");
const master_catalog_shop_products_1 = require("./master-catalog.shop-products");
const masterCatalogCategoryInclude = {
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
    children: {
        include: {
            translations: {
                orderBy: {
                    language: "asc",
                },
            },
        },
        orderBy: [{ sortOrder: "asc" }, { code: "asc" }],
    },
};
const masterCatalogItemInclude = {
    translations: {
        orderBy: {
            language: "asc",
        },
    },
    aliases: {
        orderBy: [{ language: "asc" }, { value: "asc" }],
    },
    category: {
        include: {
            translations: {
                orderBy: {
                    language: "asc",
                },
            },
        },
    },
    variantTemplates: {
        include: {
            translations: {
                orderBy: {
                    language: "asc",
                },
            },
        },
        orderBy: [{ sortOrder: "asc" }, { code: "asc" }],
    },
};
function getMasterCategoryCanonicalFields(category) {
    const englishTranslation = category.translations.find((translation) => translation.language === client_1.LanguageCode.EN);
    const fallbackTranslation = englishTranslation ?? category.translations[0];
    return {
        name: fallbackTranslation?.name ?? category.code,
        description: fallbackTranslation?.description ?? null,
    };
}
function serializeMasterCatalogCategory(category, localeContext) {
    const canonicalFields = getMasterCategoryCanonicalFields(category);
    const localized = (0, localization_1.serializeLocalizedEntity)({
        ...category,
        name: canonicalFields.name,
        description: canonicalFields.description,
    }, localeContext);
    return {
        ...localized,
        parent: "parent" in category && category.parent
            ? (0, localization_1.serializeLocalizedEntity)({
                ...category.parent,
                ...getMasterCategoryCanonicalFields(category.parent),
            }, localeContext)
            : null,
        children: "children" in category && Array.isArray(category.children)
            ? category.children.map((child) => serializeMasterCatalogCategory(child, localeContext))
            : [],
    };
}
function serializeMasterCatalogVariantTemplate(variantTemplate, localeContext) {
    return {
        ...(0, localization_1.serializeLocalizedEntity)(variantTemplate, localeContext),
        attributes: (0, masterCatalog_1.parseJsonColumn)(variantTemplate.attributes),
        metadata: (0, masterCatalog_1.parseJsonColumn)(variantTemplate.metadata),
        imageUrl: (0, masterCatalog_1.getMasterPhotoUrl)(variantTemplate.metadata),
    };
}
function serializeMasterCatalogItem(item, localeContext, options) {
    const localized = (0, localization_1.serializeLocalizedEntity)({
        ...item,
        name: item.canonicalName,
        description: item.canonicalDescription,
    }, localeContext, {
        getName: (translation) => translation.name,
        getDescription: (translation) => translation.description,
    });
    const match = (0, master_catalog_shop_products_1.matchMasterItemToShop)(item, options?.shopVariants ?? []);
    const importable = Boolean(options?.viewer.organizationId) &&
        item.isActive &&
        Boolean(options?.organizationIndustryIds.has(item.industryId));
    // Only NearCart's own catalog editor needs switched-off sizes: a shop can't add them.
    const variantTemplates = options && !options.viewer.isPlatformAdmin
        ? item.variantTemplates.filter((variantTemplate) => variantTemplate.isActive)
        : item.variantTemplates;
    return {
        ...localized,
        tags: (0, masterCatalog_1.parseJsonColumn)(item.tags),
        customFieldsTemplate: (0, masterCatalog_1.parseJsonColumn)(item.customFieldsTemplate),
        metadata: (0, masterCatalog_1.parseJsonColumn)(item.metadata),
        morePhotos: (0, masterCatalog_1.photoLinks)(item.morePhotos),
        category: item.category ? serializeMasterCatalogCategory(item.category, localeContext) : null,
        variantTemplates: variantTemplates.map((variantTemplate) => serializeMasterCatalogVariantTemplate(variantTemplate, localeContext)),
        alreadyImportedProductId: match.product?.productId ?? null,
        inShop: match.inShop,
        importable,
    };
}
async function serializeItemsForViewer(items, localeContext, viewer, extraBarcodes = []) {
    const [organizationIndustryIds, shopVariants] = await Promise.all([
        getOrganizationIndustryIds(viewer.organizationId),
        viewer.organizationId
            ? (0, master_catalog_shop_products_1.loadShopVariants)(prisma_1.prisma, viewer.organizationId, items.map((item) => item.id), [...(0, master_catalog_shop_products_1.collectBarcodes)(items), ...extraBarcodes])
            : [],
    ]);
    return {
        shopVariants,
        organizationIndustryIds,
        items: items.map((item) => serializeMasterCatalogItem(item, localeContext, { viewer, organizationIndustryIds, shopVariants })),
    };
}
async function getOrganizationIndustryIds(organizationId) {
    if (!organizationId) {
        return new Set();
    }
    const configs = await prisma_1.prisma.organizationIndustryConfig.findMany({
        where: {
            organizationId,
        },
        select: {
            industryId: true,
        },
    });
    return new Set(configs.map((config) => config.industryId));
}
async function getMasterCatalogCategoryRecordById(categoryId) {
    const category = await prisma_1.prisma.masterCatalogCategory.findUnique({
        where: {
            id: categoryId,
        },
        include: masterCatalogCategoryInclude,
    });
    if (!category) {
        throw ApiError_1.ApiError.notFound("Master catalog category not found");
    }
    return category;
}
async function getMasterCatalogItemRecordById(itemId) {
    const item = await prisma_1.prisma.masterCatalogItem.findUnique({
        where: {
            id: itemId,
        },
        include: masterCatalogItemInclude,
    });
    if (!item) {
        throw ApiError_1.ApiError.notFound("Master catalog item not found");
    }
    return item;
}
async function rebuildMasterItemSearchText(db, masterItemId) {
    const item = await db.masterCatalogItem.findUniqueOrThrow({
        where: {
            id: masterItemId,
        },
        include: {
            translations: true,
            aliases: true,
            variantTemplates: {
                select: {
                    barcode: true,
                },
            },
        },
    });
    const searchText = (0, masterCatalog_1.buildMasterItemSearchText)({
        canonicalName: item.canonicalName,
        code: item.code,
        slug: item.slug,
        translations: item.translations,
        aliases: item.aliases,
        brandName: item.defaultBrandName,
        barcodes: item.variantTemplates.map((template) => template.barcode),
    });
    await db.masterCatalogItem.update({
        where: {
            id: masterItemId,
        },
        data: {
            searchText,
        },
    });
}
async function upsertMasterCategoryTranslations(db, masterCategoryId, translations) {
    await (0, translations_1.upsertTranslations)({
        entries: translations,
        listExisting: () => db.masterCatalogCategoryTranslation.findMany({
            where: {
                masterCategoryId,
            },
            select: {
                id: true,
                language: true,
            },
        }),
        create: (translation) => db.masterCatalogCategoryTranslation.create({
            data: {
                masterCategoryId,
                language: translation.language,
                name: translation.name.trim(),
                description: translation.description?.trim() ?? null,
            },
        }),
        update: (existing, translation) => db.masterCatalogCategoryTranslation.update({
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
async function upsertMasterItemTranslations(db, masterItemId, translations) {
    await (0, translations_1.upsertTranslations)({
        entries: translations,
        listExisting: () => db.masterCatalogItemTranslation.findMany({
            where: {
                masterItemId,
            },
            select: {
                id: true,
                language: true,
            },
        }),
        create: (translation) => db.masterCatalogItemTranslation.create({
            data: {
                masterItemId,
                language: translation.language,
                name: translation.name.trim(),
                shortName: translation.shortName?.trim() ?? null,
                description: translation.description?.trim() ?? null,
            },
        }),
        update: (existing, translation) => db.masterCatalogItemTranslation.update({
            where: {
                id: existing.id,
            },
            data: {
                name: translation.name.trim(),
                shortName: translation.shortName?.trim() ?? null,
                description: translation.description?.trim() ?? null,
            },
        }),
    });
}
async function replaceMasterItemAliases(db, masterItemId, aliases) {
    const normalizedAliases = (0, masterCatalog_1.normalizeMasterCatalogAliasValues)(aliases.map((alias) => ({
        language: alias.language,
        value: alias.value.trim(),
    })));
    await db.masterCatalogItemAlias.deleteMany({
        where: {
            masterItemId,
        },
    });
    if (normalizedAliases.length > 0) {
        await db.masterCatalogItemAlias.createMany({
            data: normalizedAliases.map((alias) => ({
                masterItemId,
                language: alias.language,
                value: alias.value.trim(),
            })),
        });
    }
}
async function upsertMasterVariantTranslations(db, masterVariantTemplateId, translations) {
    await (0, translations_1.upsertTranslations)({
        entries: translations,
        listExisting: () => db.masterCatalogVariantTranslation.findMany({
            where: {
                masterVariantTemplateId,
            },
            select: {
                id: true,
                language: true,
            },
        }),
        create: (translation) => db.masterCatalogVariantTranslation.create({
            data: {
                masterVariantTemplateId,
                language: translation.language,
                name: translation.name.trim(),
            },
        }),
        update: (existing, translation) => db.masterCatalogVariantTranslation.update({
            where: {
                id: existing.id,
            },
            data: {
                name: translation.name.trim(),
            },
        }),
    });
}
async function normalizeMasterVariantDefaults(db, masterItemId, preferredDefaultCode) {
    const templates = await db.masterCatalogVariantTemplate.findMany({
        where: {
            masterItemId,
        },
        orderBy: [{ isDefault: "desc" }, { sortOrder: "asc" }, { createdAt: "asc" }],
        select: {
            id: true,
            code: true,
            isDefault: true,
        },
    });
    if (templates.length === 0) {
        return;
    }
    const preferredTemplate = (preferredDefaultCode ? templates.find((template) => template.code === preferredDefaultCode) : null) ??
        templates.find((template) => template.isDefault) ??
        templates[0];
    if (!preferredTemplate) {
        return;
    }
    await db.masterCatalogVariantTemplate.updateMany({
        where: {
            masterItemId,
        },
        data: {
            isDefault: false,
        },
    });
    await db.masterCatalogVariantTemplate.update({
        where: {
            id: preferredTemplate.id,
        },
        data: {
            isDefault: true,
        },
    });
}
// Auto-translation calls out to the (self-hosted) LibreTranslate service over HTTP. That must
// never happen while an interactive Prisma transaction is open: on any real network latency
// (or a slow/unreachable translation service) it reliably blows past Prisma's 5s interactive
// transaction timeout and the whole write fails with "Transaction already closed" even though
// nothing was actually wrong with the database. So this is resolved up front, before the
// caller opens its `$transaction`, and `upsertMasterVariantTemplates` only ever does DB writes.
async function enrichVariantTemplateTranslations(templates) {
    return Promise.all(templates.map(async (template) => ({
        ...template,
        translations: await (0, autoTranslate_1.enrichWithAutoTranslations)({
            baseName: template.name,
            existingTranslations: template.translations,
        }),
    })));
}
async function upsertMasterVariantTemplates(db, masterItemId, templates) {
    const existingTemplates = await db.masterCatalogVariantTemplate.findMany({
        where: {
            masterItemId,
        },
        select: {
            id: true,
            code: true,
        },
    });
    const desiredCodes = new Set(templates.map((template) => template.code.trim()));
    const removedTemplateIds = existingTemplates
        .filter((template) => !desiredCodes.has(template.code))
        .map((template) => template.id);
    if (removedTemplateIds.length) {
        await db.masterCatalogVariantTranslation.deleteMany({
            where: {
                masterVariantTemplateId: {
                    in: removedTemplateIds,
                },
            },
        });
        await db.masterCatalogVariantTemplate.deleteMany({
            where: {
                id: {
                    in: removedTemplateIds,
                },
            },
        });
    }
    if (templates.length === 0) {
        return;
    }
    const existingByCode = new Map(existingTemplates.map((template) => [template.code, template]));
    const preferredDefaultCode = templates.find((template) => template.isDefault)?.code;
    for (const template of templates) {
        const translations = template.translations ?? [];
        const existing = existingByCode.get(template.code.trim());
        if (existing) {
            await db.masterCatalogVariantTemplate.update({
                where: {
                    id: existing.id,
                },
                data: {
                    name: template.name.trim(),
                    skuSuffix: template.skuSuffix?.trim() ?? null,
                    barcode: template.barcode?.trim() ?? null,
                    attributes: (0, json_1.toNullableJsonValue)(template.attributes),
                    defaultCostPrice: template.defaultCostPrice !== undefined ? (0, decimal_1.toDecimal)(template.defaultCostPrice) : undefined,
                    defaultSellingPrice: template.defaultSellingPrice !== undefined ? (0, decimal_1.toDecimal)(template.defaultSellingPrice) : undefined,
                    defaultMrp: template.defaultMrp !== undefined ? (0, decimal_1.toDecimal)(template.defaultMrp) : undefined,
                    reorderLevel: template.reorderLevel !== undefined ? (0, decimal_1.toDecimal)(template.reorderLevel) : undefined,
                    minStockLevel: template.minStockLevel !== undefined ? (0, decimal_1.toDecimal)(template.minStockLevel) : undefined,
                    maxStockLevel: template.maxStockLevel !== undefined ? (0, decimal_1.toDecimal)(template.maxStockLevel) : undefined,
                    weight: template.weight !== undefined ? (0, decimal_1.toDecimal)(template.weight) : undefined,
                    unitCode: template.unitCode?.trim() ?? null,
                    isActive: template.isActive ?? true,
                    sortOrder: template.sortOrder ?? 0,
                    metadata: (0, json_1.toNullableJsonValue)(template.metadata),
                },
            });
            await upsertMasterVariantTranslations(db, existing.id, translations);
            continue;
        }
        const created = await db.masterCatalogVariantTemplate.create({
            data: {
                masterItemId,
                code: template.code.trim(),
                name: template.name.trim(),
                skuSuffix: template.skuSuffix?.trim() ?? null,
                barcode: template.barcode?.trim() ?? null,
                attributes: (0, json_1.toNullableJsonValue)(template.attributes),
                defaultCostPrice: template.defaultCostPrice !== undefined ? (0, decimal_1.toDecimal)(template.defaultCostPrice) : null,
                defaultSellingPrice: template.defaultSellingPrice !== undefined ? (0, decimal_1.toDecimal)(template.defaultSellingPrice) : null,
                defaultMrp: template.defaultMrp !== undefined ? (0, decimal_1.toDecimal)(template.defaultMrp) : null,
                reorderLevel: template.reorderLevel !== undefined ? (0, decimal_1.toDecimal)(template.reorderLevel) : new client_1.Prisma.Decimal(0),
                minStockLevel: template.minStockLevel !== undefined ? (0, decimal_1.toDecimal)(template.minStockLevel) : new client_1.Prisma.Decimal(0),
                maxStockLevel: template.maxStockLevel !== undefined ? (0, decimal_1.toDecimal)(template.maxStockLevel) : null,
                weight: template.weight !== undefined ? (0, decimal_1.toDecimal)(template.weight) : null,
                unitCode: template.unitCode?.trim() ?? null,
                isDefault: template.isDefault ?? false,
                isActive: template.isActive ?? true,
                sortOrder: template.sortOrder ?? 0,
                metadata: (0, json_1.toNullableJsonValue)(template.metadata),
            },
        });
        await upsertMasterVariantTranslations(db, created.id, translations);
    }
    await normalizeMasterVariantDefaults(db, masterItemId, preferredDefaultCode);
}
async function getMasterCatalogCategories(query, localeContext) {
    const { page, limit, skip } = (0, pagination_1.getPagination)(query.page, query.limit);
    const where = {
        industryId: query.industryId,
        ...(query.parentId ? { parentId: query.parentId } : {}),
        ...(query.search
            ? {
                OR: [
                    { code: { contains: query.search } },
                    { slug: { contains: query.search } },
                    {
                        translations: {
                            some: {
                                OR: [
                                    { name: { contains: query.search } },
                                    { description: { contains: query.search } },
                                ],
                            },
                        },
                    },
                ],
            }
            : {}),
    };
    const [items, totalItems] = await prisma_1.prisma.$transaction([
        prisma_1.prisma.masterCatalogCategory.findMany({
            where,
            include: masterCatalogCategoryInclude,
            orderBy: [{ sortOrder: "asc" }, { code: "asc" }],
            skip,
            take: limit,
        }),
        prisma_1.prisma.masterCatalogCategory.count({ where }),
    ]);
    return {
        items: items.map((item) => serializeMasterCatalogCategory(item, localeContext)),
        pagination: (0, pagination_1.buildPagination)(page, limit, totalItems),
    };
}
async function getMasterCatalogCategoryTree(query, localeContext) {
    const [allCategories, itemCounts] = await Promise.all([
        prisma_1.prisma.masterCatalogCategory.findMany({
            where: {
                industryId: query.industryId,
            },
            include: {
                translations: {
                    orderBy: {
                        language: "asc",
                    },
                },
            },
            orderBy: [{ sortOrder: "asc" }, { code: "asc" }],
        }),
        prisma_1.prisma.masterCatalogItem.groupBy({
            by: ["masterCategoryId"],
            where: {
                industryId: query.industryId,
                isActive: true,
            },
            _count: {
                _all: true,
            },
        }),
    ]);
    const categoryById = new Map(allCategories.map((category) => [category.id, category]));
    /** The category and everything above it; stops if two categories point at each other. */
    const pathToRoot = (categoryId) => {
        const path = [];
        let current = categoryById.get(categoryId);
        while (current && !path.includes(current)) {
            path.push(current);
            current = current.parentId ? categoryById.get(current.parentId) : undefined;
        }
        return path;
    };
    const categories = query.activeOnly
        ? allCategories.filter((category) => pathToRoot(category.id).every((entry) => entry.isActive))
        : allCategories;
    const itemCountById = new Map();
    for (const row of itemCounts) {
        for (const category of row.masterCategoryId ? pathToRoot(row.masterCategoryId) : []) {
            itemCountById.set(category.id, (itemCountById.get(category.id) ?? 0) + row._count._all);
        }
    }
    const localizedCategories = categories.map((category) => (0, localization_1.serializeLocalizedEntity)({
        ...category,
        ...getMasterCategoryCanonicalFields(category),
    }, localeContext));
    const map = new Map(localizedCategories.map((category) => [
        category.id,
        {
            ...category,
            metadata: (0, masterCatalog_1.parseJsonColumn)(category.metadata),
            itemCount: itemCountById.get(category.id) ?? 0,
            children: [],
        },
    ]));
    const roots = [];
    for (const category of categories) {
        const current = map.get(category.id);
        if (category.parentId && map.has(category.parentId)) {
            map.get(category.parentId).children.push(current);
            continue;
        }
        roots.push(current);
    }
    return roots;
}
async function createMasterCatalogCategory(actorUserId, input, localeContext) {
    const category = await prisma_1.prisma.$transaction(async (tx) => {
        const created = await tx.masterCatalogCategory.create({
            data: {
                industryId: input.industryId,
                parentId: input.parentId ?? null,
                code: (0, slug_1.slugify)(input.code).replace(/-/g, "_"),
                slug: (0, slug_1.slugify)(input.slug ?? input.code),
                sortOrder: input.sortOrder ?? 0,
                iconKey: input.iconKey?.trim() ?? null,
                imageUrl: input.imageUrl?.trim() ?? null,
                isActive: input.isActive ?? true,
                metadata: (0, json_1.toNullableJsonValue)(input.metadata),
            },
        });
        await upsertMasterCategoryTranslations(tx, created.id, input.translations);
        return created;
    });
    const record = await getMasterCatalogCategoryRecordById(category.id);
    await (0, audit_service_1.createAuditLog)(prisma_1.prisma, {
        actorUserId,
        action: client_1.AuditAction.CREATE,
        entityType: "MasterCatalogCategory",
        entityId: category.id,
        after: record,
    });
    return serializeMasterCatalogCategory(record, localeContext);
}
async function updateMasterCatalogCategory(categoryId, actorUserId, input, localeContext) {
    const existing = await getMasterCatalogCategoryRecordById(categoryId);
    await prisma_1.prisma.$transaction(async (tx) => {
        await tx.masterCatalogCategory.update({
            where: {
                id: categoryId,
            },
            data: {
                ...(input.industryId !== undefined ? { industryId: input.industryId } : {}),
                ...(input.parentId !== undefined ? { parentId: input.parentId || null } : {}),
                ...(input.code ? { code: (0, slug_1.slugify)(input.code).replace(/-/g, "_") } : {}),
                ...(input.slug ? { slug: (0, slug_1.slugify)(input.slug) } : {}),
                ...(input.sortOrder !== undefined ? { sortOrder: input.sortOrder } : {}),
                ...(input.iconKey !== undefined ? { iconKey: input.iconKey || null } : {}),
                ...(input.imageUrl !== undefined ? { imageUrl: input.imageUrl || null } : {}),
                ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
                ...(input.metadata !== undefined ? { metadata: (0, json_1.toNullableJsonValue)(input.metadata) } : {}),
            },
        });
        await upsertMasterCategoryTranslations(tx, categoryId, input.translations ?? []);
    });
    const updated = await getMasterCatalogCategoryRecordById(categoryId);
    await (0, audit_service_1.createAuditLog)(prisma_1.prisma, {
        actorUserId,
        action: client_1.AuditAction.UPDATE,
        entityType: "MasterCatalogCategory",
        entityId: categoryId,
        before: existing,
        after: updated,
    });
    return serializeMasterCatalogCategory(updated, localeContext);
}
/** Items of a category and of everything below it. */
function inCategoryWhere(categoryId) {
    return {
        OR: [
            { masterCategoryId: categoryId },
            { category: { parentId: categoryId } },
            { category: { parent: { parentId: categoryId } } },
        ],
    };
}
/** One typed word: in the item's names, brand or barcode, or in the name of one of its sizes. */
function searchWordWhere(word) {
    const isShortNumber = /^\d{1,7}$/.test(word);
    const spellings = Array.from(new Set([word, word.replace(/['’‘`]/g, "")]));
    return {
        OR: [
            // A short number is a size or part of a name. Looked for anywhere, "500" would also find
            // every item with 500 somewhere inside its barcode.
            ...(isShortNumber
                ? [{ searchText: { startsWith: word } }, { searchText: { contains: ` ${word}` } }]
                : spellings.map((spelling) => ({ searchText: { contains: spelling } }))),
            // Items saved before the search text held these.
            { defaultBrandName: { contains: word } },
            ...(/^\d{8,14}$/.test(word) ? [{ variantTemplates: { some: { barcode: { contains: word } } } }] : []),
            ...(0, masterCatalog_1.sizeSpellings)(word).map((spelling) => ({
                variantTemplates: { some: { isActive: true, name: { contains: spelling } } },
            })),
        ],
    };
}
/** Best match first. SQLite can't rank these, so the matches are ranked here before any item is read. */
async function rankMasterItems(where, words) {
    const matches = await prisma_1.prisma.masterCatalogItem.findMany({
        where,
        select: { id: true, canonicalName: true, searchText: true },
        orderBy: [{ canonicalName: "asc" }, { id: "asc" }],
    });
    return matches
        .map((item) => ({ id: item.id, rank: (0, masterCatalog_1.masterItemSearchRank)(item, words) }))
        .sort((a, b) => a.rank - b.rank)
        .map((item) => item.id);
}
/**
 * What a shop could add for each of these searches: the best catalog items of its kind of shop, or
 * of any kind when it never said what it is.
 * A search it already sells something for is left out, and so is one the catalog doesn't know.
 */
async function findMasterItemsToAdd(organizationId, searches, localeContext, itemsPerSearch) {
    const industryIds = [...(await getOrganizationIndustryIds(organizationId))];
    const ofItsKind = industryIds.length > 0 ? { industryId: { in: industryIds } } : {};
    const matches = await Promise.all(searches.map(async (search) => {
        const words = (0, masterCatalog_1.splitMasterCatalogQuery)(search);
        if (words.length === 0)
            return [];
        return (await rankMasterItems({ ...ofItsKind, isActive: true, AND: words.map(searchWordWhere) }, words)).slice(0, itemsPerSearch);
    }));
    const records = await prisma_1.prisma.masterCatalogItem.findMany({ where: { id: { in: matches.flat() } }, include: masterCatalogItemInclude });
    const { items } = await serializeItemsForViewer(records, localeContext, { organizationId, isPlatformAdmin: false });
    const byId = new Map(records.map((record, index) => [
        record.id,
        {
            id: record.id,
            industryId: record.industryId,
            name: String(items[index].displayName ?? record.canonicalName),
            imageUrl: record.defaultImageUrl,
            inShop: items[index].inShop !== null,
        },
    ]));
    return matches.map((ids) => {
        const found = ids.flatMap((id) => byId.get(id) ?? []);
        return found.some((item) => item.inShop) ? [] : found.map(({ inShop: _, ...item }) => item);
    });
}
async function getMasterCatalogItems(query, localeContext, viewer) {
    const { page, limit, skip } = (0, pagination_1.getPagination)(query.page, query.limit);
    const words = (0, masterCatalog_1.splitMasterCatalogQuery)(query.q);
    // A shop can't add a switched-off item, so it only sees one when it asks for them.
    const isActive = query.isActive ?? (viewer.isPlatformAdmin ? undefined : true);
    const where = {
        industryId: query.industryId,
        ...(query.brand ? { defaultBrandName: query.brand } : {}),
        ...(query.hasVariants !== undefined ? { hasVariants: query.hasVariants } : {}),
        ...(isActive !== undefined ? { isActive } : {}),
        AND: [
            ...(query.categoryId ? [inCategoryWhere(query.categoryId)] : []),
            ...words.map(searchWordWhere),
        ],
    };
    const orderBy = [{ canonicalName: "asc" }, { id: "asc" }];
    if (words.length > 0) {
        const matches = await rankMasterItems(where, words);
        const pageIds = matches.slice(skip, skip + limit);
        const byId = new Map((await prisma_1.prisma.masterCatalogItem.findMany({ where: { id: { in: pageIds } }, include: masterCatalogItemInclude })).map((item) => [item.id, item]));
        const items = pageIds.flatMap((id) => byId.get(id) ?? []);
        return {
            items: (await serializeItemsForViewer(items, localeContext, viewer)).items,
            pagination: (0, pagination_1.buildPagination)(page, limit, matches.length),
        };
    }
    const [items, totalItems] = await Promise.all([
        prisma_1.prisma.masterCatalogItem.findMany({
            where,
            include: masterCatalogItemInclude,
            orderBy,
            skip,
            take: limit,
        }),
        prisma_1.prisma.masterCatalogItem.count({ where }),
    ]);
    return {
        items: (await serializeItemsForViewer(items, localeContext, viewer)).items,
        pagination: (0, pagination_1.buildPagination)(page, limit, totalItems),
    };
}
async function getMasterCatalogBrands(query, localeContext) {
    const rows = await prisma_1.prisma.$queryRawUnsafe(`SELECT i."defaultBrandName" AS "name", COUNT(*) AS "itemCount",
            MAX(CASE WHEN json_valid(i."metadata") THEN json_extract(i."metadata", '$.brand') END) AS "brand"
     FROM "MasterCatalogItem" i
     WHERE i."industryId" = ? AND i."isActive" = 1 AND TRIM(COALESCE(i."defaultBrandName", '')) <> ''
     ${query.categoryId
        ? `AND i."masterCategoryId" IN (
              SELECT c."id" FROM "MasterCatalogCategory" c LEFT JOIN "MasterCatalogCategory" parent ON parent."id" = c."parentId"
              WHERE ? IN (c."id", c."parentId", parent."parentId"))`
        : ""}
     GROUP BY i."defaultBrandName"
     ORDER BY "itemCount" DESC, i."defaultBrandName" COLLATE NOCASE ASC`, query.industryId, ...(query.categoryId ? [query.categoryId] : []));
    const words = (0, masterCatalog_1.splitMasterCatalogQuery)(query.q).map((word) => word.replace(/['’‘`]/g, ""));
    return {
        items: rows
            .map((row) => ({ name: row.name, itemCount: Number(row.itemCount), ...(0, masterCatalog_1.readMasterBrand)(row.brand) }))
            .filter((brand) => {
            const text = [brand.name, ...Object.values(brand.names)].join(" ").toLowerCase().replace(/['’‘`]/g, "");
            return words.every((word) => text.includes(word));
        })
            .map((brand) => ({
            name: brand.name,
            displayName: localeContext.fallbackLanguages.map((language) => brand.names[language]).find(Boolean) ?? brand.name,
            logoUrl: brand.logoUrl,
            itemCount: brand.itemCount,
        })),
    };
}
/** The same code as different scanners read it: a 12-digit US code is a 13-digit one without its first 0. */
function barcodeSpellings(code) {
    return [code, ...(/^\d{12}$/.test(code) ? [`0${code}`] : []), ...(/^0\d{12}$/.test(code) ? [code.slice(1)] : [])];
}
async function getMasterCatalogItemByBarcode(code, localeContext, viewer) {
    const barcodes = barcodeSpellings(code);
    const records = await prisma_1.prisma.masterCatalogItem.findMany({
        where: {
            isActive: true,
            variantTemplates: {
                some: {
                    isActive: true,
                    barcode: {
                        in: barcodes,
                    },
                },
            },
        },
        include: masterCatalogItemInclude,
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        take: 5,
    });
    const { items, shopVariants, organizationIndustryIds } = await serializeItemsForViewer(records, localeContext, viewer, barcodes);
    // The same goods can be listed under two kinds of shop: prefer the one for this shop.
    const index = Math.max(0, records.findIndex((record) => organizationIndustryIds.has(record.industryId)));
    const record = records[index];
    const template = record?.variantTemplates.find((candidate) => candidate.isActive && candidate.barcode !== null && barcodes.includes(candidate.barcode));
    const shopVariant = shopVariants.find((row) => row.barcode !== null && barcodes.includes(row.barcode)) ??
        (record && template ? (0, master_catalog_shop_products_1.matchMasterItemToShop)(record, shopVariants).variantByTemplateId.get(template.id) : undefined);
    return {
        item: items[index] ?? null,
        variantTemplateId: template?.id ?? null,
        shopVariant: shopVariant?.variantId
            ? {
                productId: shopVariant.productId,
                variantId: shopVariant.variantId,
                name: shopVariant.hasVariants && shopVariant.variantName && shopVariant.variantName !== shopVariant.productName
                    ? `${shopVariant.productName} (${shopVariant.variantName})`
                    : shopVariant.productName,
            }
            : null,
    };
}
async function getMasterCatalogItemById(itemId, localeContext, viewer) {
    const item = await getMasterCatalogItemRecordById(itemId);
    return (await serializeItemsForViewer([item], localeContext, viewer)).items[0];
}
async function createMasterCatalogItem(actorUserId, input, localeContext) {
    const translations = await (0, autoTranslate_1.enrichWithAutoTranslations)({
        baseName: input.canonicalName,
        baseDescription: input.canonicalDescription,
        existingTranslations: input.translations,
    });
    const variantTemplates = await enrichVariantTemplateTranslations(input.variantTemplates ?? []);
    const item = await prisma_1.prisma.$transaction(async (tx) => {
        const created = await tx.masterCatalogItem.create({
            data: {
                industryId: input.industryId,
                masterCategoryId: input.masterCategoryId ?? null,
                code: (0, slug_1.slugify)(input.code).replace(/-/g, "_"),
                slug: (0, slug_1.slugify)(input.slug ?? input.code),
                canonicalName: input.canonicalName.trim(),
                canonicalDescription: input.canonicalDescription?.trim() ?? null,
                productType: input.productType,
                defaultTrackMethod: input.defaultTrackMethod,
                defaultUnitCode: input.defaultUnitCode?.trim() ?? null,
                defaultBrandName: input.defaultBrandName?.trim() ?? null,
                defaultTaxCode: input.defaultTaxCode?.trim() ?? null,
                hasVariants: input.hasVariants ?? false,
                trackInventory: input.trackInventory ?? true,
                allowBackorder: input.allowBackorder ?? false,
                allowNegativeStock: input.allowNegativeStock ?? false,
                defaultImageUrl: input.defaultImageUrl?.trim() ?? null,
                morePhotos: (0, json_1.toNullableJsonValue)(input.morePhotos),
                tags: (0, json_1.toNullableJsonValue)(input.tags),
                customFieldsTemplate: (0, json_1.toNullableJsonValue)(input.customFieldsTemplate),
                metadata: (0, json_1.toNullableJsonValue)(input.metadata),
                searchText: "",
                isActive: input.isActive ?? true,
            },
        });
        await upsertMasterItemTranslations(tx, created.id, translations);
        await replaceMasterItemAliases(tx, created.id, input.aliases ?? []);
        await upsertMasterVariantTemplates(tx, created.id, variantTemplates);
        await rebuildMasterItemSearchText(tx, created.id);
        return created;
    }, { timeout: 20000, maxWait: 10000 });
    const record = await getMasterCatalogItemRecordById(item.id);
    await (0, audit_service_1.createAuditLog)(prisma_1.prisma, {
        actorUserId,
        action: client_1.AuditAction.CREATE,
        entityType: "MasterCatalogItem",
        entityId: item.id,
        after: record,
    });
    return serializeMasterCatalogItem(record, localeContext);
}
async function updateMasterCatalogItem(itemId, actorUserId, input, localeContext) {
    const existing = await getMasterCatalogItemRecordById(itemId);
    const translations = await (0, autoTranslate_1.enrichWithAutoTranslations)({
        baseName: input.canonicalName ?? existing.canonicalName,
        baseDescription: input.canonicalDescription ?? existing.canonicalDescription ?? undefined,
        existingTranslations: (0, translations_1.mergeTranslationsForUpdate)(existing.translations.map((translation) => ({
            language: translation.language,
            name: translation.name,
            shortName: translation.shortName ?? undefined,
            description: translation.description ?? undefined,
        })), input.translations),
    });
    const variantTemplates = input.variantTemplates !== undefined ? await enrichVariantTemplateTranslations(input.variantTemplates) : undefined;
    await prisma_1.prisma.$transaction(async (tx) => {
        await tx.masterCatalogItem.update({
            where: {
                id: itemId,
            },
            data: {
                ...(input.industryId !== undefined ? { industryId: input.industryId } : {}),
                ...(input.masterCategoryId !== undefined ? { masterCategoryId: input.masterCategoryId || null } : {}),
                ...(input.code ? { code: (0, slug_1.slugify)(input.code).replace(/-/g, "_") } : {}),
                ...(input.slug ? { slug: (0, slug_1.slugify)(input.slug) } : {}),
                ...(input.canonicalName ? { canonicalName: input.canonicalName.trim() } : {}),
                ...(input.canonicalDescription !== undefined
                    ? { canonicalDescription: input.canonicalDescription?.trim() ?? null }
                    : {}),
                ...(input.productType ? { productType: input.productType } : {}),
                ...(input.defaultTrackMethod ? { defaultTrackMethod: input.defaultTrackMethod } : {}),
                ...(input.defaultUnitCode !== undefined ? { defaultUnitCode: input.defaultUnitCode || null } : {}),
                ...(input.defaultBrandName !== undefined ? { defaultBrandName: input.defaultBrandName || null } : {}),
                ...(input.defaultTaxCode !== undefined ? { defaultTaxCode: input.defaultTaxCode || null } : {}),
                ...(input.hasVariants !== undefined ? { hasVariants: input.hasVariants } : {}),
                ...(input.trackInventory !== undefined ? { trackInventory: input.trackInventory } : {}),
                ...(input.allowBackorder !== undefined ? { allowBackorder: input.allowBackorder } : {}),
                ...(input.allowNegativeStock !== undefined ? { allowNegativeStock: input.allowNegativeStock } : {}),
                ...(input.defaultImageUrl !== undefined ? { defaultImageUrl: input.defaultImageUrl || null } : {}),
                ...(input.morePhotos !== undefined ? { morePhotos: (0, json_1.toNullableJsonValue)(input.morePhotos) } : {}),
                ...(input.tags !== undefined ? { tags: (0, json_1.toNullableJsonValue)(input.tags) } : {}),
                ...(input.customFieldsTemplate !== undefined
                    ? { customFieldsTemplate: (0, json_1.toNullableJsonValue)(input.customFieldsTemplate) }
                    : {}),
                ...(input.metadata !== undefined ? { metadata: (0, json_1.toNullableJsonValue)(input.metadata) } : {}),
                ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
            },
        });
        await upsertMasterItemTranslations(tx, itemId, translations);
        if (input.aliases !== undefined) {
            await replaceMasterItemAliases(tx, itemId, input.aliases);
        }
        if (variantTemplates !== undefined) {
            await upsertMasterVariantTemplates(tx, itemId, variantTemplates);
        }
        // A size that showed the old main photo follows the new one instead of keeping the old.
        const oldPhoto = existing.defaultImageUrl;
        if (input.defaultImageUrl !== undefined && oldPhoto && (input.defaultImageUrl || null) !== oldPhoto) {
            for (const template of await tx.masterCatalogVariantTemplate.findMany({ where: { masterItemId: itemId } })) {
                if ((0, masterCatalog_1.getMasterPhotoUrl)(template.metadata) !== oldPhoto)
                    continue;
                const { photo: _old, ...metadata } = (0, masterCatalog_1.parseJsonColumn)(template.metadata);
                await tx.masterCatalogVariantTemplate.update({ where: { id: template.id }, data: { metadata: (0, json_1.toNullableJsonValue)(metadata) } });
            }
        }
        await rebuildMasterItemSearchText(tx, itemId);
    }, { timeout: 20000, maxWait: 10000 });
    const updated = await getMasterCatalogItemRecordById(itemId);
    await (0, audit_service_1.createAuditLog)(prisma_1.prisma, {
        actorUserId,
        action: client_1.AuditAction.UPDATE,
        entityType: "MasterCatalogItem",
        entityId: itemId,
        before: existing,
        after: updated,
    });
    return serializeMasterCatalogItem(updated, localeContext);
}
async function getFeaturedMasterCatalogItems(industryId, query, localeContext, viewer) {
    const items = await prisma_1.prisma.masterCatalogItem.findMany({
        where: {
            industryId,
            isActive: true,
        },
        include: masterCatalogItemInclude,
        orderBy: [{ canonicalName: "asc" }, { id: "asc" }],
        take: query.limit,
    });
    return (await serializeItemsForViewer(items, localeContext, viewer)).items;
}
