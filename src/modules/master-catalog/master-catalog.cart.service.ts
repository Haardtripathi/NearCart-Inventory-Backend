import {
  AuditAction,
  LanguageCode,
  Prisma,
  ProductSourceType,
  ProductStatus,
  ProductType,
  ReferenceType,
  StockMovementType,
} from "@prisma/client";

import { prisma } from "../../config/prisma";
import type { DbClient } from "../../types/prisma";
import { ApiError } from "../../utils/ApiError";
import { assertBranchInOrg } from "../../utils/guards";
import { categoryNameKey, getMasterBrand, getMasterPhotoUrl, parseJsonColumn, photoLinks } from "../../utils/masterCatalog";
import { generateDocumentNumber } from "../../utils/numbering";
import { isUniqueConstraintError } from "../../utils/prismaErrors";
import { slugify } from "../../utils/slug";
import { createAuditLog } from "../audit/audit.service";
import { invalidateOrgCatalogMetadata } from "../marketplace/marketplace-metadata.cache";
import { MAX_MORE_PHOTOS } from "../products/products.validation";
import { insertRows, newRowId } from "./master-catalog.bulk-insert";
import {
  collectBarcodes,
  loadShopVariants,
  matchMasterItemToShop,
  type ShopVariantRow,
} from "./master-catalog.shop-products";

/**
 * Adds a whole cart of catalog products to a shop in one go.
 *
 * Every statement is a round trip to a remote database, and an open transaction keeps every other
 * request of this server waiting. So: look everything up first, decide in memory, then write with
 * one statement per table. If anything changed in between (the same cart sent twice, two people
 * adding at once), nothing is saved and it starts again from what is there now.
 */

interface CartLineInput {
  masterItemId: string;
  variantTemplateId?: string | null;
  sellingPrice?: number | string | null;
  mrp?: number | string | null;
  costPrice?: number | string | null;
  openingStock?: number | string | null;
  imageUrl?: string | null;
  morePhotos?: string[];
}

interface CartInput {
  branchId: string;
  lines: CartLineInput[];
}

interface CartLineResult {
  masterItemId: string;
  variantTemplateId: string | null;
  status: "ADDED" | "ALREADY_IN_SHOP" | "FAILED";
  productId: string | null;
  variantId: string | null;
  reason: string | null;
}

interface LineAmounts {
  sellingPrice: number;
  mrp: number | null;
  costPrice: number | null;
  openingStock: number;
}

const MAX_ATTEMPTS = 5;
// Same limit as utils/validation.ts: mostly a barcode scanned into the price or stock box.
const MAX_AMOUNT = 10_000_000;
const TRANSACTION_OPTIONS = { maxWait: 20_000, timeout: 30_000 } as const;

const cartItemInclude = {
  translations: true,
  variantTemplates: {
    include: {
      translations: true,
    },
    orderBy: [{ sortOrder: "asc" }, { code: "asc" }],
  },
} satisfies Prisma.MasterCatalogItemInclude;

type CartItem = Prisma.MasterCatalogItemGetPayload<{ include: typeof cartItemInclude }>;
type CartTemplate = CartItem["variantTemplates"][number];

interface AcceptedLine {
  index: number;
  item: CartItem;
  template: CartTemplate | null;
  amounts: LineAmounts;
  variantId: string;
  /** The shop's own photo of this size; null keeps the catalog's. */
  photo: string | null;
  /** Null: nothing chosen, so a new product starts with the catalog's. */
  morePhotos: string[] | null;
}

/** The shop changed between looking and saving: look again. */
class ShopChangedError extends Error {}

/** A line that can't be added; the message is shown to the shop. */
class LineError extends Error {}

function readAmount(value: number | string | null | undefined, label: string, decimals: number): number | null {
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

  return new Prisma.Decimal(value).toDecimalPlaces(decimals, Prisma.Decimal.ROUND_HALF_UP).toNumber();
}

