"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.importMasterCatalogCart = importMasterCatalogCart;
const client_1 = require("@prisma/client");
const prisma_1 = require("../../config/prisma");
const ApiError_1 = require("../../utils/ApiError");
const guards_1 = require("../../utils/guards");
const masterCatalog_1 = require("../../utils/masterCatalog");
const numbering_1 = require("../../utils/numbering");
const prismaErrors_1 = require("../../utils/prismaErrors");
const slug_1 = require("../../utils/slug");
const audit_service_1 = require("../audit/audit.service");
const marketplace_metadata_cache_1 = require("../marketplace/marketplace-metadata.cache");
const products_validation_1 = require("../products/products.validation");
const master_catalog_bulk_insert_1 = require("./master-catalog.bulk-insert");
const master_catalog_shop_products_1 = require("./master-catalog.shop-products");
const MAX_ATTEMPTS = 5;
// Same limit as utils/validation.ts: mostly a barcode scanned into the price or stock box.
const MAX_AMOUNT = 10_000_000;
const TRANSACTION_OPTIONS = { maxWait: 20_000, timeout: 30_000 };
const cartItemInclude = {
    translations: true,
    variantTemplates: {
        include: {
            translations: true,
        },
        orderBy: [{ sortOrder: "asc" }, { code: "asc" }],
    },
};
/** The shop changed between looking and saving: look again. */
class ShopChangedError extends Error {
}
/** A line that can't be added; the message is shown to the shop. */
class LineError extends Error {
}
function readAmount(value, label, decimals) {
    if (value === null || value === undefined || value === "") {
        return null;
    }
    const amount = Number(value);
    if (!Number.isFinite(amount)) {
        throw new LineError(`Enter the ${label} as a number`);
    }
    if (amount < 0) {
        throw new LineError(`The ${label} can't be less than 0`);
    }
    if (amount > MAX_AMOUNT) {
        throw new LineError(`The ${label} is too large`);
    }
    return new client_1.Prisma.Decimal(value).toDecimalPlaces(decimals, client_1.Prisma.Decimal.ROUND_HALF_UP).toNumber();
}
function readAmounts(line) {
    const sellingPrice = readAmount(line.sellingPrice, "selling price", 2);
    const mrp = readAmount(line.mrp, "MRP", 2);
    if (sellingPrice === null) {
        throw new LineError("Enter the selling price");
    }
    if (sellingPrice < 1) {
        throw new LineError("The selling price must be at least ₹1");
    }
    if (mrp !== null && sellingPrice > mrp) {
        throw new LineError(`The selling price can't be more than the MRP (₹${mrp})`);
    }
    return {
        sellingPrice,
        mrp,
        costPrice: readAmount(line.costPrice, "cost price", 2),
        openingStock: readAmount(line.openingStock, "stock", 3) ?? 0,
    };
}
function describeShopVariant(row) {
    return row.hasVariants && row.variantName && row.variantName !== row.productName
        ? `${row.productName} (${row.variantName})`
        : row.productName;
}
function shopFingerprint(rows) {
    return JSON.stringify(rows.map((row) => [row.productId, row.variantId, row.templateId, row.barcode]));
}
/** Decides what happens to each line, using only what is already loaded. */
function sortLines(lines, itemById, shopRows) {
    const accepted = [];
    const results = lines.map((line) => ({
        masterItemId: line.masterItemId,
        variantTemplateId: line.variantTemplateId ?? null,
        status: "FAILED",
        productId: null,
        variantId: null,
        reason: null,
    }));
    const acceptedByKey = new Map();
    const acceptedByBarcode = new Map();
    lines.forEach((line, index) => {
        const result = results[index];
        try {
            const item = itemById.get(line.masterItemId);
            if (!item) {
                throw new LineError("This product is no longer in the catalog");
            }
            const template = line.variantTemplateId
                ? item.variantTemplates.find((candidate) => candidate.id === line.variantTemplateId)
                : null;
            if (template === undefined) {
                throw new LineError("This size is no longer in the catalog");
            }
            if (!template && item.variantTemplates.length > 0) {
                throw new LineError("Choose a size");
            }
            const match = (0, master_catalog_shop_products_1.matchMasterItemToShop)(item, shopRows);
            const inShop = template ? match.variantByTemplateId.get(template.id) : match.product;
            if (inShop) {
                result.status = "ALREADY_IN_SHOP";
                result.productId = inShop.productId;
                result.variantId = inShop.variantId;
                result.reason =
                    inShop.masterItemId === item.id ? null : `You already sell this as "${describeShopVariant(inShop)}"`;
                return;
            }
            if (!item.isActive) {
                throw new LineError("This product is no longer in the catalog");
            }
            if (template && !template.isActive) {
                throw new LineError("This size is no longer in the catalog");
            }
            const amounts = readAmounts(line);
            const key = `${item.id}:${template?.id ?? ""}`;
            const barcode = template?.barcode ?? null;
            const sameBarcode = barcode ? acceptedByBarcode.get(barcode) : undefined;
            // Two sizes of one product may share a code; two different products can't.
            const twin = acceptedByKey.get(key) ?? (sameBarcode && sameBarcode.item.id !== item.id ? sameBarcode : undefined);
            if (twin) {
                result.status = "ALREADY_IN_SHOP";
                result.variantId = twin.variantId;
                result.reason =
                    twin.item.id === item.id ? "This is in your cart twice" : `It has the same barcode as "${twin.item.canonicalName}"`;
                return;
            }
            const line_ = { index, item, template, amounts, variantId: (0, master_catalog_bulk_insert_1.newRowId)(), photo: line.imageUrl ?? null, morePhotos: line.morePhotos ?? null };
            accepted.push(line_);
            acceptedByKey.set(key, line_);
            if (barcode && !sameBarcode) {
                acceptedByBarcode.set(barcode, line_);
            }
            result.status = "ADDED";
            result.variantId = line_.variantId;
        }
        catch (error) {
            if (!(error instanceof LineError)) {
                throw error;
            }
            result.reason = error.message;
        }
    });
    return { accepted, results };
}
/** Tax rates, units, categories and brands of the shop, in one round trip. */
async function loadShopReferences(organizationId) {
    const rows = await prisma_1.prisma.$queryRawUnsafe(`SELECT 'TAX' AS "kind", "id", "code" AS "key", 1 AS "live", NULL AS "extra", NULL AS "name" FROM "TaxRate" WHERE "organizationId" = ? AND "isActive" = 1
     UNION ALL SELECT 'UNIT', "id", "code", 1, "organizationId", NULL FROM "Unit" WHERE "organizationId" = ? OR ("organizationId" IS NULL AND "isSystem" = 1)
     UNION ALL SELECT 'CATEGORY', "id", "slug", "deletedAt" IS NULL, "customFields", "name" FROM "Category" WHERE "organizationId" = ?
     UNION ALL SELECT 'BRAND', "id", "slug", "deletedAt" IS NULL, NULL, NULL FROM "Brand" WHERE "organizationId" = ?`, organizationId, organizationId, organizationId, organizationId);
    const taxRateIdByCode = new Map();
    const unitIdByCode = new Map();
    const categoryBySlug = new Map();
    const categoryIdByMasterId = new Map();
    const ownCategoryIdByName = new Map();
    const brandBySlug = new Map();
    for (const row of rows) {
        const key = row.key ?? "";
        const live = Boolean(row.live);
        if (row.kind === "TAX") {
            taxRateIdByCode.set(key.toUpperCase(), row.id);
        }
        else if (row.kind === "UNIT") {
            // The shop's own unit wins over the built-in one with the same code.
            if (row.extra || !unitIdByCode.has(key.toLowerCase())) {
                unitIdByCode.set(key.toLowerCase(), row.id);
            }
        }
        else if (row.kind === "BRAND") {
            brandBySlug.set(key, { id: row.id, live });
        }
        else {
            categoryBySlug.set(key, { id: row.id, live });
            const customFields = (0, masterCatalog_1.parseJsonColumn)(row.extra);
            // Still the same category after the shop renamed it.
            if (live && typeof customFields?.masterCatalogCategoryId === "string") {
                categoryIdByMasterId.set(customFields.masterCatalogCategoryId, row.id);
            }
            else if (live && row.name) {
                ownCategoryIdByName.set((0, masterCatalog_1.categoryNameKey)(row.name), row.id);
            }
        }
    }
    return { taxRateIdByCode, unitIdByCode, categoryBySlug, categoryIdByMasterId, ownCategoryIdByName, brandBySlug };
}
/** Slugs and SKUs the shop already uses that start like ours, and who holds our barcodes. */
async function loadTakenIdentifiers(organizationId, slugs, skus, barcodes) {
    // "." sorts right after "-", so this range is exactly "slug-2", "slug-3"… and uses the index.
    const rows = await prisma_1.prisma.$queryRawUnsafe(`SELECT 'SLUG' AS "kind", p."slug" AS "value", p."id" AS "id", 1 AS "live"
       FROM json_each(?) base JOIN "Product" p ON p."organizationId" = ?
        AND (p."slug" = base."value" OR (p."slug" > base."value" || '-' AND p."slug" < base."value" || '.'))
     UNION SELECT 'SKU', v."sku", v."id", 1
       FROM json_each(?) base JOIN "ProductVariant" v ON v."organizationId" = ?
        AND (v."sku" = base."value" OR (v."sku" > base."value" || '-' AND v."sku" < base."value" || '.'))
     UNION SELECT 'BARCODE', v."barcode", v."id", v."deletedAt" IS NULL AND p."deletedAt" IS NULL
       FROM "ProductVariant" v JOIN "Product" p ON p."id" = v."productId"
      WHERE v."organizationId" = ? AND v."barcode" IN (SELECT "value" FROM json_each(?))`, JSON.stringify(slugs), organizationId, JSON.stringify(skus), organizationId, organizationId, JSON.stringify(barcodes));
    return {
        slugs: new Set(rows.filter((row) => row.kind === "SLUG").map((row) => row.value)),
        skus: new Set(rows.filter((row) => row.kind === "SKU").map((row) => row.value)),
        barcodeHolder: new Map(rows.filter((row) => row.kind === "BARCODE").map((row) => [row.value, { variantId: row.id, live: Boolean(row.live) }])),
    };
}
function takeUnique(base, taken) {
    let candidate = base;
    for (let suffix = 2; taken.has(candidate); suffix += 1) {
        candidate = `${base}-${suffix}`;
    }
    taken.add(candidate);
    return candidate;
}
const productSlugBase = (item) => (0, slug_1.slugify)(item.canonicalName) || item.slug;
const skuBase = (item, template) => [item.code, template ? template.skuSuffix ?? template.code : null]
    .filter(Boolean)
    .map((part) => String(part).trim().toUpperCase())
    .join("-");