function readAmounts(line: CartLineInput): LineAmounts {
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

function describeShopVariant(row: ShopVariantRow) {
  return row.hasVariants && row.variantName && row.variantName !== row.productName
    ? `${row.productName} (${row.variantName})`
    : row.productName;
}

function shopFingerprint(rows: ShopVariantRow[]) {
  return JSON.stringify(rows.map((row) => [row.productId, row.variantId, row.templateId, row.barcode]));
}

/** Decides what happens to each line, using only what is already loaded. */
function sortLines(lines: CartLineInput[], itemById: Map<string, CartItem>, shopRows: ShopVariantRow[]) {
  const accepted: AcceptedLine[] = [];
  const results = lines.map((line): CartLineResult => ({
    masterItemId: line.masterItemId,
    variantTemplateId: line.variantTemplateId ?? null,
    status: "FAILED",
    productId: null,
    variantId: null,
    reason: null,
  }));
  const acceptedByKey = new Map<string, AcceptedLine>();
  const acceptedByBarcode = new Map<string, AcceptedLine>();

  lines.forEach((line, index) => {
    const result = results[index]!;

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

      const match = matchMasterItemToShop(item, shopRows);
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

      const line_ = { index, item, template, amounts, variantId: newRowId(), photo: line.imageUrl ?? null, morePhotos: line.morePhotos ?? null };
      accepted.push(line_);
      acceptedByKey.set(key, line_);

      if (barcode && !sameBarcode) {
        acceptedByBarcode.set(barcode, line_);
      }

      result.status = "ADDED";
      result.variantId = line_.variantId;
    } catch (error) {
      if (!(error instanceof LineError)) {
        throw error;
      }

      result.reason = error.message;
    }
  });

  return { accepted, results };
}

/** Tax rates, units, categories and brands of the shop, in one round trip. */
async function loadShopReferences(organizationId: string) {
  const rows = await prisma.$queryRawUnsafe<
    Array<{ kind: "TAX" | "UNIT" | "CATEGORY" | "BRAND"; id: string; key: string | null; live: unknown; extra: unknown; name: string | null }>
  >(
    `SELECT 'TAX' AS "kind", "id", "code" AS "key", 1 AS "live", NULL AS "extra", NULL AS "name" FROM "TaxRate" WHERE "organizationId" = ? AND "isActive" = 1
     UNION ALL SELECT 'UNIT', "id", "code", 1, "organizationId", NULL FROM "Unit" WHERE "organizationId" = ? OR ("organizationId" IS NULL AND "isSystem" = 1)
     UNION ALL SELECT 'CATEGORY', "id", "slug", "deletedAt" IS NULL, "customFields", "name" FROM "Category" WHERE "organizationId" = ?
     UNION ALL SELECT 'BRAND', "id", "slug", "deletedAt" IS NULL, NULL, NULL FROM "Brand" WHERE "organizationId" = ?`,
    organizationId,
    organizationId,
    organizationId,
    organizationId,
  );

  const taxRateIdByCode = new Map<string, string>();
  const unitIdByCode = new Map<string, string>();
  const categoryBySlug = new Map<string, { id: string; live: boolean }>();
  const categoryIdByMasterId = new Map<string, string>();
  const ownCategoryIdByName = new Map<string, string>();
  const brandBySlug = new Map<string, { id: string; live: boolean }>();

  for (const row of rows) {
    const key = row.key ?? "";
    const live = Boolean(row.live);

    if (row.kind === "TAX") {
      taxRateIdByCode.set(key.toUpperCase(), row.id);
    } else if (row.kind === "UNIT") {
      // The shop's own unit wins over the built-in one with the same code.
      if (row.extra || !unitIdByCode.has(key.toLowerCase())) {
        unitIdByCode.set(key.toLowerCase(), row.id);
      }
    } else if (row.kind === "BRAND") {
      brandBySlug.set(key, { id: row.id, live });
    } else {
      categoryBySlug.set(key, { id: row.id, live });
      const customFields = parseJsonColumn(row.extra) as { masterCatalogCategoryId?: unknown } | null;

      // Still the same category after the shop renamed it.
      if (live && typeof customFields?.masterCatalogCategoryId === "string") {
        categoryIdByMasterId.set(customFields.masterCatalogCategoryId, row.id);
      } else if (live && row.name) {
        ownCategoryIdByName.set(categoryNameKey(row.name), row.id);
      }
    }
  }

  return { taxRateIdByCode, unitIdByCode, categoryBySlug, categoryIdByMasterId, ownCategoryIdByName, brandBySlug };
}

type ShopReferences = Awaited<ReturnType<typeof loadShopReferences>>;

/** Slugs and SKUs the shop already uses that start like ours, and who holds our barcodes. */
async function loadTakenIdentifiers(organizationId: string, slugs: string[], skus: string[], barcodes: string[]) {
  // "." sorts right after "-", so this range is exactly "slug-2", "slug-3"… and uses the index.
  const rows = await prisma.$queryRawUnsafe<Array<{ kind: "SLUG" | "SKU" | "BARCODE"; value: string; id: string; live: unknown }>>(
    `SELECT 'SLUG' AS "kind", p."slug" AS "value", p."id" AS "id", 1 AS "live"
       FROM json_each(?) base JOIN "Product" p ON p."organizationId" = ?
        AND (p."slug" = base."value" OR (p."slug" > base."value" || '-' AND p."slug" < base."value" || '.'))
     UNION SELECT 'SKU', v."sku", v."id", 1
       FROM json_each(?) base JOIN "ProductVariant" v ON v."organizationId" = ?
        AND (v."sku" = base."value" OR (v."sku" > base."value" || '-' AND v."sku" < base."value" || '.'))
     UNION SELECT 'BARCODE', v."barcode", v."id", v."deletedAt" IS NULL AND p."deletedAt" IS NULL
       FROM "ProductVariant" v JOIN "Product" p ON p."id" = v."productId"
      WHERE v."organizationId" = ? AND v."barcode" IN (SELECT "value" FROM json_each(?))`,
    JSON.stringify(slugs),
    organizationId,
    JSON.stringify(skus),
    organizationId,
    organizationId,
    JSON.stringify(barcodes),
  );

  return {
    slugs: new Set(rows.filter((row) => row.kind === "SLUG").map((row) => row.value)),
    skus: new Set(rows.filter((row) => row.kind === "SKU").map((row) => row.value)),
    barcodeHolder: new Map(
      rows.filter((row) => row.kind === "BARCODE").map((row) => [row.value, { variantId: row.id, live: Boolean(row.live) }]),
    ),
  };
}

function takeUnique(base: string, taken: Set<string>) {
  let candidate = base;

  for (let suffix = 2; taken.has(candidate); suffix += 1) {
    candidate = `${base}-${suffix}`;
  }

  taken.add(candidate);
  return candidate;
}

const productSlugBase = (item: CartItem) => slugify(item.canonicalName) || item.slug;

const skuBase = (item: CartItem, template: CartTemplate | null) =>
  [item.code, template ? template.skuSuffix ?? template.code : null]
    .filter(Boolean)
    .map((part) => String(part).trim().toUpperCase())
    .join("-");