/** Finds or plans the shop's categories (with their parents) and brands for the new products. */
async function planCategoriesAndBrands(organizationId, newItems, shop, now) {
    const categories = [];
    const categoryTranslations = [];
    const restoredCategoryIds = [];
    const brands = [];
    const brandTranslations = [];
    const restoredBrandIds = [];
    const stamps = { createdAt: now, updatedAt: now };
    const needsMasterCategories = newItems.some((item) => item.masterCategoryId && !shop.categoryIdByMasterId.has(item.masterCategoryId));
    const masterCategoryById = new Map(needsMasterCategories
        ? (await prisma_1.prisma.masterCatalogCategory.findMany({
            where: { industryId: { in: Array.from(new Set(newItems.map((item) => item.industryId))) } },
            include: { translations: true },
        })).map((category) => [category.id, category])
        : []);
    const resolveCategoryId = (masterCategoryId, path = []) => {
        if (!masterCategoryId || path.includes(masterCategoryId)) {
            return null;
        }
        const knownId = shop.categoryIdByMasterId.get(masterCategoryId);
        const master = masterCategoryById.get(masterCategoryId);
        if (knownId || !master) {
            return knownId ?? null;
        }
        const english = master.translations.find((translation) => translation.language === client_1.LanguageCode.EN) ?? master.translations[0];
        const name = english?.name ?? master.code;
        const existing = shop.categoryBySlug.get(master.slug);
        // A category the shop typed in itself has another slug. Two with one name would confuse customers.
        const ownId = existing?.live ? undefined : shop.ownCategoryIdByName.get((0, masterCatalog_1.categoryNameKey)(name));
        if (ownId) {
            shop.categoryIdByMasterId.set(masterCategoryId, ownId);
            return ownId;
        }
        let id = existing?.id;
        if (existing && !existing.live) {
            restoredCategoryIds.push(existing.id);
            // Its main category may have been deleted with it.
            resolveCategoryId(master.parentId, [...path, masterCategoryId]);
        }
        if (!id) {
            const parentId = resolveCategoryId(master.parentId, [...path, masterCategoryId]);
            id = (0, master_catalog_bulk_insert_1.newRowId)();
            categories.push({
                id,
                organizationId,
                parentId,
                name,
                slug: master.slug,
                description: english?.description ?? null,
                isActive: true,
                sortOrder: master.sortOrder,
                customFields: { masterCatalogCategoryId: master.id, importedFromMasterCatalog: true },
                ...stamps,
            });
            for (const { language, name, description } of master.translations) {
                categoryTranslations.push({ id: (0, master_catalog_bulk_insert_1.newRowId)(), categoryId: id, language, name, description, ...stamps });
            }
        }
        shop.categoryBySlug.set(master.slug, { id, live: true });
        shop.categoryIdByMasterId.set(masterCategoryId, id);
        return id;
    };
    const resolveBrandId = (item) => {
        const name = item.defaultBrandName?.trim();
        // A brand written only in Hindi or Gujarati letters has no slug; those stay on the product name.
        const slug = name ? (0, slug_1.slugify)(name) : "";
        if (!name || !slug) {
            return null;
        }
        const existing = shop.brandBySlug.get(slug);
        if (existing) {
            if (!existing.live) {
                restoredBrandIds.push(existing.id);
                existing.live = true;
            }
            return existing.id;
        }
        const id = (0, master_catalog_bulk_insert_1.newRowId)();
        brands.push({ id, organizationId, name, slug, isActive: true, ...stamps });
        for (const [language, translated] of Object.entries((0, masterCatalog_1.getMasterBrand)(item.metadata).names)) {
            brandTranslations.push({ id: (0, master_catalog_bulk_insert_1.newRowId)(), brandId: id, language: language, name: translated, ...stamps });
        }
        shop.brandBySlug.set(slug, { id, live: true });
        return id;
    };
    const byItemId = new Map(newItems.map((item) => [item.id, { categoryId: resolveCategoryId(item.masterCategoryId), brandId: resolveBrandId(item) }]));
    return { byItemId, categories, categoryTranslations, restoredCategoryIds, brands, brandTranslations, restoredBrandIds };
}
async function planCart(organizationId, actorUserId, input) {
    const itemIds = Array.from(new Set(input.lines.map((line) => line.masterItemId)));
    const items = await prisma_1.prisma.masterCatalogItem.findMany({ where: { id: { in: itemIds } }, include: cartItemInclude });
    const barcodes = (0, master_catalog_shop_products_1.collectBarcodes)(items);
    const shopRows = await (0, master_catalog_shop_products_1.loadShopVariants)(prisma_1.prisma, organizationId, itemIds, barcodes);
    const { accepted, results } = sortLines(input.lines, new Map(items.map((item) => [item.id, item])), shopRows);
    const loadCurrentRows = (db) => (0, master_catalog_shop_products_1.loadShopVariants)(db, organizationId, itemIds, barcodes);
    if (accepted.length === 0) {
        return { results, save: null };
    }
    const linesByItem = new Map();
    for (const line of accepted) {
        linesByItem.set(line.item, [...(linesByItem.get(line.item) ?? []), line]);
    }
    const matchByItem = new Map(Array.from(linesByItem.keys(), (item) => [item, (0, master_catalog_shop_products_1.matchMasterItemToShop)(item, shopRows)]));
    const newItems = Array.from(linesByItem.keys()).filter((item) => !matchByItem.get(item).product);
    const now = new Date();
    const stamps = { createdAt: now, updatedAt: now };
    const shop = await loadShopReferences(organizationId);
    const refs = await planCategoriesAndBrands(organizationId, newItems, shop, now);
    const taken = await loadTakenIdentifiers(organizationId, newItems.map(productSlugBase), accepted.map((line) => skuBase(line.item, line.template)), barcodes);
    const unitId = (code) => (code ? shop.unitIdByCode.get(code.trim().toLowerCase()) ?? null : null);
    const products = [];
    const productTranslations = [];
    const variants = [];
    const variantTranslations = [];
    const balances = [];
    const ledger = [];
    const freedBarcodeVariantIds = [];
    const productIdsGettingSizes = [];
    const morePhotosByExistingId = new Map();
    const usedBarcodes = new Set();
    const referenceId = (0, numbering_1.generateDocumentNumber)("OPEN");
    for (const [item, itemLines] of linesByItem) {
        const { product: existing, productRows } = matchByItem.get(item);
        const productId = existing?.productId ?? (0, master_catalog_bulk_insert_1.newRowId)();
        const primaryUnitId = unitId(item.defaultUnitCode);
        // In the catalog's order, so sizes show small to large whatever order they were tapped in.
        const ordered = [...itemLines].sort((left, right) => (left.template ? item.variantTemplates.indexOf(left.template) : 0) -
            (right.template ? item.variantTemplates.indexOf(right.template) : 0));
        const defaultLine = productRows.some((row) => row.variantId && row.isDefault)
            ? null
            : ordered.find((line) => line.template?.isDefault) ?? ordered[0];
        // Sizes keep their own main photo; the other photos belong to the product.
        const chosen = ordered.flatMap((line) => line.morePhotos ?? []);
        const useCatalogs = !existing && ordered.every((line) => line.morePhotos === null);
        const morePhotos = Array.from(new Set(useCatalogs ? (0, masterCatalog_1.photoLinks)(item.morePhotos) : chosen)).slice(0, products_validation_1.MAX_MORE_PHOTOS);
        if (existing && morePhotos.length > 0) {
            morePhotosByExistingId.set(productId, morePhotos);
        }
        if (!existing) {
            products.push({
                id: productId,
                organizationId,
                ...refs.byItemId.get(item.id),
                taxRateId: item.defaultTaxCode ? shop.taxRateIdByCode.get(item.defaultTaxCode.trim().toUpperCase()) ?? null : null,
                industryId: item.industryId,
                masterCatalogItemId: item.id,
                name: item.canonicalName,
                slug: takeUnique(productSlugBase(item), taken.slugs),
                description: item.canonicalDescription,
                productType: item.variantTemplates.length > 0 ? client_1.ProductType.VARIABLE : item.productType,
                sourceType: client_1.ProductSourceType.MASTER_TEMPLATE,
                status: client_1.ProductStatus.ACTIVE,
                hasVariants: item.variantTemplates.length > 0,
                trackInventory: item.trackInventory,
                allowBackorder: item.allowBackorder,
                allowNegativeStock: item.allowNegativeStock,
                trackMethod: item.defaultTrackMethod,
                primaryUnitId,
                imageUrl: defaultLine?.photo ?? item.defaultImageUrl ?? (0, masterCatalog_1.getMasterPhotoUrl)(defaultLine?.template?.metadata),
                morePhotos: morePhotos.length > 0 ? morePhotos : undefined,
                tags: (0, masterCatalog_1.parseJsonColumn)(item.tags),
                customFields: (0, masterCatalog_1.parseJsonColumn)(item.customFieldsTemplate),
                metadata: { importedFromMasterCatalog: true, masterCatalogItemId: item.id },
                createdById: actorUserId,
                updatedById: actorUserId,
                ...stamps,
            });
            for (const { language, name, description } of item.translations) {
                productTranslations.push({ id: (0, master_catalog_bulk_insert_1.newRowId)(), productId, language, name, description, ...stamps });
            }
        }
        else if (!existing.hasVariants) {
            productIdsGettingSizes.push(productId);
        }
        ordered.forEach((line, position) => {
            const { template, amounts, variantId } = line;
            const holder = template?.barcode ? taken.barcodeHolder.get(template.barcode) : undefined;
            const barcode = template?.barcode && !holder?.live && !usedBarcodes.has(template.barcode) ? template.barcode : null;
            if (barcode) {
                usedBarcodes.add(barcode);
                // Only a deleted product still has it: it must not keep the shop from scanning this one.
                if (holder) {
                    freedBarcodeVariantIds.push(holder.variantId);
                }
            }
            variants.push({
                id: variantId,
                organizationId,
                productId,
                name: template?.name ?? item.canonicalName,
                sku: takeUnique(skuBase(item, template), taken.skus),
                barcode,
                attributes: (0, masterCatalog_1.parseJsonColumn)(template?.attributes),
                costPrice: amounts.costPrice ?? 0,
                sellingPrice: amounts.sellingPrice,
                mrp: amounts.mrp,
                reorderLevel: template?.reorderLevel ?? 0,
                minStockLevel: template?.minStockLevel ?? 0,
                maxStockLevel: template?.maxStockLevel ?? null,
                weight: template?.weight ?? null,
                unitId: unitId(template?.unitCode) ?? primaryUnitId,
                isDefault: line === defaultLine,
                isActive: true,
                imageUrl: line.photo ?? (0, masterCatalog_1.getMasterPhotoUrl)(template?.metadata) ?? item.defaultImageUrl,
                metadata: template ? { masterCatalogVariantTemplateId: template.id } : undefined,
                // Sizes are listed oldest first.
                createdAt: new Date(now.getTime() + position),
                updatedAt: now,
            });
            for (const { language, name } of template?.translations ?? item.translations) {
                variantTranslations.push({ id: (0, master_catalog_bulk_insert_1.newRowId)(), variantId, language, name, ...stamps });
            }
            if (item.trackInventory) {
                // Also at 0, so the size is on the shop's stock list waiting for its count.
                const stockRow = { organizationId, branchId: input.branchId, productId, variantId };
                balances.push({ id: (0, master_catalog_bulk_insert_1.newRowId)(), ...stockRow, onHand: amounts.openingStock, reserved: 0, incoming: 0, updatedAt: now });
                if (amounts.openingStock > 0) {
                    ledger.push({
                        id: (0, master_catalog_bulk_insert_1.newRowId)(),
                        ...stockRow,
                        movementType: client_1.StockMovementType.OPENING,
                        referenceType: client_1.ReferenceType.MANUAL,
                        referenceId,
                        quantityDelta: amounts.openingStock,
                        unitCost: amounts.costPrice,
                        beforeOnHand: 0,
                        afterOnHand: amounts.openingStock,
                        beforeReserved: 0,
                        afterReserved: 0,
                        createdById: actorUserId,
                        createdAt: now,
                    });
                }
            }
        });
    }
    // Lines that point at a line added here (listed twice, same barcode) get its product as well.
    const productIdByVariantId = new Map(variants.map((variant) => [variant.id, variant.productId]));
    for (const result of results) {
        result.productId ??= result.variantId ? productIdByVariantId.get(result.variantId) ?? null : null;
    }
    const save = async (tx) => {
        // First on purpose: this write makes any other server process wait for us, so the check right
        // after it can't go stale.
        await (0, audit_service_1.createAuditLog)(tx, {
            organizationId,
            actorUserId,
            action: client_1.AuditAction.CREATE,
            entityType: "MasterCatalogCartImport",
            entityId: referenceId,
            after: {
                branchId: input.branchId,
                added: accepted.map(({ item, template, amounts, variantId }) => ({
                    masterItemId: item.id,
                    variantTemplateId: template?.id ?? null,
                    productId: productIdByVariantId.get(variantId),
                    variantId,
                    ...amounts,
                })),
            },
        });
        if (shopFingerprint(await loadCurrentRows(tx)) !== shopFingerprint(shopRows)) {
            throw new ShopChangedError();
        }
        if (freedBarcodeVariantIds.length > 0) {
            await tx.productVariant.updateMany({ where: { id: { in: freedBarcodeVariantIds } }, data: { barcode: null } });
        }
        if (refs.restoredCategoryIds.length > 0) {
            await tx.category.updateMany({ where: { id: { in: refs.restoredCategoryIds } }, data: { deletedAt: null, isActive: true } });
        }
        if (refs.restoredBrandIds.length > 0) {
            await tx.brand.updateMany({ where: { id: { in: refs.restoredBrandIds } }, data: { deletedAt: null, isActive: true } });
        }
        if (productIdsGettingSizes.length > 0) {
            await tx.product.updateMany({
                where: { id: { in: productIdsGettingSizes } },
                data: { hasVariants: true, productType: client_1.ProductType.VARIABLE, updatedById: actorUserId },
            });
        }
        for (const [id, photos] of morePhotosByExistingId) {
            const product = await tx.product.findUniqueOrThrow({ where: { id }, select: { morePhotos: true } });
            const before = Array.isArray(product.morePhotos) ? product.morePhotos.filter((url) => typeof url === "string") : [];
            const all = Array.from(new Set([...before, ...photos])).slice(0, products_validation_1.MAX_MORE_PHOTOS);
            await tx.product.update({ where: { id }, data: { morePhotos: all, updatedById: actorUserId } });
        }
        await (0, master_catalog_bulk_insert_1.insertRows)(tx, "Category", refs.categories);
        await (0, master_catalog_bulk_insert_1.insertRows)(tx, "CategoryTranslation", refs.categoryTranslations);
        await (0, master_catalog_bulk_insert_1.insertRows)(tx, "Brand", refs.brands);
        await (0, master_catalog_bulk_insert_1.insertRows)(tx, "BrandTranslation", refs.brandTranslations);
        await (0, master_catalog_bulk_insert_1.insertRows)(tx, "Product", products);
        await (0, master_catalog_bulk_insert_1.insertRows)(tx, "ProductTranslation", productTranslations);
        await (0, master_catalog_bulk_insert_1.insertRows)(tx, "ProductVariant", variants);
        await (0, master_catalog_bulk_insert_1.insertRows)(tx, "ProductVariantTranslation", variantTranslations);
        await (0, master_catalog_bulk_insert_1.insertRows)(tx, "InventoryBalance", balances);
        await (0, master_catalog_bulk_insert_1.insertRows)(tx, "InventoryLedger", ledger);
    };
    return { results, save };
}
function isWorthRetrying(error) {
    return (error instanceof ShopChangedError ||
        (0, prismaErrors_1.isUniqueConstraintError)(error) ||
        // P1008 "Operation has timed out" is what Prisma makes of SQLITE_BUSY: another server is writing.
        (error instanceof client_1.Prisma.PrismaClientKnownRequestError && error.code === "P1008") ||
        (error instanceof Error && /SQLITE_BUSY|database (table )?is locked/i.test(error.message)));
}
async function importMasterCatalogCart(organizationId, actorUserId, input) {
    await (0, guards_1.assertBranchInOrg)(prisma_1.prisma, organizationId, input.branchId);
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
        const { results, save } = await planCart(organizationId, actorUserId, input);
        if (save) {
            try {
                await prisma_1.prisma.$transaction(save, TRANSACTION_OPTIONS);
            }
            catch (error) {
                if (!isWorthRetrying(error)) {
                    throw error;
                }
                await new Promise((resolve) => setTimeout(resolve, (1 + Math.random()) * 100 * attempt));
                continue;
            }
            await (0, marketplace_metadata_cache_1.invalidateOrgCatalogMetadata)(organizationId);
        }
        const count = (status) => results.filter((result) => result.status === status).length;
        return { added: count("ADDED"), skipped: count("ALREADY_IN_SHOP"), failed: count("FAILED"), results };
    }
    throw ApiError_1.ApiError.conflict("Someone else is adding products to this shop right now. Please try again in a moment.");
}