/** Finds or plans the shop's categories (with their parents) and brands for the new products. */
async function planCategoriesAndBrands(organizationId: string, newItems: CartItem[], shop: ShopReferences, now: Date) {
  const categories: Prisma.CategoryCreateManyInput[] = [];
  const categoryTranslations: Prisma.CategoryTranslationCreateManyInput[] = [];
  const restoredCategoryIds: string[] = [];
  const brands: Prisma.BrandCreateManyInput[] = [];
  const brandTranslations: Prisma.BrandTranslationCreateManyInput[] = [];
  const restoredBrandIds: string[] = [];
  const stamps = { createdAt: now, updatedAt: now };

  const needsMasterCategories = newItems.some(
    (item) => item.masterCategoryId && !shop.categoryIdByMasterId.has(item.masterCategoryId),
  );
  const masterCategoryById = new Map(
    needsMasterCategories
      ? (
          await prisma.masterCatalogCategory.findMany({
            where: { industryId: { in: Array.from(new Set(newItems.map((item) => item.industryId))) } },
            include: { translations: true },
          })
        ).map((category) => [category.id, category])
      : [],
  );

  const resolveCategoryId = (masterCategoryId: string | null, path: string[] = []): string | null => {
    if (!masterCategoryId || path.includes(masterCategoryId)) {
      return null;
    }

    const knownId = shop.categoryIdByMasterId.get(masterCategoryId);
    const master = masterCategoryById.get(masterCategoryId);

    if (knownId || !master) {
      return knownId ?? null;
    }

    const english = master.translations.find((translation) => translation.language === LanguageCode.EN) ?? master.translations[0];
    const name = english?.name ?? master.code;
    const existing = shop.categoryBySlug.get(master.slug);
    // A category the shop typed in itself has another slug. Two with one name would confuse customers.
    const ownId = existing?.live ? undefined : shop.ownCategoryIdByName.get(categoryNameKey(name));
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
      id = newRowId();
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
        categoryTranslations.push({ id: newRowId(), categoryId: id, language, name, description, ...stamps });
      }
    }

    shop.categoryBySlug.set(master.slug, { id, live: true });
    shop.categoryIdByMasterId.set(masterCategoryId, id);
    return id;
  };

  const resolveBrandId = (item: CartItem): string | null => {
    const name = item.defaultBrandName?.trim();
    // A brand written only in Hindi or Gujarati letters has no slug; those stay on the product name.
    const slug = name ? slugify(name) : "";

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

    const id = newRowId();
    brands.push({ id, organizationId, name, slug, isActive: true, ...stamps });

    for (const [language, translated] of Object.entries(getMasterBrand(item.metadata).names)) {
      brandTranslations.push({ id: newRowId(), brandId: id, language: language as LanguageCode, name: translated, ...stamps });
    }

    shop.brandBySlug.set(slug, { id, live: true });
    return id;
  };

  const byItemId = new Map(
    newItems.map((item) => [item.id, { categoryId: resolveCategoryId(item.masterCategoryId), brandId: resolveBrandId(item) }]),
  );

  return { byItemId, categories, categoryTranslations, restoredCategoryIds, brands, brandTranslations, restoredBrandIds };
}

async function planCart(organizationId: string, actorUserId: string, input: CartInput) {
  const itemIds = Array.from(new Set(input.lines.map((line) => line.masterItemId)));
  const items = await prisma.masterCatalogItem.findMany({ where: { id: { in: itemIds } }, include: cartItemInclude });
  const barcodes = collectBarcodes(items);
  const shopRows = await loadShopVariants(prisma, organizationId, itemIds, barcodes);
  const { accepted, results } = sortLines(input.lines, new Map(items.map((item) => [item.id, item])), shopRows);
  const loadCurrentRows = (db: DbClient) => loadShopVariants(db, organizationId, itemIds, barcodes);

  if (accepted.length === 0) {
    return { results, save: null };
  }

  const linesByItem = new Map<CartItem, AcceptedLine[]>();

  for (const line of accepted) {
    linesByItem.set(line.item, [...(linesByItem.get(line.item) ?? []), line]);
  }

  const matchByItem = new Map(Array.from(linesByItem.keys(), (item) => [item, matchMasterItemToShop(item, shopRows)]));
  const newItems = Array.from(linesByItem.keys()).filter((item) => !matchByItem.get(item)!.product);

  const now = new Date();
  const stamps = { createdAt: now, updatedAt: now };
  const shop = await loadShopReferences(organizationId);
  const refs = await planCategoriesAndBrands(organizationId, newItems, shop, now);
  const taken = await loadTakenIdentifiers(
    organizationId,
    newItems.map(productSlugBase),
    accepted.map((line) => skuBase(line.item, line.template)),
    barcodes,
  );
  const unitId = (code: string | null | undefined) => (code ? shop.unitIdByCode.get(code.trim().toLowerCase()) ?? null : null);

  const products: Prisma.ProductCreateManyInput[] = [];
  const productTranslations: Prisma.ProductTranslationCreateManyInput[] = [];
  const variants: Prisma.ProductVariantCreateManyInput[] = [];
  const variantTranslations: Prisma.ProductVariantTranslationCreateManyInput[] = [];
  const balances: Prisma.InventoryBalanceCreateManyInput[] = [];
  const ledger: Prisma.InventoryLedgerCreateManyInput[] = [];
  const freedBarcodeVariantIds: string[] = [];
  const productIdsGettingSizes: string[] = [];
  const morePhotosByExistingId = new Map<string, string[]>();
  const usedBarcodes = new Set<string>();
  const referenceId = generateDocumentNumber("OPEN");

  for (const [item, itemLines] of linesByItem) {
    const { product: existing, productRows } = matchByItem.get(item)!;
    const productId = existing?.productId ?? newRowId();
    const primaryUnitId = unitId(item.defaultUnitCode);
    // In the catalog's order, so sizes show small to large whatever order they were tapped in.
    const ordered = [...itemLines].sort(
      (left, right) =>
        (left.template ? item.variantTemplates.indexOf(left.template) : 0) -
        (right.template ? item.variantTemplates.indexOf(right.template) : 0),
    );
    const defaultLine = productRows.some((row) => row.variantId && row.isDefault)
      ? null
      : ordered.find((line) => line.template?.isDefault) ?? ordered[0]!;
    // Sizes keep their own main photo; the other photos belong to the product.
    const chosen = ordered.flatMap((line) => line.morePhotos ?? []);
    const useCatalogs = !existing && ordered.every((line) => line.morePhotos === null);
    const morePhotos = Array.from(new Set(useCatalogs ? photoLinks(item.morePhotos) : chosen)).slice(0, MAX_MORE_PHOTOS);

    if (existing && morePhotos.length > 0) {
      morePhotosByExistingId.set(productId, morePhotos);
    }

    if (!existing) {
      products.push({
        id: productId,
        organizationId,
        ...refs.byItemId.get(item.id)!,
        taxRateId: item.defaultTaxCode ? shop.taxRateIdByCode.get(item.defaultTaxCode.trim().toUpperCase()) ?? null : null,
        industryId: item.industryId,
        masterCatalogItemId: item.id,
        name: item.canonicalName,
        slug: takeUnique(productSlugBase(item), taken.slugs),
        description: item.canonicalDescription,
        productType: item.variantTemplates.length > 0 ? ProductType.VARIABLE : item.productType,
        sourceType: ProductSourceType.MASTER_TEMPLATE,
        status: ProductStatus.ACTIVE,
        hasVariants: item.variantTemplates.length > 0,
        trackInventory: item.trackInventory,
        allowBackorder: item.allowBackorder,
        allowNegativeStock: item.allowNegativeStock,
        trackMethod: item.defaultTrackMethod,
        primaryUnitId,
        imageUrl: defaultLine?.photo ?? item.defaultImageUrl ?? getMasterPhotoUrl(defaultLine?.template?.metadata),
        morePhotos: morePhotos.length > 0 ? morePhotos : undefined,
        tags: parseJsonColumn(item.tags) as Prisma.InputJsonValue,
        customFields: parseJsonColumn(item.customFieldsTemplate) as Prisma.InputJsonValue,
        metadata: { importedFromMasterCatalog: true, masterCatalogItemId: item.id },
        createdById: actorUserId,
        updatedById: actorUserId,
        ...stamps,
      });

      for (const { language, name, description } of item.translations) {
        productTranslations.push({ id: newRowId(), productId, language, name, description, ...stamps });
      }
    } else if (!existing.hasVariants) {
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
        attributes: parseJsonColumn(template?.attributes) as Prisma.InputJsonValue,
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
        imageUrl: line.photo ?? getMasterPhotoUrl(template?.metadata) ?? item.defaultImageUrl,
        metadata: template ? { masterCatalogVariantTemplateId: template.id } : undefined,
        // Sizes are listed oldest first.
        createdAt: new Date(now.getTime() + position),
        updatedAt: now,
      });

      for (const { language, name } of template?.translations ?? item.translations) {
        variantTranslations.push({ id: newRowId(), variantId, language, name, ...stamps });
      }

      if (item.trackInventory) {
        // Also at 0, so the size is on the shop's stock list waiting for its count.
        const stockRow = { organizationId, branchId: input.branchId, productId, variantId };
        balances.push({ id: newRowId(), ...stockRow, onHand: amounts.openingStock, reserved: 0, incoming: 0, updatedAt: now });

        if (amounts.openingStock > 0) {
          ledger.push({
            id: newRowId(),
            ...stockRow,
            movementType: StockMovementType.OPENING,
            referenceType: ReferenceType.MANUAL,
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
  const productIdByVariantId = new Map(variants.map((variant) => [variant.id!, variant.productId]));

  for (const result of results) {
    result.productId ??= result.variantId ? productIdByVariantId.get(result.variantId) ?? null : null;
  }

  const save = async (tx: DbClient) => {
    // First on purpose: this write makes any other server process wait for us, so the check right
    // after it can't go stale.
    await createAuditLog(tx, {
      organizationId,
      actorUserId,
      action: AuditAction.CREATE,
      entityType: "MasterCatalogCartImport",
      entityId: referenceId,
      after: {
        branchId: input.branchId,
        added: accepted.map(({ item, template, amounts, variantId }) => ({
          masterItemId: item.id,
          variantTemplateId: template?.id ?? null,
          productId: productIdByVariantId.get(variantId)!,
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
        data: { hasVariants: true, productType: ProductType.VARIABLE, updatedById: actorUserId },
      });
    }

    for (const [id, photos] of morePhotosByExistingId) {
      const product = await tx.product.findUniqueOrThrow({ where: { id }, select: { morePhotos: true } });
      const before = Array.isArray(product.morePhotos) ? product.morePhotos.filter((url): url is string => typeof url === "string") : [];
      const all = Array.from(new Set([...before, ...photos])).slice(0, MAX_MORE_PHOTOS);
      await tx.product.update({ where: { id }, data: { morePhotos: all, updatedById: actorUserId } });
    }

    await insertRows(tx, "Category", refs.categories);
    await insertRows(tx, "CategoryTranslation", refs.categoryTranslations);
    await insertRows(tx, "Brand", refs.brands);
    await insertRows(tx, "BrandTranslation", refs.brandTranslations);
    await insertRows(tx, "Product", products);
    await insertRows(tx, "ProductTranslation", productTranslations);
    await insertRows(tx, "ProductVariant", variants);
    await insertRows(tx, "ProductVariantTranslation", variantTranslations);
    await insertRows(tx, "InventoryBalance", balances);
    await insertRows(tx, "InventoryLedger", ledger);
  };

  return { results, save };
}

function isWorthRetrying(error: unknown) {
  return (
    error instanceof ShopChangedError ||
    isUniqueConstraintError(error) ||
    // P1008 "Operation has timed out" is what Prisma makes of SQLITE_BUSY: another server is writing.
    (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P1008") ||
    (error instanceof Error && /SQLITE_BUSY|database (table )?is locked/i.test(error.message))
  );
}

export async function importMasterCatalogCart(organizationId: string, actorUserId: string, input: CartInput) {
  await assertBranchInOrg(prisma, organizationId, input.branchId);

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const { results, save } = await planCart(organizationId, actorUserId, input);

    if (save) {
      try {
        await prisma.$transaction(save, TRANSACTION_OPTIONS);
      } catch (error) {
        if (!isWorthRetrying(error)) {
          throw error;
        }

        await new Promise((resolve) => setTimeout(resolve, (1 + Math.random()) * 100 * attempt));
        continue;
      }

      await invalidateOrgCatalogMetadata(organizationId);
    }

    const count = (status: CartLineResult["status"]) => results.filter((result) => result.status === status).length;

    return { added: count("ADDED"), skipped: count("ALREADY_IN_SHOP"), failed: count("FAILED"), results };
  }

  throw ApiError.conflict("Someone else is adding products to this shop right now. Please try again in a moment.");
}
