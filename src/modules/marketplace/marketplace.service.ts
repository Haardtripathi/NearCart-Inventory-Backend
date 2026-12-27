import { computeAmountToCollect, parseOrderPayment } from "../../utils/orderPayment";
import { parseDelay, parsePickupProblem } from "../../utils/roadReports";
import { parsePhotoItems, type PhotoItems } from "../../utils/photoItems";
import { answerPhotoItems } from "../sales-orders/photo-items.service";
import { addItemsToOrder, cancelAddingItems, startAddingItems } from "../sales-orders/add-items.service";
import { parseAddItems, type AddedLine } from "../../utils/addItems";
import {
  AuditAction,
  DeliverySpeed,
  LanguageCode,
  NotificationLogType,
  OrderSource,
  PaymentStatus,
  ProductStatus,
  Prisma,
  type SalesOrder,
  SalesOrderStatus,
} from "@prisma/client";

import { prisma } from "../../config/prisma";
import { env } from "../../config/env";
import { ApiError } from "../../utils/ApiError";
import { assertBranchInOrg, assertOrganizationExists } from "../../utils/guards";
import { toDecimal } from "../../utils/decimal";
import { toNullableJsonValue } from "../../utils/json";
import { buildBridgedDeliveryAddress, isPrepaidOnline, type BridgedOrderPaymentInput } from "../../utils/orderPayment";
import type { OrderWishes } from "../../utils/orderWishes";
import { isCustomerBlocked } from "../sales-orders/customer-trust.service";
import {
  clearOpenPartialFulfilment,
  isOpenPartialFulfilmentState,
  parsePartialFulfilment,
} from "../../utils/partialFulfilment";
import { takenOffView } from "../../utils/takenOff";
import {
  createLocaleContext,
  type LocaleContext,
  serializeLocalizedEntity,
} from "../../utils/localization";
import { generateDocumentNumber } from "../../utils/numbering";
import { buildPagination, getPagination } from "../../utils/pagination";
import { getAvailableStock, isLowStock } from "../../utils/stock";
import { isUniqueConstraintError } from "../../utils/prismaErrors";
import { createAuditLog } from "../audit/audit.service";
import {
  acceptPartialFulfilment,
  declinePartialFulfilment,
  parseDeliveryAddressCoords,
  type RevisedPaymentInput,
} from "../sales-orders/sales-orders.service";
import { cancelSalesOrder } from "../sales-orders/sales-orders.service";
import { resolveDriverAcceptance } from "../driver-orders/driver-orders.service";
import { plannerConfig } from "../dispatch/dispatch.service";
import { evaluateRoute, remainingTripStops, type PlannerStop } from "../dispatch/dispatch.planner";
import { recordNotificationLog } from "../notifications/notifications.service";
import { renderNoticeEmail, sendMail } from "../../utils/mailer";
import { sendPushToOrgStaff, sendPushToTokens } from "../../services/push-notification.service";
import { MANAGER_ROLES } from "../../constants/roles";
import { hasBranchAccess } from "../../utils/branchAccess";
import {
  UNTRACKED_AVAILABLE_QTY,
  findLiveShops,
  listShopWords,
  searchShops,
  selectCatalogCandidates,
  type CatalogSort,
  type SearchedShop,
} from "./marketplace-catalog.query";
import { correctSearch, parseSearch, searchRelevance } from "../../utils/searchWords";
import {
  ensureCatalogMetadataCoverage,
  getOrgCatalogMetadata,
  loadMetadataOfProducts,
  readThroughJsonCache,
  type OrgCatalogMetadataIndex,
} from "./marketplace-metadata.cache";
import { avoidedDriversOf } from "../drivers/driver-ratings.service";
import { nextPackCall, windowText } from "../../utils/deliveryWindow";
import { shopTitle } from "../../utils/shopTitle";

type RequestedLocaleOptions = {
  requestedLanguage?: LanguageCode | null;
};

function toNumber(value: Prisma.Decimal.Value | null | undefined) {
  return Number(new Prisma.Decimal(value ?? 0).toString());
}

function toRoundedPrice(value: Prisma.Decimal.Value | null | undefined) {
  return Math.round(toNumber(value));
}

function buildTranslationMap<
  TTranslation extends {
    language: LanguageCode;
    name?: string | null;
    description?: string | null;
  },
>(translations: TTranslation[]) {
  return translations.reduce<
    Partial<Record<Lowercase<LanguageCode>, { name: string | null; description: string | null }>>
  >((accumulator, translation) => {
    const languageKey = translation.language.toLowerCase() as Lowercase<LanguageCode>;

    accumulator[languageKey] = {
      name: translation.name ?? null,
      description: translation.description ?? null,
    };

    return accumulator;
  }, {});
}

async function getMarketplaceOrganization(
  organizationId: string,
  options: RequestedLocaleOptions = {},
) {
  const organization = await prisma.organization.findFirst({
    where: {
      id: organizationId,
      deletedAt: null,
    },
    select: {
      id: true,
      name: true,
      slug: true,
      status: true,
      currencyCode: true,
      defaultLanguage: true,
      // The branch list that used to be selected here was never read by any caller of this
      // helper — every one of them resolves the single branch it was asked about via
      // getMarketplaceBranch, and only listMarketplaceOrganizations (which has its own query)
      // returns branches. As a nested relation it cost a second remote round trip on the front
      // of every catalog, product, availability, categories and brands request: 78ms of the
      // ~250ms budget, measured, for data that was thrown away.
    },
  });

  if (!organization || organization.status !== "ACTIVE") {
    throw ApiError.notFound("Active organization not found");
  }

  return {
    organization,
    localeContext: createLocaleContext({
      requestedLanguage: options.requestedLanguage ?? null,
      orgDefaultLanguage: organization.defaultLanguage,
    }),
  };
}

async function getMarketplaceBranch(
  organizationId: string,
  branchId: string,
  localeContext: LocaleContext,
) {
  const branch = await prisma.branch.findFirst({
    where: {
      id: branchId,
      organizationId,
      deletedAt: null,
      isActive: true,
    },
  });

  if (!branch) {
    throw ApiError.notFound("Active branch not found for this organization");
  }

  return serializeLocalizedEntity(branch, localeContext);
}

interface MarketplaceVariantRecord {
  id: string;
  sku: string;
  barcode: string | null;
  name: string;
  imageUrl: string | null;
  sellingPrice: Prisma.Decimal;
  mrp: Prisma.Decimal | null;
  reorderLevel: Prisma.Decimal;
  minStockLevel: Prisma.Decimal;
  isDefault: boolean;
  unitId: string | null;
  stockVariantId: string | null;
  stockFactor: Prisma.Decimal | null;
  translations: Array<{ language: LanguageCode; name: string }>;
  trackInventory: boolean;
  balances: Array<{ onHand: Prisma.Decimal; reserved: Prisma.Decimal }>;
}

interface MarketplaceProductRecord {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  imageUrl: string | null;
  hasVariants: boolean;
  maxPerOrder: number | null;
  foodType: string | null;
  morePhotos: Prisma.JsonValue;
  categoryId: string | null;
  brandId: string | null;
  primaryUnitId: string | null;
  translations: Array<{ language: LanguageCode; name: string; description: string | null }>;
  variants: MarketplaceVariantRecord[];
}

/**
 * Loads the products matching `productWhere`, with the variants, translations and live branch
 * stock the marketplace response needs.
 *
 * WHY THIS IS FIVE FLAT QUERIES AND NOT ONE NESTED `select`:
 *
 * Prisma resolves a nested selection one relation LEVEL at a time, and every level is a separate
 * round trip to the remote Turso database. The nested version of this read was
 * Product -> (translations, variants) -> (variant translations, balances): three sequential levels,
 * 149ms measured for eight products, and the second and third levels could not start until the one
 * above them came back.
 *
 * Expressing each leaf as its own query with a RELATION FILTER (`{ product: productWhere }`) means
 * the database, not this process, resolves which rows belong to the page — so all five go out at
 * once and the whole read costs one round trip's latency instead of three. Nothing is fetched that
 * the nested form did not fetch; the rows are just stitched back together here.
 *
 * Category, brand and unit are deliberately absent: they are slow-changing display metadata served
 * from the cached per-organization snapshot (marketplace-metadata.cache.ts). Stock is deliberately
 * present: `balances` is read live, on every request, and is never cached anywhere.
 */
async function hydrateMarketplaceProducts(
  onlineWhere: Prisma.ProductWhereInput,
  // Several only when each belongs to another organization: stock is then still one row per variant.
  branchId: string | string[],
): Promise<MarketplaceProductRecord[]> {
  const productWhere: Prisma.ProductWhereInput = { ...onlineWhere, shopOnly: false };
  const activeVariantWhere: Prisma.ProductVariantWhereInput = {
    product: productWhere,
    deletedAt: null,
    isActive: true,
    // No price yet (e.g. just imported from the master catalog): never sold for ₹0. Prices are
    // served in whole rupees, so anything under 50 paise is ₹0 too. Same rule in the catalog query.
    sellingPrice: { gte: 0.5 },
  };

  const [products, productTranslations, variants, variantTranslations, balances] = await Promise.all([
    prisma.product.findMany({
      where: productWhere,
      select: {
        id: true,
        slug: true,
        name: true,
        description: true,
        imageUrl: true,
        hasVariants: true,
        maxPerOrder: true,
        foodType: true,
        morePhotos: true,
        trackInventory: true,
        categoryId: true,
        brandId: true,
        primaryUnitId: true,
      },
    }),
    prisma.productTranslation.findMany({
      where: { product: productWhere },
      select: { productId: true, language: true, name: true, description: true },
      orderBy: { language: "asc" },
    }),
    prisma.productVariant.findMany({
      where: activeVariantWhere,
      select: {
        id: true,
        productId: true,
        sku: true,
        barcode: true,
        name: true,
        imageUrl: true,
        sellingPrice: true,
        mrp: true,
        reorderLevel: true,
        minStockLevel: true,
        isDefault: true,
        unitId: true,
        stockVariantId: true,
        stockFactor: true,
      },
      // Same ordering the nested `variants` selection used, so getDefaultVariant still picks the
      // flagged default and otherwise the oldest active variant.
      orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
    }),
    prisma.productVariantTranslation.findMany({
      where: { variant: activeVariantWhere },
      select: { variantId: true, language: true, name: true },
      orderBy: { language: "asc" },
    }),
    prisma.inventoryBalance.findMany({
      where: { branchId: Array.isArray(branchId) ? { in: branchId } : branchId, variant: activeVariantWhere },
      select: { variantId: true, onHand: true, reserved: true },
    }),
  ]);

  const translationsByProductId = new Map<string, MarketplaceProductRecord["translations"]>();

  for (const translation of productTranslations) {
    const bucket = translationsByProductId.get(translation.productId);
    const entry = {
      language: translation.language,
      name: translation.name,
      description: translation.description,
    };

    if (bucket) {
      bucket.push(entry);
    } else {
      translationsByProductId.set(translation.productId, [entry]);
    }
  }

  const translationsByVariantId = new Map<string, MarketplaceVariantRecord["translations"]>();

  for (const translation of variantTranslations) {
    const bucket = translationsByVariantId.get(translation.variantId);
    const entry = { language: translation.language, name: translation.name };

    if (bucket) {
      bucket.push(entry);
    } else {
      translationsByVariantId.set(translation.variantId, [entry]);
    }
  }

  // At most one balance row per variant+branch (InventoryBalance is unique on
  // organizationId+branchId+variantId), but it stays an array so resolveVariantStockSummary's
  // `balances[0] ?? null` — and its "no row means zero stock" behaviour — is unchanged.
  const balancesByVariantId = new Map<string, MarketplaceVariantRecord["balances"]>();

  for (const balance of balances) {
    const bucket = balancesByVariantId.get(balance.variantId);
    const entry = { onHand: balance.onHand, reserved: balance.reserved };

    if (bucket) {
      bucket.push(entry);
    } else {
      balancesByVariantId.set(balance.variantId, [entry]);
    }
  }

  const trackedProductIds = new Set(products.filter((product) => product.trackInventory).map((product) => product.id));
  const variantsByProductId = new Map<string, MarketplaceVariantRecord[]>();

  for (const variant of variants) {
    const entry: MarketplaceVariantRecord = {
      id: variant.id,
      sku: variant.sku,
      barcode: variant.barcode,
      name: variant.name,
      imageUrl: variant.imageUrl,
      sellingPrice: variant.sellingPrice,
      mrp: variant.mrp,
      trackInventory: trackedProductIds.has(variant.productId),
      reorderLevel: variant.reorderLevel,
      minStockLevel: variant.minStockLevel,
      isDefault: variant.isDefault,
      unitId: variant.unitId,
      stockVariantId: variant.stockVariantId,
      stockFactor: variant.stockFactor,
      translations: translationsByVariantId.get(variant.id) ?? [],
      balances: balancesByVariantId.get(variant.id) ?? [],
    };

    const bucket = variantsByProductId.get(variant.productId);

    if (bucket) {
      bucket.push(entry);
    } else {
      variantsByProductId.set(variant.productId, [entry]);
    }
  }

  // Loose goods: 250 g, 500 g, 1 kg, 2 kg, although the full size was there first.
  for (const sizes of variantsByProductId.values()) {
    if (sizes.some((size) => size.stockFactor)) sizes.sort((a, b) => toNumber(a.stockFactor ?? 1) - toNumber(b.stockFactor ?? 1));
  }

  return products.map((product) => ({
    id: product.id,
    slug: product.slug,
    name: product.name,
    description: product.description,
    imageUrl: product.imageUrl,
    hasVariants: product.hasVariants,
    maxPerOrder: product.maxPerOrder,
    foodType: product.foodType,
    morePhotos: product.morePhotos,
    categoryId: product.categoryId,
    brandId: product.brandId,
    primaryUnitId: product.primaryUnitId,
    translations: translationsByProductId.get(product.id) ?? [],
    variants: variantsByProductId.get(product.id) ?? [],
  }));
}

/** Category/brand/unit ids a hydrated product page actually references, for the cache backstop. */
function collectMetadataReferences(products: MarketplaceProductRecord[]) {
  const categoryIds = new Set<string>();
  const brandIds = new Set<string>();
  const unitIds = new Set<string>();

  for (const product of products) {
    if (product.categoryId) {
      categoryIds.add(product.categoryId);
    }

    if (product.brandId) {
      brandIds.add(product.brandId);
    }

    if (product.primaryUnitId) {
      unitIds.add(product.primaryUnitId);
    }

    for (const variant of product.variants) {
      if (variant.unitId) {
        unitIds.add(variant.unitId);
      }
    }
  }

  return { categoryIds, brandIds, unitIds };
}

/**
 * Loads the cached catalog metadata and guarantees it covers every id these products reference.
 * Callers that already have the metadata in hand (the catalog listing fetches it in parallel with
 * the candidate query) pass it in instead of loading it twice.
 */
async function resolveMetadataFor(
  organizationId: string,
  products: MarketplaceProductRecord[],
  preloaded?: OrgCatalogMetadataIndex,
) {
  const metadata = preloaded ?? (await getOrgCatalogMetadata(organizationId));
  await ensureCatalogMetadataCoverage(metadata, collectMetadataReferences(products));

  return metadata;
}

async function getMarketplaceProductRecord(
  organizationId: string,
  branchId: string,
  productId: string,
) {
  const [product] = await hydrateMarketplaceProducts(
    {
      id: productId,
      organizationId,
      deletedAt: null,
      status: ProductStatus.ACTIVE,
    },
    branchId,
  );

  if (!product) {
    throw ApiError.notFound("Active product not found");
  }

  return product;
}

function getDefaultVariant(product: MarketplaceProductRecord) {
  return product.variants.find((variant) => variant.isDefault) ?? product.variants[0] ?? null;
}

function resolveVariantStockSummary(
  variant: NonNullable<MarketplaceProductRecord["variants"][number]>,
  maxPerOrder: number | null,
) {
  // Every cart and checkout already stops at `availableQty`, so the shop's limit needs nothing more.
  const cap = maxPerOrder ?? Infinity;
  // "Track stock" switched off means the shop keeps no count, not that it has none.
  if (!variant.trackInventory) {
    return { availableQty: Math.min(cap, UNTRACKED_AVAILABLE_QTY), stockStatus: "IN_STOCK", isAvailable: true };
  }

  const balance = variant.balances[0] ?? null;
  const onHand = balance?.onHand ?? 0;
  const reserved = balance?.reserved ?? 0;
  const available = getAvailableStock(onHand, reserved);
  const availableQty = Math.max(0, Math.floor(toNumber(available)));
  const lowStock = availableQty > 0 && isLowStock(onHand, variant.reorderLevel, variant.minStockLevel);

  return {
    availableQty: Math.min(cap, availableQty),
    stockStatus:
      availableQty <= 0 ? "OUT_OF_STOCK" : lowStock ? "LOW_STOCK" : "IN_STOCK",
    isAvailable: availableQty > 0,
  };
}

function serializeMarketplaceVariant(
  variant: MarketplaceProductRecord["variants"][number],
  maxPerOrder: number | null,
  localeContext: LocaleContext,
  metadata: OrgCatalogMetadataIndex,
) {
  const localizedVariant = serializeLocalizedEntity(variant, localeContext);
  const unit = variant.unitId ? metadata.unitById.get(variant.unitId) ?? null : null;
  const localizedUnit = unit ? serializeLocalizedEntity(unit, localeContext) : null;
  const stock = resolveVariantStockSummary(variant, maxPerOrder);

  return {
    id: variant.id,
    sku: variant.sku,
    barcode: variant.barcode,
    name: localizedVariant.displayName ?? variant.name,
    imageUrl: variant.imageUrl,
    price: toRoundedPrice(variant.sellingPrice),
    mrp: variant.mrp ? toRoundedPrice(variant.mrp) : null,
    unitLabel:
      localizedUnit?.displayName ??
      localizedUnit?.symbol ??
      localizedUnit?.name ??
      null,
    isDefault: variant.isDefault,
    translations: buildTranslationMap(variant.translations),
    stock,
  };
}

function listProductPhotos(product: MarketplaceProductRecord, sizePhoto: string | null): string[] {
  const more = Array.isArray(product.morePhotos) ? product.morePhotos.filter((url): url is string => typeof url === "string") : [];
  if (more.length === 0) return [];
  const main = sizePhoto ?? product.imageUrl;
  return [...new Set(main ? [main, ...more] : more)];
}

function serializeMarketplaceProduct(
  product: MarketplaceProductRecord,
  localeContext: LocaleContext,
  metadata: OrgCatalogMetadataIndex,
) {
  const localizedProduct = serializeLocalizedEntity(product, localeContext);
  const category = product.categoryId ? metadata.categoryById.get(product.categoryId) ?? null : null;
  const brand = product.brandId ? metadata.brandById.get(product.brandId) ?? null : null;
  const primaryUnit = product.primaryUnitId ? metadata.unitById.get(product.primaryUnitId) ?? null : null;
  const localizedCategory = category ? serializeLocalizedEntity(category, localeContext) : null;
  const localizedBrand = brand ? serializeLocalizedEntity(brand, localeContext) : null;
  const localizedPrimaryUnit = primaryUnit ? serializeLocalizedEntity(primaryUnit, localeContext) : null;
  const defaultVariant = getDefaultVariant(product);
  const serializedVariants = product.variants.map((variant) =>
    serializeMarketplaceVariant(variant, product.maxPerOrder, localeContext, metadata),
  );
  const primaryVariant = defaultVariant
    ? serializedVariants.find((variant) => variant.id === defaultVariant.id) ?? null
    : null;

  if (!primaryVariant) {
    return null;
  }

  return {
    id: product.id,
    slug: product.slug,
    name: localizedProduct.displayName ?? product.name,
    description: localizedProduct.displayDescription ?? product.description ?? null,
    imageUrl: primaryVariant.imageUrl ?? product.imageUrl ?? null,
    price: primaryVariant.price,
    mrp: primaryVariant.mrp,
    stockStatus: primaryVariant.stock.stockStatus,
    availableQty: primaryVariant.stock.availableQty,
    maxPerOrder: product.maxPerOrder,
    foodType: product.foodType,
    // All of them, the one on the card first; empty when there is only that one.
    photos: listProductPhotos(product, primaryVariant.imageUrl),
    isAvailable: primaryVariant.stock.isAvailable,
    category: localizedCategory
      ? {
          id: localizedCategory.id,
          slug: localizedCategory.slug,
          name: localizedCategory.displayName ?? localizedCategory.name,
        }
      : null,
    brand: localizedBrand
      ? {
          id: localizedBrand.id,
          slug: localizedBrand.slug,
          name: localizedBrand.displayName ?? localizedBrand.name,
        }
      : null,
    unitLabel:
      primaryVariant.unitLabel ??
      localizedPrimaryUnit?.displayName ??
      localizedPrimaryUnit?.symbol ??
      localizedPrimaryUnit?.name ??
      null,
    hasVariants: product.hasVariants,
    variantCount: serializedVariants.length,
    primaryVariantId: primaryVariant.id,
    translations: buildTranslationMap(product.translations),
    variants: serializedVariants,
  };
}

// The shop directory is read on every customer app open and fans out from NearCart's public
// endpoints, but it only changes when a shop is onboarded, renamed, deactivated or gains a
// branch. 60s of staleness is invisible to a shopper and cannot produce a bad order: the write
// path re-checks the branch's isActive itself before accepting anything (see
// createBridgedSalesOrder), so a branch that went inactive in the last minute still refuses the
// order even if it is briefly still listed here.
const ORGANIZATIONS_CACHE_TTL_SECONDS = 60;
const ORGANIZATIONS_CACHE_KEY = "mp-organizations:v1";

// Derived from the loader rather than hand-written so the cached shape can never drift from the
// uncached one. Everything in it is JSON-safe (strings, booleans, enum string unions) — no Date
// or Decimal, which would not survive the JSON round trip through Redis.
type MarketplaceOrganizationsResult = Awaited<ReturnType<typeof loadMarketplaceOrganizations>>;

function isMarketplaceOrganizationsResult(value: unknown): value is MarketplaceOrganizationsResult {
  return typeof value === "object" && value !== null && Array.isArray((value as MarketplaceOrganizationsResult).items);
}

export async function listMarketplaceOrganizations(query: { search?: string }) {
  // Only the unfiltered directory is cached. A `search` term is deliberately read through to the
  // database rather than filtered in JS over a cached list, because Prisma's `contains` compiles
  // to SQL LIKE and matching that exactly in JavaScript (case folding, non-ASCII) is the kind of
  // near-miss that quietly changes which shops a customer can find.
  if (query.search) {
    return loadMarketplaceOrganizations(query.search);
  }

  return readThroughJsonCache(
    ORGANIZATIONS_CACHE_KEY,
    ORGANIZATIONS_CACHE_TTL_SECONDS,
    isMarketplaceOrganizationsResult,
    () => loadMarketplaceOrganizations(undefined),
  );
}

async function loadMarketplaceOrganizations(search: string | undefined) {
  const organizations = await prisma.organization.findMany({
    where: {
      deletedAt: null,
      status: "ACTIVE",
      ...(search
        ? {
            OR: [
              { name: { contains: search } },
              { slug: { contains: search } },
            ],
          }
        : {}),
    },
    select: {
      id: true,
      name: true,
      slug: true,
      currencyCode: true,
      status: true,
      branches: {
        where: {
          deletedAt: null,
        },
        orderBy: [{ isActive: "desc" }, { createdAt: "asc" }],
        select: {
          id: true,
          code: true,
          name: true,
          type: true,
          city: true,
          isActive: true,
        },
      },
    },
    orderBy: {
      name: "asc",
    },
  });

  return {
    items: organizations.map((organization) => ({
      id: organization.id,
      name: organization.name,
      slug: organization.slug,
      currencyCode: organization.currencyCode,
      status: organization.status,
      branches: organization.branches.map((branch) => ({
        id: branch.id,
        code: branch.code,
        name: branch.name,
        type: branch.type,
        city: branch.city,
        isActive: branch.isActive,
      })),
    })),
  };
}

export async function listMarketplaceCatalog(
  organizationId: string,
  query: {
    branchId: string;
    page: number;
    limit: number;
    search?: string;
    category?: string;
    brand?: string;
    inStockOnly?: boolean;
    vegOnly?: boolean;
    sort: CatalogSort;
  },
  options: RequestedLocaleOptions = {},
) {
  const { organization, localeContext } = await getMarketplaceOrganization(organizationId, options);
  const { page, limit, skip } = getPagination(query.page, query.limit);

  // Independent of each other and each a separate remote round trip, so they go out together
  // rather than one after another — this endpoint's cost is round-trip latency, not row count.
  // The candidate query resolves filter + sort + page + total in the database (see
  // marketplace-catalog.query.ts) instead of loading the whole catalog and slicing it in JS.
  const [branch, candidates, preloadedMetadata, categoryCounts] = await Promise.all([
    getMarketplaceBranch(organizationId, query.branchId, localeContext),
    selectCatalogCandidates(organizationId, query, localeContext, { skip, take: limit }),
    getOrgCatalogMetadata(organizationId),
    // Customer-facing category rail (2026-09-26): only categories that actually hold active
    // products, with how many. The org's category list includes every seeded industry default and
    // parent category, so a new shop's rail was mostly "No products here" dead ends.
    prisma.product.groupBy({
      by: ["categoryId"],
      where: { organizationId, deletedAt: null, status: ProductStatus.ACTIVE, shopOnly: false, categoryId: { not: null } },
      _count: { _all: true },
    }),
  ]);
  const productCountByCategory = new Map(
    categoryCounts.flatMap((row) => (row.categoryId ? [[row.categoryId, row._count._all] as const] : [])),
  );

  // Only the ids on this page get the full per-product read, so the hydrate cost is bounded by
  // `limit` rather than by how many products the shop sells.
  const products = candidates.productIds.length
    ? await hydrateMarketplaceProducts({ id: { in: candidates.productIds } }, query.branchId)
    : [];

  const metadata = await resolveMetadataFor(organizationId, products, preloadedMetadata);
  const productById = new Map(products.map((product) => [product.id, product]));

  // `findMany` with an `in` filter has no ordering guarantee, so the page is rebuilt in the order
  // the candidate query decided on.
  const items = candidates.productIds
    .map((productId) => productById.get(productId))
    .filter((product): product is MarketplaceProductRecord => Boolean(product))
    .map((product) => serializeMarketplaceProduct(product, localeContext, metadata))
    .filter((product): product is NonNullable<typeof product> => Boolean(product));

  return {
    items,
    pagination: buildPagination(page, limit, candidates.totalItems),
    filters: {
      // Served from the same cached snapshot as the product rows above — previously these were two
      // more awaited calls that each re-fetched the organization and then its categories/brands,
      // eight further round trips on every catalog page view.
      categories: serializeCatalogCategories(metadata, localeContext)
        .filter((category) => productCountByCategory.has(category.id))
        .map((category) => ({ ...category, productCount: productCountByCategory.get(category.id) ?? 0 })),
      brands: serializeCatalogBrands(metadata, localeContext),
    },
    shopInventory: {
      organization: {
        id: organization.id,
        name: organization.name,
        slug: organization.slug,
        currencyCode: organization.currencyCode,
      },
      branch,
    },
  };
}

/**
 * One search over the shops near a customer (NearCart sends them). Best matches first, at most
 * `limitPerShop` from each shop, with live prices and stock. A shop missing from `shops` in the
 * answer is not open for business here.
 *
 * When nothing matches, typing slips are put right from the words these shops use, and
 * `correctedSearch` says what was searched for instead.
 */
export async function searchMarketplace(
  input: { shops: SearchedShop[]; search: string; limitPerShop: number; inStockOnly: boolean; vegOnly?: boolean },
  options: RequestedLocaleOptions = {},
) {
  // Two storefronts can point at one branch; it is searched once.
  const asked = [...new Map(input.shops.map((shop) => [shop.branchId, shop])).values()];
  let search = input.search;
  let correctedSearch: string | null = null;
  const [liveShops, firstHits] = await Promise.all([findLiveShops(asked), searchShops(asked, search, input)]);
  const live = new Map(liveShops.map((shop) => [shop.branchId, shop]));
  let hits = firstHits.filter((hit) => live.has(hit.branchId));

  if (hits.length === 0 && liveShops.length > 0) {
    const corrected = correctSearch(search, await listShopWords(liveShops));
    if (corrected) {
      hits = await searchShops(liveShops, corrected, input);
      if (hits.length > 0) search = correctedSearch = corrected;
    }
  }

  const terms = parseSearch(search);
  const best = liveShops.map((shop) => {
    const found = hits.filter((hit) => hit.branchId === shop.branchId);
    return {
      shop,
      totalItems: found[0]?.totalItems ?? 0,
      hits: found
        .map((hit) => ({ id: hit.id, relevance: searchRelevance({ name: hit.name, category: hit.categoryName }, terms) }))
        .sort((a, b) => b.relevance - a.relevance)
        .slice(0, input.limitPerShop),
    };
  });

  // Normally one group. Two branches of one organization go in different groups, because the same
  // product has its own stock in each.
  const groups: Array<typeof best> = [];
  for (const entry of best) {
    if (entry.hits.length === 0) continue;
    const group = groups.find((others) => others.every((other) => other.shop.organizationId !== entry.shop.organizationId));
    if (group) group.push(entry);
    else groups.push([entry]);
  }
  const productIds = [...new Set(best.flatMap((entry) => entry.hits.map((hit) => hit.id)))];
  const metadata: OrgCatalogMetadataIndex = {
    metadata: { categories: [], brands: [], units: [] },
    categoryById: new Map(),
    brandById: new Map(),
    unitById: new Map(),
  };
  const [productsByGroup] = await Promise.all([
    Promise.all(
      groups.map((group) =>
        hydrateMarketplaceProducts(
          { id: { in: [...new Set(group.flatMap((entry) => entry.hits.map((hit) => hit.id)))] } },
          group.map((entry) => entry.shop.branchId),
        ),
      ),
    ),
    loadMetadataOfProducts(metadata, productIds),
  ]);
  const productsByBranch = new Map(
    groups.flatMap((group, index) => {
      const byId = new Map(productsByGroup[index]!.map((product) => [product.id, product]));
      return group.map((entry) => [entry.shop.branchId, byId] as const);
    }),
  );

  return {
    correctedSearch,
    shops: best.map(({ shop, totalItems, hits: shopHits }) => {
      const localeContext = createLocaleContext({
        requestedLanguage: options.requestedLanguage ?? null,
        orgDefaultLanguage: shop.defaultLanguage,
      });
      return {
        organizationId: shop.organizationId,
        branchId: shop.branchId,
        totalItems,
        items: shopHits.flatMap(({ id, relevance }) => {
          const product = productsByBranch.get(shop.branchId)?.get(id);
          const item = product && serializeMarketplaceProduct(product, localeContext, metadata);
          return item ? [{ ...item, relevance }] : [];
        }),
      };
    }),
  };
}

export async function getMarketplaceCatalogProduct(
  organizationId: string,
  branchId: string,
  productId: string,
  options: RequestedLocaleOptions = {},
) {
  const { organization, localeContext } = await getMarketplaceOrganization(organizationId, options);
  const [branch, product] = await Promise.all([
    getMarketplaceBranch(organizationId, branchId, localeContext),
    getMarketplaceProductRecord(organizationId, branchId, productId),
  ]);
  const metadata = await resolveMetadataFor(organizationId, [product]);
  const serializedProduct = serializeMarketplaceProduct(product, localeContext, metadata);

  if (!serializedProduct) {
    throw ApiError.notFound("Active product not found");
  }

  return {
    item: serializedProduct,
    shopInventory: {
      organization: {
        id: organization.id,
        name: organization.name,
        slug: organization.slug,
        currencyCode: organization.currencyCode,
      },
      branch,
    },
  };
}

export async function checkMarketplaceAvailability(
  organizationId: string,
  input: {
    branchId: string;
    items: Array<{
      productId: string;
      variantId?: string | null;
      quantity: number;
    }>;
  },
  options: RequestedLocaleOptions = {},
) {
  const { organization, localeContext } = await getMarketplaceOrganization(organizationId, options);
  const productIds = Array.from(new Set(input.items.map((item) => item.productId)));

  const [branch, products, preloadedMetadata] = await Promise.all([
    getMarketplaceBranch(organizationId, input.branchId, localeContext),
    hydrateMarketplaceProducts(
      {
        organizationId,
        id: {
          in: productIds,
        },
        deletedAt: null,
        status: ProductStatus.ACTIVE,
      },
      input.branchId,
    ),
    getOrgCatalogMetadata(organizationId),
  ]);

  const metadata = await resolveMetadataFor(organizationId, products, preloadedMetadata);
  const productMap = new Map(products.map((product) => [product.id, product]));
  // A cart can list the same product twice (two variants of it); serializing the product once per
  // distinct id keeps that from redoing the same localization work per line.
  const serializedProductCache = new Map<string, ReturnType<typeof serializeMarketplaceProduct>>();

  // Loose goods: two lines (1 kg and 500 g) come from one heap, so the second gets what the first left.
  const heapLeft = new Map<string, number>();
  /** The same size can come in more than one line: together they must fit the stock and the limit. */
  const takenAbove = new Map<string, number>();

  const items = input.items.map((item) => {
    const product = productMap.get(item.productId);

    if (!product) {
      return {
        productId: item.productId,
        variantId: item.variantId ?? null,
        requestedQuantity: item.quantity,
        quantityAccepted: 0,
        availableQuantity: 0,
        price: null,
        mrp: null,
        stockStatus: "OUT_OF_STOCK",
        status: "NOT_FOUND",
        reason: "Product no longer exists in the mapped catalog",
      };
    }

    // A cart line that names a variant must get THAT variant or be reported as unavailable. This
    // used to fall back to the default variant when the id was stale (the shop deleted/deactivated
    // that size or pack), so NearCart validated — and charged — a different product option than
    // the customer picked, at a different price, without telling anyone (audit 2026-12-09). Only
    // a line with no variantId at all means "whatever the default is".
    if (item.variantId && !product.variants.some((variant) => variant.id === item.variantId)) {
      let staleLineProduct = serializedProductCache.get(product.id);

      if (staleLineProduct === undefined) {
        staleLineProduct = serializeMarketplaceProduct(product, localeContext, metadata);
        serializedProductCache.set(product.id, staleLineProduct);
      }

      return {
        productId: item.productId,
        variantId: item.variantId,
        requestedQuantity: item.quantity,
        quantityAccepted: 0,
        availableQuantity: 0,
        price: null,
        mrp: null,
        stockStatus: "OUT_OF_STOCK",
        status: "NOT_FOUND",
        code: "VARIANT_UNAVAILABLE",
        reason: "The option you picked for this item is no longer available. Please remove it and add it again.",
        // The product itself still exists — sent so NearCart can name the line it is dropping.
        product: staleLineProduct,
      };
    }

    const resolvedVariant =
      (item.variantId
        ? product.variants.find((variant) => variant.id === item.variantId)
        : null) ?? getDefaultVariant(product);

    if (!resolvedVariant) {
      return {
        productId: item.productId,
        variantId: item.variantId ?? null,
        requestedQuantity: item.quantity,
        quantityAccepted: 0,
        availableQuantity: 0,
        price: null,
        mrp: null,
        stockStatus: "OUT_OF_STOCK",
        status: "NOT_FOUND",
        reason: "Product is missing an active sellable variant",
      };
    }

    let serializedProduct = serializedProductCache.get(product.id);

    if (serializedProduct === undefined) {
      serializedProduct = serializeMarketplaceProduct(product, localeContext, metadata);
      serializedProductCache.set(product.id, serializedProduct);
    }

    const serializedVariant = serializeMarketplaceVariant(resolvedVariant, product.maxPerOrder, localeContext, metadata);
    const takenBefore = takenAbove.get(resolvedVariant.id) ?? 0;
    let availableQuantity = Math.max(0, serializedVariant.stock.availableQty - takenBefore);
    const heapId = resolvedVariant.stockVariantId ?? resolvedVariant.id;
    const heap = resolvedVariant.trackInventory && product.variants.some((variant) => variant.stockVariantId === heapId)
      ? product.variants.find((variant) => variant.id === heapId)?.balances[0]
      : undefined;
    const share = toNumber(resolvedVariant.stockFactor ?? 1);
    const left = heap ? heapLeft.get(heapId) ?? toNumber(getAvailableStock(heap.onHand, heap.reserved)) : 0;
    // The small extra: 0.3 / 0.1 is 2.9999999999999996.
    if (heap) availableQuantity = Math.max(0, Math.min(availableQuantity, Math.floor(left / share + 1e-6)));
    const quantityAccepted = Math.min(item.quantity, availableQuantity);
    if (heap) heapLeft.set(heapId, left - quantityAccepted * share);
    takenAbove.set(resolvedVariant.id, takenBefore + quantityAccepted);
    const status =
      availableQuantity <= 0
        ? "OUT_OF_STOCK"
        : quantityAccepted < item.quantity
          ? "INSUFFICIENT_STOCK"
          : "VALID";

    return {
      productId: product.id,
      variantId: resolvedVariant.id,
      requestedQuantity: item.quantity,
      quantityAccepted,
      availableQuantity,
      price: serializedVariant.price,
      mrp: serializedVariant.mrp,
      stockStatus: serializedVariant.stock.stockStatus,
      status,
      reason:
        status === "OUT_OF_STOCK"
          ? "Item is currently out of stock"
          : status === "INSUFFICIENT_STOCK"
            ? availableQuantity + takenBefore === product.maxPerOrder ? `At most ${product.maxPerOrder} per order` : "Requested quantity exceeds current stock"
            : null,
      product: serializedProduct,
    };
  });

  return {
    items,
    summary: {
      validCount: items.filter((item) => item.status === "VALID").length,
      invalidCount: items.filter((item) => item.status !== "VALID").length,
    },
    shopInventory: {
      organization: {
        id: organization.id,
        name: organization.name,
        slug: organization.slug,
        currencyCode: organization.currencyCode,
      },
      branch,
    },
  };
}

/**
 * The customer-visible category filter list, derived from the cached snapshot. The snapshot holds
 * every category (a product may reference a deactivated one — see the cache module), so the
 * active/not-deleted filter and the sortOrder-then-name ordering that the database used to apply
 * are reproduced here instead.
 */
function serializeCatalogCategories(metadata: OrgCatalogMetadataIndex, localeContext: LocaleContext) {
  return metadata.metadata.categories
    .filter((category) => category.isActive && !category.isDeleted)
    .map((category) => {
      const localizedCategory = serializeLocalizedEntity(category, localeContext);

      return {
        id: category.id,
        slug: category.slug,
        name: localizedCategory.displayName ?? category.name,
        translations: buildTranslationMap(category.translations),
      };
    });
}

function serializeCatalogBrands(metadata: OrgCatalogMetadataIndex, localeContext: LocaleContext) {
  return metadata.metadata.brands
    .filter((brand) => brand.isActive && !brand.isDeleted)
    .map((brand) => {
      const localizedBrand = serializeLocalizedEntity(brand, localeContext);

      return {
        id: brand.id,
        slug: brand.slug,
        name: localizedBrand.displayName ?? brand.name,
        translations: buildTranslationMap(brand.translations),
      };
    });
}

export async function listMarketplaceCategories(
  organizationId: string,
  options: RequestedLocaleOptions = {},
) {
  const [{ localeContext }, metadata] = await Promise.all([
    getMarketplaceOrganization(organizationId, options),
    getOrgCatalogMetadata(organizationId),
  ]);

  return serializeCatalogCategories(metadata, localeContext);
}

export async function listMarketplaceBrands(
  organizationId: string,
  options: RequestedLocaleOptions = {},
) {
  const [{ localeContext }, metadata] = await Promise.all([
    getMarketplaceOrganization(organizationId, options),
    getOrgCatalogMetadata(organizationId),
  ]);

  return serializeCatalogBrands(metadata, localeContext);
}

// ---------------------------------------------------------------------------------------------
// Bridge write-back: NearCart pushes a customer order in as a SalesOrder (source=APP) here, and
// reads its status back. This is the only part of the marketplace bridge that writes — everything
// above this point is read-only. See marketplace.route.ts header comment for contract notes.
// ---------------------------------------------------------------------------------------------

interface CreateBridgedSalesOrderInput {
  branchId: string;
  externalOrderId: string;
  externalOrderNumber?: string;
  handoffExpiresAt?: string;
  photoItems?: Array<{ lineId: string; note?: string | null; quantity: number; photos: string[] }>;
  customer: {
    name: string;
    phone: string;
    addressLine?: string;
    latitude?: number | null;
    longitude?: number | null;
    key?: string;
  };
  wishes?: Partial<OrderWishes> | null;
  items: Array<{
    inventoryProductId: string;
    inventoryVariantId: string | null;
    quantity: string | number;
    unitPrice: string | number;
  }>;
  notes?: string | null;
  // Optional: absent on pushes from a NearCart deployment that predates it. See
  // utils/orderPayment.ts.
  payment?: BridgedOrderPaymentInput | null;
  delivery?: {
    checkoutGroupId?: string | null;
    dispatchRecipientKey?: string;
    combinedDelivery?: boolean;
    deliverySpeed?: "STANDARD" | "SAVER";
    deliverFrom?: string;
    deliverUntil?: string;
    shopAnswersAt?: string;
  } | null;
}

function summarizeSalesOrder(order: {
  id: string;
  orderNumber: string;
  status: SalesOrderStatus;
  rejectionReason: string | null;
  confirmedAt: Date | null;
  deliveredAt: Date | null;
  // Delivery-proof photo captured by the driver app (see driver-orders.service.ts's
  // deliverDriverOrder) — added 2026-08-07 so the poll path (GET
  // /sales-orders/by-external/:externalOrderId, read by NearCart's
  // refreshOrderStatusFromInventory) carries the same field the DELIVERED push webhook now does
  // (see order-event-webhook.service.ts's NotifyOrderEventInput), matching the existing pattern
  // of surfacing synced fields like driver name/phone on this bridge. Optional on the input type
  // since not every caller of this function selects it (kept optional rather than widening every
  // call site's Prisma `select`).
  deliveryProofPhotoUrl?: string | null;
  deliveryProofPhotoUrls?: unknown;
  // Assigned-driver identity/contact, mirroring what the DRIVER_ASSIGNED/DRIVER_UNASSIGNED push
  // webhook already carries (order-event-webhook.service.ts's NotifyOrderEventInput) — added so
  // the poll path has a real fallback for driver info instead of relying entirely on that
  // fire-and-forget webhook landing. Optional on the input type for the same reason as
  // deliveryProofPhotoUrl above (not every call site includes the relation); when a caller DOES
  // include it, `null` is a meaningful "no driver currently assigned" (as opposed to `undefined`,
  // which means "this caller didn't select the relation, no signal either way" and is dropped
  // from the JSON response entirely so older readers don't mistake it for an explicit unassign).
  assignedDriver?: { fullName: string; phone: string; vehicleType: string } | null;
  assignedAt?: Date | null;
  // Raw `SalesOrder.deliveryAddress` Json column. Only ever read here to surface the parsed
  // `partialFulfilment` proposal (see utils/partialFulfilment.ts) — NearCart polls this endpoint
  // for order status, and this is how the customer's "the shop can only supply 3 of your 5
  // items — approve?" screen gets its data without a second endpoint. Optional on the input type
  // for the same reason as deliveryProofPhotoUrl above.
  deliveryAddress?: unknown;
  pickedUpAt?: Date | null;
  photoItems?: unknown;
  addItems?: unknown;
}) {
  return {
    // Null = never used; the key itself tells NearCart this side supports adding items.
    addItems: parseAddItems(order.addItems),
    photoItems: parsePhotoItems(order.photoItems) ?? undefined,
    salesOrderId: order.id,
    orderNumber: order.orderNumber,
    status: order.status,
    rejectionReason: order.rejectionReason ?? undefined,
    confirmedAt: order.confirmedAt?.toISOString(),
    deliveredAt: order.deliveredAt?.toISOString(),
    deliveryProofPhotoUrl: order.deliveryProofPhotoUrl ?? undefined,
    deliveryProofPhotoUrls: order.deliveryProofPhotoUrls ?? undefined,
    assignedDriver:
      order.assignedDriver === undefined
        ? undefined
        : order.assignedDriver
          ? {
              fullName: order.assignedDriver.fullName,
              phone: order.assignedDriver.phone,
              vehicleType: order.assignedDriver.vehicleType,
            }
          : null,
    driverAssignedAt: order.assignedAt?.toISOString(),
    // `null` (not `undefined`) when there is no proposal: NearCart treats a missing key as "this
    // bridge deployment is too old to know about partial fulfilment" and an explicit null as
    // "there is genuinely nothing to review", which are meaningfully different on its side.
    partialFulfilment: visiblePartialFulfilment(order.status, order.deliveryAddress),
    takenOff: takenOffView(order),
  };
}

const PROPOSAL_ANSWERABLE_STATUSES: SalesOrderStatus[] = [SalesOrderStatus.DRAFT, SalesOrderStatus.PENDING];

/**
 * The proposal as NearCart should see it. An OPEN proposal on an order that is no longer pending
 * (rejected/cancelled before the customer answered — rows from before reject/cancel cleared it)
 * is reported as `null`: there is nothing left for the customer to answer, and showing it kept
 * the order on "waiting for your approval" forever (audit 2026-12-09).
 */
function visiblePartialFulfilment(status: SalesOrderStatus, deliveryAddress: unknown) {
  const proposal = parsePartialFulfilment(deliveryAddress);

  if (proposal && isOpenPartialFulfilmentState(proposal.state) && !PROPOSAL_ANSWERABLE_STATUSES.includes(status)) {
    return null;
  }

  return proposal;
}

export async function findOrCreateBridgeCustomer(
  organizationId: string,
  customerInput: Omit<CreateBridgedSalesOrderInput["customer"], "key">,
) {
  // Phone AND name: with the phone alone, everyone sharing a number got the first name ever used
  // on it, and the driver asked for the wrong person at the door.
  const wanted = customerInput.name.trim().toLowerCase();
  const samePhone = await prisma.customer.findMany({
    where: {
      organizationId,
      phone: customerInput.phone,
      deletedAt: null,
    },
    orderBy: { createdAt: "asc" },
  });
  const existing = samePhone.find((customer) => customer.name.trim().toLowerCase() === wanted);

  if (existing) {
    return existing;
  }

  return prisma.customer.create({
    data: {
      organizationId,
      name: customerInput.name,
      phone: customerInput.phone,
      address:
        customerInput.addressLine || customerInput.latitude || customerInput.longitude
          ? {
              addressLine: customerInput.addressLine ?? null,
              latitude: customerInput.latitude ?? null,
              longitude: customerInput.longitude ?? null,
            }
          : undefined,
    },
  });
}

/**
 * Creates a SalesOrder (source=APP) from a NearCart customer order, or — if externalOrderId has
 * already been bridged before — returns the existing SalesOrder untouched. Callers should return
 * HTTP 201 on `created: true` and 200 otherwise, per the documented bridge contract.
 */
/** How long a shop has after opening to answer what came in overnight. */
const OPENING_ANSWER_MINUTES = 30;

export async function createBridgedSalesOrder(
  organizationId: string,
  input: CreateBridgedSalesOrderInput,
) {
  const existing = await prisma.salesOrder.findUnique({
    where: { externalOrderId: input.externalOrderId },
    include: { assignedDriver: { select: { fullName: true, phone: true, vehicleType: true } } },
  });

  if (existing) {
    if (existing.organizationId !== organizationId) {
      throw ApiError.conflict("This externalOrderId has already been bridged to a different organization");
    }

    return { ...summarizeSalesOrder(existing), created: false as const };
  }

  await assertOrganizationExists(prisma, organizationId);
  const branch = await assertBranchInOrg(prisma, organizationId, input.branchId);

  // assertBranchInOrg only checks org membership + not-deleted (it's shared with
  // purchases/stock-transfers/sales-orders, where staff may deliberately write against a
  // temporarily-inactive branch). Every *read* endpoint in this file requires isActive, so the
  // write path should too — otherwise a deactivated branch could still receive bridged orders.
  if (!branch.isActive) {
    throw ApiError.badRequest("This branch is not currently accepting orders");
  }

  if (await isCustomerBlocked(organizationId, input.customer)) {
    throw ApiError.conflict("This shop doesn't take orders from this customer", { code: "CUSTOMER_BLOCKED" });
  }

  const customer = await findOrCreateBridgeCustomer(organizationId, input.customer);

  let subtotal = toDecimal(0);
  const preparedItems: Array<{
    productId: string;
    variantId: string;
    productNameSnapshot: string;
    variantNameSnapshot: string;
    skuSnapshot: string;
    quantity: Prisma.Decimal;
    unitPrice: Prisma.Decimal;
    taxRate: Prisma.Decimal;
    taxAmount: Prisma.Decimal;
    discountAmount: Prisma.Decimal;
    lineTotal: Prisma.Decimal;
  }> = [];

  // Every variant this order needs, in ONE query. This used to be a `findFirst` per line item
  // inside the loop below — a textbook N+1, and an expensive one here because each of those is a
  // separate round trip to a remote database: a 20-line order paid 20 sequential round trips
  // before it could even open its write transaction. Ordered so the first row for a product is
  // the one the old per-item default lookup would have picked.
  const orderProductIds = Array.from(new Set(input.items.map((item) => item.inventoryProductId)));
  const orderVariants = await prisma.productVariant.findMany({
    where: {
      productId: { in: orderProductIds },
      organizationId,
      deletedAt: null,
      product: { deletedAt: null },
    },
    select: {
      id: true,
      productId: true,
      name: true,
      sku: true,
      sellingPrice: true,
      product: { select: { name: true } },
    },
    orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
  });

  const orderVariantById = new Map(orderVariants.map((variant) => [variant.id, variant]));
  const defaultVariantByProductId = new Map<string, (typeof orderVariants)[number]>();

  for (const variant of orderVariants) {
    if (!defaultVariantByProductId.has(variant.productId)) {
      defaultVariantByProductId.set(variant.productId, variant);
    }
  }

  for (const item of input.items) {
    // `inventoryVariantId` is nullable: NearCart sends null for cart items that were validated
    // without pinning a specific variant. Fall back to the product's default (or first active)
    // variant rather than requiring an exact id match in that case.
    const variant = item.inventoryVariantId
      ? orderVariantById.get(item.inventoryVariantId) ?? null
      : defaultVariantByProductId.get(item.inventoryProductId) ?? null;

    if (
      !variant ||
      variant.productId !== item.inventoryProductId ||
      (item.inventoryVariantId && variant.id !== item.inventoryVariantId)
    ) {
      throw ApiError.badRequest(
        `Product/variant ${item.inventoryProductId}/${item.inventoryVariantId ?? "(default)"} was not found in this organization's catalog`,
      );
    }

    const quantity = toDecimal(item.quantity);

    // Repriced server-side from this organization's own catalog rather than trusting
    // `item.unitPrice` as sent over the bridge. This is a service-to-service call authenticated
    // only by a shared secret, not a per-request signature — the price on it ultimately traces
    // back to whatever NearCart's cart/checkout had cached for this item, which is exactly the
    // kind of stale/manipulable value the sibling apps' own "price-drift" bug class has already
    // shown can go wrong on the NearCart side. Inventory owns the catalog, so it — not the
    // caller — must be the source of truth for what an item actually costs; accepting a
    // caller-supplied price here would let a stale or tampered cart under- (or over-) charge a
    // customer relative to the shop's real, current selling price. `item.unitPrice` is still
    // accepted on the request shape for backward compatibility and logged below when it disagrees
    // meaningfully with the real price, purely as a signal that NearCart's own cart snapshot may
    // be out of sync — it is never used to compute totals.
    //
    // Rounded to whole rupees exactly like every customer-facing price this bridge serves
    // (toRoundedPrice — catalog, product detail and availability-check all go through it). The
    // customer is charged that rounded figure, so storing the raw decimal here made the shop's
    // goods total differ from the customer's by paise on any 12.50-style price (audit 2026-12-09).
    const unitPrice = toDecimal(toRoundedPrice(variant.sellingPrice));

    if (quantity.lessThanOrEqualTo(0)) {
      throw ApiError.badRequest("Sales quantities must be positive");
    }

    if (unitPrice.lessThanOrEqualTo(0)) {
      throw ApiError.badRequest(`${variant.product.name} has no price yet`);
    }

    const suppliedUnitPrice = toDecimal(item.unitPrice);

    if (!suppliedUnitPrice.equals(unitPrice)) {
      console.warn(
        `[marketplace] Bridged order item for variant ${variant.id} arrived with unitPrice ${suppliedUnitPrice.toString()} but the organization's current sellingPrice is ${unitPrice.toString()} — repricing server-side and ignoring the supplied value.`,
      );
    }

    const lineTotal = quantity.mul(unitPrice);
    subtotal = subtotal.plus(lineTotal);

    preparedItems.push({
      productId: variant.productId,
      variantId: variant.id,
      productNameSnapshot: variant.product.name,
      variantNameSnapshot: variant.name,
      skuSnapshot: variant.sku,
      quantity,
      unitPrice,
      taxRate: toDecimal(0),
      taxAmount: toDecimal(0),
      discountAmount: toDecimal(0),
      lineTotal,
    });
  }

  // Structured per-order delivery address (SalesOrder.deliveryAddress, Json?) — kept separate
  // from Customer.address since a returning customer may order to a different address each
  // time. Previously this was appended as free text onto `notes` (see git history); notes is now
  // reserved for actual free-text notes only, populated straight from input.notes.
  //
  // Also carries the optional `payment` block (delivery fee, discount, payment method/status,
  // amount the customer actually owes) — `subtotal/total` below stay "goods value" only (stock/
  // sales analytics read them), so without this the driver app asked for the goods total instead
  // of what the customer owes. See utils/orderPayment.ts.
  const deliveryAddress = buildBridgedDeliveryAddress(input.customer, input.payment, input.wishes);
  // PAID only when NearCart says an ONLINE payment has actually been received; COD, pay-at-shop
  // and unconfirmed online payments all start UNPAID exactly as before.
  const paymentStatus = isPrepaidOnline(input.payment) ? PaymentStatus.PAID : PaymentStatus.UNPAID;
  const notes = input.notes ?? null;
  const photoItems: PhotoItems | null = input.photoItems?.length
    ? {
        state: "AWAITING_SHOP",
        lines: input.photoItems.map((line) => ({
          lineId: line.lineId,
          note: line.note || null,
          quantity: line.quantity,
          photos: line.photos,
          unitPrice: null,
          status: "WAITING",
        })),
      }
    : null;

  const { deliverFrom, deliverUntil, shopAnswersAt } = input.delivery ?? {};
  const slot = deliverFrom && deliverUntil
    ? { deliverFrom: new Date(deliverFrom), deliverUntil: new Date(deliverUntil) }
    : { deliverFrom: null, deliverUntil: null };
  // Ordered for later while the shop is closed: nobody is woken up. The shop hears about it when it
  // opens, and its time to answer starts there.
  const opensAt = slot.deliverFrom && shopAnswersAt && Date.parse(shopAnswersAt) > Date.now() + 60_000 ? new Date(shopAnswersAt) : null;
  const answerMinutes = photoItems ? env.PHOTO_PRICING_TIMEOUT_MINUTES : env.ORDER_CONFIRMATION_TIMEOUT_MINUTES;

  try {
    const { order: created, wasCreated } = await prisma.$transaction(async (tx) => {
      const replay = await tx.salesOrder.findUnique({
        where: { externalOrderId: input.externalOrderId },
        include: { assignedDriver: { select: { fullName: true, phone: true, vehicleType: true } } },
      });
      if (replay) {
        if (replay.organizationId !== organizationId) {
          throw ApiError.conflict("This externalOrderId has already been bridged to a different organization");
        }
        return { order: replay, wasCreated: false };
      }

      const cancellation = await tx.marketplaceOrderCancellation.findUnique({
        where: { externalOrderId: input.externalOrderId },
      });
      if (cancellation) {
        throw ApiError.conflict("This order was cancelled before it reached the shop");
      }
      if (input.handoffExpiresAt && Date.parse(input.handoffExpiresAt) <= Date.now()) {
        throw new ApiError(422, "The checkout handoff has expired");
      }

      // Same number as the customer sees, so "my order NC-…" on the phone can be found by the shop
      // and the driver. Own number only if a counter sale was already given that one by hand.
      const customerNumber = input.externalOrderNumber;
      const numberTaken =
        !customerNumber ||
        (await tx.salesOrder.count({ where: { organizationId, orderNumber: customerNumber } })) > 0;

      const order = await tx.salesOrder.create({
        data: {
          organizationId,
          branchId: input.branchId,
          customerId: customer.id,
          customerKey: input.customer.key ?? null,
          declinedByDriverIds: await avoidedDriversOf(tx, input.customer.key),
          orderNumber: numberTaken ? generateDocumentNumber("SO") : customerNumber,
          source: OrderSource.APP,
          status: SalesOrderStatus.PENDING,
          externalOrderId: input.externalOrderId,
          externalOrderNumber: input.externalOrderNumber ?? null,
          notes,
          // Bridged orders are the real-world path a customer order actually takes, so this is
          // the deadline that matters for the order-confirmation-sweep cron in practice — the
          // staff-facing createSalesOrder path sets the same field for consistency, but the
          // sweep's WHERE clause only ever matches PENDING rows, which is what this always starts
          // as (see status above).
          confirmationDeadlineAt: opensAt
            ? new Date(opensAt.getTime() + Math.max(answerMinutes, OPENING_ANSWER_MINUTES) * 60_000)
            : new Date(Date.now() + answerMinutes * 60_000),
          ...slot,
          shopCallAt: opensAt ?? (slot.deliverFrom && nextPackCall(slot.deliverFrom)),
          deliveryAddress: toNullableJsonValue(deliveryAddress),
          photoItems: photoItems ? toNullableJsonValue(photoItems) : undefined,
          checkoutGroupId: input.delivery?.checkoutGroupId ?? null,
          ...(input.delivery?.dispatchRecipientKey && {
            dispatchRecipient: { create: { recipientKey: input.delivery.dispatchRecipientKey } },
          }),
          combinedDelivery: Boolean(input.delivery?.combinedDelivery && input.delivery?.checkoutGroupId),
          deliverySpeed: input.delivery?.deliverySpeed === "SAVER" ? DeliverySpeed.SAVER : DeliverySpeed.STANDARD,
          paymentStatus,
          subtotal,
          taxTotal: toDecimal(0),
          discountTotal: toDecimal(0),
          total: subtotal,
          items: {
            createMany: {
              data: preparedItems,
            },
          },
        },
      });

      await createAuditLog(tx, {
        organizationId,
        action: AuditAction.CREATE,
        entityType: "SalesOrder",
        entityId: order.id,
        after: order,
        meta: { source: "marketplace-bridge", externalOrderId: input.externalOrderId },
      });

      return { order, wasCreated: true };
    });
    if (!wasCreated) return { ...summarizeSalesOrder(created), created: false as const };

    // New order placed -> notify every device belonging to a staff User with an active
    // membership on this org (fire-and-forget: a push failure must never fail order creation,
    // same resilience posture as notifyOrderEvent). Only on an actual new row — not on the
    // idempotent-replay paths above/below, which didn't create anything new to be notified about.
    // `sendPushToOrgStaff` only wraps the actual Expo API call in a try/catch internally — its
    // leading `organizationMembership`/`deviceToken` lookups are not guarded, so a transient DB
    // error there would otherwise become an unhandled promise rejection on this fire-and-forget
    // call and crash the process (same bug class documented elsewhere this session).
    const when = windowText(slot);
    const pushTitle = when
      ? `New order for ${when}`
      : photoItems ? "New order — photo items to price" : "New order received";
    // When NearCart sent the customer's bill, quote what the customer actually pays + how (the
    // goods-only `total` next to nothing else is what made a 434 COD order read as "360").
    const paymentMethodLabel = { COD: "cash on delivery", ONLINE: "online payment", PAY_ON_PICKUP: "pay at shop" } as const;
    const pushBody = photoItems
      ? `Order #${created.orderNumber} — ${photoItems.lines.length} photo item(s) need your price${preparedItems.length > 0 ? `, plus ${preparedItems.length} other item(s)` : ""}.`
      : input.payment?.amountPayable != null && input.payment.method
        ? `Order #${created.orderNumber} — ${preparedItems.length} item(s), customer pays ${input.payment.amountPayable} (${paymentMethodLabel[input.payment.method]}).`
        : `Order #${created.orderNumber} — ${preparedItems.length} item(s), ${created.total.toString()} total.`;
    const pushData = { salesOrderId: created.id };

    if (!opensAt) {
      void sendPushToOrgStaff(
        organizationId,
        { title: pushTitle, body: pushBody, data: pushData, channelId: "order_alert" },
        { branchId: input.branchId },
      ).catch((error) => {
        console.warn(`[marketplace] Failed to notify org staff of new order ${created.id}`, error);
      });
    }

    // Persisted alongside the push above so the mobile app's alerts-history screen has something
    // to show beyond a transient OS notification — see notifications.service.ts. Runs after the
    // creating transaction has already committed (this whole block is outside the
    // prisma.$transaction above), so this uses the plain `prisma` client, not a tx — and is
    // fire-and-forget for the same reason as the push it accompanies: a failure here must never
    // fail order creation, which has already succeeded by this point regardless.
    void recordNotificationLog(prisma, {
      organizationId,
      type: NotificationLogType.NEW_ORDER,
      title: pushTitle,
      body: pushBody,
      data: pushData,
    }).catch((error) => {
      console.warn(`[marketplace] Failed to record new-order notification log for order ${created.id}`, error);
    });

    return { ...summarizeSalesOrder(created), created: true as const };
  } catch (error) {
    // Idempotency race: two concurrent replays of the same externalOrderId. The unique
    // constraint on externalOrderId is the source of truth — re-fetch and return it instead of
    // surfacing a 500/409 for what is, from NearCart's point of view, a successful retry. See
    // utils/prismaErrors.ts — can't compare `error.code === "P2002"` directly under this adapter
    // (it silently stopped matching after the Postgres -> Turso migration, which would have
    // turned every idempotent-retry push from NearCart into a hard failure instead of a replay).
    if (isUniqueConstraintError(error)) {
      const raceWinner = await prisma.salesOrder.findUnique({
        where: { externalOrderId: input.externalOrderId },
        include: { assignedDriver: { select: { fullName: true, phone: true, vehicleType: true } } },
      });

      if (raceWinner) {
        return { ...summarizeSalesOrder(raceWinner), created: false as const };
      }
    }

    throw error;
  }
}

export async function getSalesOrderByExternalId(externalOrderId: string) {
  const order = await prisma.salesOrder.findUnique({
    where: { externalOrderId },
    include: {
      assignedDriver: {
        select: { fullName: true, phone: true, vehicleType: true, upiId: true, lastKnownLatitude: true, lastKnownLongitude: true, lastLocationAt: true },
      },
      branch: { select: { latitude: true, longitude: true } },
      deliveryTrip: {
        select: {
          status: true, driverId: true, stops: true,
          orders: {
            where: { status: { in: [SalesOrderStatus.READY, SalesOrderStatus.OUT_FOR_DELIVERY] } },
            select: { id: true, status: true, assignedDriverId: true },
          },
        },
      },
    },
  });

  if (!order) {
    throw ApiError.notFound("No sales order found for this externalOrderId");
  }

  // Whether the assigned driver has said yes yet — NearCart's fallback for a lost DRIVER_ACCEPTED
  // webhook. Null with a driver = the offer is still waiting for an answer.
  const acceptance = await resolveDriverAcceptance([order]);
  const driverAcceptedAt = acceptance.get(order.id) ?? null;
  const road = roadView(order);
  const delayLeft = road?.delay ? Math.max(0, Math.ceil((road.delay.until.getTime() - Date.now()) / 60_000)) : 0;
  const remainingMinutes = (driverAcceptedAt || order.status === SalesOrderStatus.OUT_FOR_DELIVERY)
    ? estimateRemainingDeliveryMinutes(order) : null;

  return {
    ...summarizeSalesOrder(order),
    driverAcceptedAt: driverAcceptedAt?.toISOString() ?? null,
    deliveryEtaMinutes: remainingMinutes === null ? null : remainingMinutes + delayLeft,
    road,
    noDriverCancelAt: noDriverCancelAt(order)?.toISOString() ?? null,
    notPackedCancelAt: notPackedCancelAt(order)?.toISOString() ?? null,
  };
}

/** What the driver reported, as far as it still matters to the customer. Null = nothing to say. */
function roadView(order: Prisma.SalesOrderGetPayload<{ include: { assignedDriver: { select: { fullName: true; upiId: true } } } }>) {
  const onTheWay = order.status === SalesOrderStatus.OUT_FOR_DELIVERY;
  // Before a driver has it, only the shop can be late (sales-orders/more-time.service.ts).
  const packing = order.status === SalesOrderStatus.CONFIRMED && order.deliveryDelay !== null;
  if (!onTheWay && !packing && order.status !== SalesOrderStatus.READY) return null;
  const atDoorSince = onTheWay ? order.arrivedForDropAt : null;
  const delay = atDoorSince ? null : parseDelay(order.deliveryDelay);
  const amount = computeAmountToCollect(order);
  return {
    atDoorSince,
    // A few minutes past the promised time it says nothing any more.
    delay: (order.assignedDriverId || packing) && delay && delay.until.getTime() > Date.now() - 10 * 60_000 ? delay : null,
    late: onTheWay && !atDoorSince && order.lateAlertLevel > 0,
    shopClosed: !order.assignedDriverId && parsePickupProblem(order.pickupProblem)?.reason === "CLOSED",
    // Only at the door: money sent before the goods are there is hard to get back.
    payByUpi: atDoorSince && amount > 0 && order.assignedDriver?.upiId
      ? { upiId: order.assignedDriver.upiId, payeeName: order.assignedDriver.fullName, amount }
      : null,
  };
}

function estimateRemainingDeliveryMinutes(order: {
  id: string;
  status: SalesOrderStatus;
  assignedDriverId: string | null;
  assignedDriver: { lastKnownLatitude: number | null; lastKnownLongitude: number | null; lastLocationAt: Date | null } | null;
  branch: { latitude: number | null; longitude: number | null };
  deliveryAddress: unknown;
  deliveryTrip: {
    status: string;
    driverId: string;
    stops: unknown;
    orders: Array<{ id: string; status: SalesOrderStatus; assignedDriverId: string | null }>;
  } | null;
}): number | null {
  if (order.status !== SalesOrderStatus.READY && order.status !== SalesOrderStatus.OUT_FOR_DELIVERY) return null;
  const driver = order.assignedDriver;
  if (driver?.lastKnownLatitude == null || driver.lastKnownLongitude == null || !driver.lastLocationAt ||
      Date.now() - driver.lastLocationAt.getTime() > env.DRIVER_LOCATION_STALE_MINUTES * 60_000) return null;

  const stops: PlannerStop[] = [];
  const trip = order.deliveryTrip;
  if (trip) {
    if (trip.status !== "ACTIVE" || trip.driverId !== order.assignedDriverId) return null;
    const activeOrders = trip.orders.filter((item) => item.assignedDriverId === trip.driverId)
      .map((item) => ({ id: item.id, pickedUp: item.status === SalesOrderStatus.OUT_FOR_DELIVERY }));
    const remaining = remainingTripStops(trip.stops, activeOrders);
    if (!remaining) return null;
    stops.push(...remaining);
  } else {
    // Manual and own-driver assignments have no shared trip.
    const drop = parseDeliveryAddressCoords(order.deliveryAddress);
    if (!drop) return null;
    if (order.status === SalesOrderStatus.READY) {
      const { latitude, longitude } = order.branch;
      if (latitude == null || longitude == null) return null;
      stops.push({ kind: "PICKUP", orderIds: [order.id], latitude, longitude });
    }
    stops.push({ kind: "DROP", orderIds: [order.id], ...drop });
  }

  const route = evaluateRoute(
    { latitude: driver.lastKnownLatitude, longitude: driver.lastKnownLongitude },
    stops, {}, plannerConfig(),
  );
  const minutes = route?.dropAtMin[order.id];
  return minutes != null && Number.isFinite(minutes) ? Math.max(1, Math.ceil(minutes)) : null;
}

/**
 * Why NearCart is cancelling. `CUSTOMER` (the default, and what an older NearCart that sends no
 * body gets) is a customer pressing "cancel" — allowed only while the order is still pending.
 * `SYNC_RETRY` is NearCart's retry sweep re-sending a customer cancel that was accepted on its
 * side while the order WAS pending but whose bridge call failed; the customer has already been
 * told the order is cancelled, so it must land even if the shop confirmed in the meantime.
 */
export type BridgedCancelReason = "CUSTOMER" | "SYNC_RETRY";

const CUSTOMER_CANCELLABLE_STATUSES: SalesOrderStatus[] = [SalesOrderStatus.DRAFT, SalesOrderStatus.PENDING];

/** How long a confirmed order may wait to be packed, or a packed one for a driver, before the
 *  customer may cancel it for free. */
const CUSTOMER_WAIT_MS = (Number(process.env.CUSTOMER_NO_DRIVER_CANCEL_MINUTES) || 30) * 60_000;

/**
 * When the customer may cancel this order because no driver has come for it: packed, waiting for a
 * driver, and nobody assigned. Null = not that kind of order (or not right now).
 */
function noDriverCancelAt(order: {
  status: SalesOrderStatus;
  readyAt: Date | null;
  assignedDriverId: string | null;
  deliveryAddress: unknown;
  pickupProblem?: unknown;
}): Date | null {
  if (order.status !== SalesOrderStatus.READY || order.assignedDriverId || !order.readyAt) return null;
  if (parseOrderPayment(order.deliveryAddress)?.method === "PAY_ON_PICKUP") return null;
  // The driver stood in front of a closed shop: no reason to make the customer wait.
  if (parsePickupProblem(order.pickupProblem)?.reason === "CLOSED") return order.readyAt;
  return new Date(order.readyAt.getTime() + CUSTOMER_WAIT_MS);
}

/** When the customer may cancel because the shop said yes and then never packed the order. */
function notPackedCancelAt(order: { status: SalesOrderStatus; confirmedAt: Date | null; deliverFrom: Date | null }): Date | null {
  if (order.status !== SalesOrderStatus.CONFIRMED || !order.confirmedAt) return null;
  return new Date(Math.max(order.confirmedAt.getTime() + CUSTOMER_WAIT_MS, order.deliverFrom?.getTime() ?? 0));
}

function cancelConflict(message: string, order: { id: string; orderNumber: string; status: SalesOrderStatus }) {
  // `errors` carries the real current status so NearCart can show the customer what actually
  // happened ("the shop has already confirmed it") without a second round trip.
  return ApiError.conflict(message, { salesOrderId: order.id, orderNumber: order.orderNumber, status: order.status });
}

/**
 * Cancels a bridged SalesOrder on behalf of NearCart, looked up by externalOrderId (same lookup
 * pattern as getSalesOrderByExternalId above).
 *
 * Customer cancels (audit 2026-12-09): customers may cancel only while the order is pending. This
 * used to route every cancel through the staff cancelSalesOrder, which also cancels
 * CONFIRMED/READY orders and reverses their stock — so a customer cancel racing a shop confirm
 * cancelled an order the shop had just committed to. Now the status is claimed atomically from
 * DRAFT/PENDING only, and anything later is a 409 carrying the current status.
 *
 * `SYNC_RETRY` still goes through cancelSalesOrder (stock reversal, driver notice, audit), see
 * BridgedCancelReason.
 */
/**
 * The customer cancelled a still-pending app order from NearCart. Until 2026-12-10 the shop heard
 * nothing — staff could go on picking and packing an order nobody wanted. Pushes the order's branch
 * (same branch-aware audience as the new-order alert) and records it in the alerts history so the
 * Partner apps can list it and open the order. Fire-and-forget: the cancel has already committed.
 */
function notifyStaffOfCustomerCancel(
  order: { id: string; organizationId: string; branchId: string; orderNumber: string },
  waitedFor?: "DRIVER" | "PACKING" | "MISSING_ITEMS",
) {
  const title = "Order cancelled by customer";
  const body = waitedFor === "PACKING"
    ? `Order #${order.orderNumber} was not packed in time, so the customer cancelled it. Stock is already restored.`
    : waitedFor === "MISSING_ITEMS"
    ? `Order #${order.orderNumber}: the customer didn't want the rest without the missing items. Put it back on the shelf. Stock is already restored.`
    : waitedFor === "DRIVER"
    ? `No driver came for order #${order.orderNumber}, so the customer cancelled it. Put the items back on the shelf — stock is already restored.`
    : `Order #${order.orderNumber} was cancelled by the customer — don't pack it.`;
  const data = { salesOrderId: order.id };

  void sendPushToOrgStaff(
    order.organizationId,
    { title, body, data, channelId: "order_alert" },
    { branchId: order.branchId },
  ).catch((error) => {
    console.warn(`[marketplace] Failed to notify org staff of customer cancel on ${order.id}`, error);
  });

  void recordNotificationLog(prisma, {
    organizationId: order.organizationId,
    type: NotificationLogType.ORDER_CUSTOMER_CANCELLED,
    title,
    body,
    data,
    branchId: order.branchId,
  }).catch((error) => {
    console.warn(`[marketplace] Failed to record customer-cancel alert for ${order.id}`, error);
  });
}

async function cancelBeforePickup(order: SalesOrder) {
  try {
    return await cancelSalesOrder(order.organizationId, order.id, null, { beforePickupOnly: true });
  } catch (error) {
    // cancelSalesOrder throws ApiError.badRequest (400) for its two "already closed" /
    // "delivered or returned" guards — appropriate for a staff UI, but this bridge endpoint's
    // contract is 409 for a blocked cancel (a state conflict, not a malformed request).
    if (error instanceof ApiError && (error.statusCode === 400 || error.statusCode === 409)) {
      const current = await prisma.salesOrder.findUnique({ where: { id: order.id } });
      throw cancelConflict(error.message, current ?? order);
    }

    throw error;
  }
}

export async function cancelBridgedSalesOrder(
  organizationId: string,
  externalOrderId: string,
  options: { reason?: BridgedCancelReason; preventCreation?: boolean; onlyIfMissing?: boolean } = {},
) {
  const where = { externalOrderId };
  let order = await prisma.salesOrder.findUnique({ where });
  if (!order && options.preventCreation) {
    await assertOrganizationExists(prisma, organizationId);
    // Make the first statement a write so a concurrent bridge create and this
    // cancellation are ordered by SQLite before we decide whether an order exists.
    const result = await prisma.$transaction(async (tx) => {
      const cancellation = await tx.marketplaceOrderCancellation.upsert({
        where,
        create: { externalOrderId, organizationId },
        update: { externalOrderId },
      });
      const current = await tx.salesOrder.findUnique({ where });
      if (cancellation.organizationId !== organizationId ||
          (current && current.organizationId !== organizationId)) {
        throw ApiError.notFound("No sales order found for this externalOrderId in this organization");
      }
      return { current, cancellation };
    });

    if (!result.current) {
      return {
        salesOrderId: null,
        orderNumber: null,
        status: SalesOrderStatus.CANCELLED,
        cancelledAt: result.cancellation.createdAt.toISOString(),
      };
    }
    order = result.current;
  }

  if (!order || order.organizationId !== organizationId) {
    throw ApiError.notFound("No sales order found for this externalOrderId in this organization");
  }
  if (options.preventCreation && order.status === SalesOrderStatus.CANCELLED) {
    return {
      salesOrderId: order.id,
      orderNumber: order.orderNumber,
      status: order.status,
      cancelledAt: order.updatedAt.toISOString(),
    };
  }
  if (options.onlyIfMissing) {
    throw cancelConflict("This order has already reached the shop", order);
  }

  const existingOrder = order;
  let cancelled;

  const waitedAt = noDriverCancelAt(existingOrder) ?? notPackedCancelAt(existingOrder);

  if ((options.reason ?? "CUSTOMER") === "CUSTOMER" && waitedAt && waitedAt.getTime() <= Date.now()) {
    try {
      cancelled = await cancelSalesOrder(order.organizationId, order.id, null, {
        waitingSince: new Date(Date.now() - CUSTOMER_WAIT_MS),
      });
    } catch (error) {
      if (error instanceof ApiError && (error.statusCode === 400 || error.statusCode === 409)) {
        const current = await prisma.salesOrder.findUnique({ where: { id: order.id } });
        throw cancelConflict(error.message, current ?? order);
      }

      throw error;
    }

    notifyStaffOfCustomerCancel(cancelled, existingOrder.status === SalesOrderStatus.CONFIRMED ? "PACKING" : "DRIVER");
  } else if ((options.reason ?? "CUSTOMER") === "CUSTOMER" && takenOffView(existingOrder)?.customerMayCancel) {
    cancelled = await cancelBeforePickup(existingOrder);
    notifyStaffOfCustomerCancel(cancelled, "MISSING_ITEMS");
  } else if ((options.reason ?? "CUSTOMER") === "CUSTOMER") {
    if (!CUSTOMER_CANCELLABLE_STATUSES.includes(existingOrder.status)) {
      throw cancelConflict(`Order can no longer be cancelled by the customer — it is ${existingOrder.status}`, existingOrder);
    }

    cancelled = await prisma.$transaction(async (tx) => {
      // Atomic compare-and-swap: a shop confirm landing between the read above and this write
      // makes this match nothing instead of cancelling the confirmed order.
      const claim = await tx.salesOrder.updateMany({
        where: { id: existingOrder.id, organizationId, status: { in: CUSTOMER_CANCELLABLE_STATUSES } },
        data: { status: SalesOrderStatus.CANCELLED },
      });

      if (claim.count === 0) {
        const current = await tx.salesOrder.findUniqueOrThrow({ where: { id: existingOrder.id } });
        throw cancelConflict(`Order can no longer be cancelled by the customer — it is ${current.status}`, current);
      }

      await clearOpenPartialFulfilment(tx, existingOrder.id);
      const updated = await tx.salesOrder.findUniqueOrThrow({ where: { id: existingOrder.id } });

      // Nothing to reverse: stock only moves at confirm. Same audit shape as cancelSalesOrder's
      // bridge branch.
      await createAuditLog(tx, {
        organizationId,
        actorUserId: null,
        action: AuditAction.ORDER_CANCEL_BRIDGE,
        entityType: "SalesOrder",
        entityId: existingOrder.id,
        before: existingOrder,
        after: updated,
        meta: { source: "marketplace_bridge", note: "Cancelled via NearCart customer app" },
      });

      return updated;
    });

    notifyStaffOfCustomerCancel(cancelled);
  } else {
    cancelled = await cancelBeforePickup(order);

    // A customer cancel that only reached us now (NearCart's retry sweep) — the shop may well
    // have confirmed and started packing in the meantime, so it needs telling even more.
    notifyStaffOfCustomerCancel(cancelled);
  }

  return {
    salesOrderId: cancelled.id,
    orderNumber: cancelled.orderNumber,
    status: cancelled.status,
    // SalesOrder has no dedicated cancelledAt column — updatedAt is set by Prisma's @updatedAt
    // on the same update that flips status to CANCELLED, so it's an accurate stand-in here.
    cancelledAt: cancelled.updatedAt.toISOString(),
  };
}

/**
 * Count of "active" (not yet in a terminal state) SalesOrders for a branch — used by the
 * marketplace bridge as a queue-depth signal (e.g. NearCart showing "busy" status for a shop).
 * assertBranchInOrg both confirms the branch exists and belongs to this organization, and is the
 * same helper the rest of this module already uses for that check (404s if either is false).
 */
const INACTIVE_ORDER_STATUSES: SalesOrderStatus[] = [
  SalesOrderStatus.DELIVERED,
  SalesOrderStatus.CANCELLED,
  SalesOrderStatus.REJECTED,
  SalesOrderStatus.RETURNED,
];

export async function getBranchActiveOrderCount(organizationId: string, branchId: string) {
  await assertOrganizationExists(prisma, organizationId);
  await assertBranchInOrg(prisma, organizationId, branchId);

  const activeOrderCount = await prisma.salesOrder.count({
    where: {
      organizationId,
      branchId,
      status: { notIn: INACTIVE_ORDER_STATUSES },
    },
  });

  return { activeOrderCount };
}

/**
 * The customer's answer to a shop's partial-fulfilment proposal, arriving over the bridge from
 * NearCart (which owns the customer relationship — see utils/partialFulfilment.ts for the whole
 * flow). Looked up by externalOrderId, org-scoped in the path like the cancel endpoint so the
 * caller confirms which organization it expects the order to belong to.
 *
 * IDEMPOTENT BY DESIGN: a retried/duplicated call (flaky network, an impatient double-tap) must
 * not confirm an order twice or cancel an already-confirmed one. If the proposal is no longer
 * AWAITING_CUSTOMER this returns the current state with `applied: false` and changes nothing —
 * a second POST is a successful no-op, not a 409, because from NearCart's point of view the
 * answer did land.
 */
export async function respondToPartialFulfilment(
  organizationId: string,
  externalOrderId: string,
  input: { accepted: boolean; agreedInAdvance?: boolean; replacementIds?: string[]; revisedPayment?: RevisedPaymentInput | null },
) {
  const order = await prisma.salesOrder.findUnique({ where: { externalOrderId } });

  if (!order || order.organizationId !== organizationId) {
    throw ApiError.notFound("No sales order found for this externalOrderId in this organization");
  }

  const proposal = parsePartialFulfilment(order.deliveryAddress);

  // The shop rejected/cancelled (or otherwise moved) the order before the customer answered. The
  // answer has nothing left to act on: a quiet no-op that reports the real status, not a 409 that
  // left the customer stuck on "waiting for your approval" (audit 2026-12-09). Also covers rows
  // whose open proposal predates reject/cancel clearing it.
  if (!PROPOSAL_ANSWERABLE_STATUSES.includes(order.status)) {
    return {
      ...summarizeSalesOrder(order),
      applied: false as const,
    };
  }

  if (!proposal) {
    throw ApiError.conflict("This order has no revised order awaiting a response");
  }

  if (proposal.state !== "AWAITING_CUSTOMER") {
    const current = await prisma.salesOrder.findUniqueOrThrow({ where: { id: order.id } });

    return {
      ...summarizeSalesOrder(current),
      applied: false as const,
    };
  }

  let updated;

  try {
    updated = input.accepted
      ? await acceptPartialFulfilment(organizationId, order.id, input.revisedPayment, {
          agreedInAdvance: input.agreedInAdvance,
          replacementIds: input.replacementIds,
        })
      : await declinePartialFulfilment(organizationId, order.id);
  } catch (error) {
    // Lost a race with the shop (reject/cancel/confirm landed between the read above and the
    // write): same quiet no-op as the closed-order branch, with the status as it now stands.
    if (error instanceof ApiError && error.statusCode === 409) {
      const current = await prisma.salesOrder.findUniqueOrThrow({ where: { id: order.id } });

      if (!PROPOSAL_ANSWERABLE_STATUSES.includes(current.status)) {
        return { ...summarizeSalesOrder(current), applied: false as const };
      }
    }

    throw error;
  }

  return {
    ...summarizeSalesOrder(updated),
    applied: true as const,
  };
}


/**
 * Nudges this organization's managers to confirm, in the Partner app, that the shop is open today.
 *
 * NearCart owns the "open today" flag (see modules/shop-status), and until it is confirmed each
 * day the storefront shows "Hours not confirmed yet" and every cart-validate/checkout for that
 * shop is rejected — so a shop owner who simply forgets gets zero orders and no explanation.
 * NearCart runs the daily sweep because it is the side that can find the unconfirmed shops in one
 * indexed query; it calls here because the staff device tokens live in THIS database.
 *
 * Who hears it (audit 2026-12-09): only members who can actually flip the switch (MANAGER_ROLES —
 * plain STAFF see it read-only), and, when NearCart names the unconfirmed branches
 * (`branchIds`), only members with access to at least one of them. Everyone gets ONE push per
 * call naming the branches that concern them: previously a multi-branch org got one identical
 * org-wide push per listed shop, every hour, on every staff phone. No `branchIds` (an older
 * NearCart, or a shop linked to the org as a whole) keeps the org-wide audience.
 *
 * Deliberately takes no message body: the copy is fixed here so this endpoint can never be used
 * to push arbitrary text to a shop's staff. Fire-and-forget, like every other push in this repo —
 * a failed nudge must not fail the caller's sweep.
 */
export async function sendShopOpenReminder(organizationId: string, input: { branchIds?: string[] } = {}) {
  const organization = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { id: true, name: true, status: true },
  });

  if (!organization || organization.status !== "ACTIVE") {
    throw ApiError.notFound("No active organization found for this id");
  }

  const requestedBranchIds = input.branchIds?.length ? [...new Set(input.branchIds)] : null;
  const branches = requestedBranchIds
    ? await prisma.branch.findMany({
        where: { organizationId, id: { in: requestedBranchIds }, deletedAt: null },
        select: { id: true, name: true },
      })
    : [];
  const branchCount = requestedBranchIds ? await prisma.branch.count({ where: { organizationId, deletedAt: null } }) : 0;

  const memberships = await prisma.organizationMembership.findMany({
    where: { organizationId, status: "ACTIVE", role: { in: [...MANAGER_ROLES] } },
    select: { userId: true, branchAccess: true },
  });

  // Group recipients by the exact set of unconfirmed branches they can see, so each person gets
  // one push that names only their own branches.
  const groups = new Map<string, { branchNames: string[]; userIds: string[] }>();
  for (const membership of memberships) {
    const visible = requestedBranchIds ? branches.filter((branch) => hasBranchAccess(membership.branchAccess, branch.id)) : [];
    if (requestedBranchIds && visible.length === 0) continue;
    const key = visible.map((branch) => branch.id).sort().join(",");
    const group = groups.get(key) ?? { branchNames: visible.map((branch) => branch.name), userIds: [] };
    group.userIds.push(membership.userId);
    groups.set(key, group);
  }

  let recipients = 0;
  for (const group of groups.values()) {
    const tokens = await prisma.deviceToken.findMany({
      where: { ownerType: "USER", ownerId: { in: group.userIds } },
      select: { expoPushToken: true },
    });
    if (tokens.length === 0) continue;
    recipients += group.userIds.length;

    // Branch names only help when the org has more than one branch.
    const where = branchCount > 1 && group.branchNames.length > 0 ? ` (${group.branchNames.join(", ")})` : "";
    void sendPushToTokens({
      tokens: tokens.map((row) => row.expoPushToken),
      title: `${organization.name}: confirm you're open today`,
      body: `Customers can't order from you${where} until you confirm today's opening hours in the Partner app.`,
      data: { type: "SHOP_OPEN_REMINDER", organizationId },
      channelId: "order_alert",
    });
  }

  return { organizationId, notified: true as const, recipients };
}

const listingNews = (shopName: string, reason?: string) =>
  ({
    ASK_FIX: ["Fix one thing to get on NearCart", `${reason ?? "Check your shop's details."} Change it in the app and NearCart looks at ${shopName} again.`],
    HIDDEN: ["NearCart has hidden your shop", `Customers can't see ${shopName} for now.${reason ? ` Reason: ${reason}` : ""}`],
    SHOWN: ["Your shop is back on NearCart", `Customers can see ${shopName} again.`],
    CHANGED: ["NearCart changed your shop's details", `${shopName}: ${reason ?? "see them in the app"}.`],
    APPROVED: ["Your shop is on NearCart", `${shopName} is approved. Open it for today in the app so customers near you can order.`],
    REJECTED: ["Your shop wasn't approved for NearCart", reason ? `Customers can't see ${shopName}. Reason: ${reason}` : `Customers can't see ${shopName}. Contact NearCart support to find out why.`],
    DETAILS_APPROVED: ["Your new shop details are live", `Customers now see the new name or address of ${shopName}.`],
    DETAILS_REJECTED: ["Your new shop details weren't approved", `Customers still see the old name and address of ${shopName}. Contact NearCart support to find out why.`],
  }) as const;

/**
 * NearCart's admin approved a shop's listing, or turned it down: tells the people who run the shop,
 * who until now only found out by opening the app. An alert in the Partner app, a push, and an
 * email to the owner.
 */
export async function announceListingDecision(organizationId: string, input: { branchId: string; decision: keyof ReturnType<typeof listingNews>; reason?: string }) {
  const branch = await prisma.branch.findFirst({
    where: { id: input.branchId, organizationId, deletedAt: null, organization: { status: "ACTIVE", deletedAt: null } },
    select: { id: true, name: true, organization: { select: { name: true, _count: { select: { branches: { where: { deletedAt: null } } } } } } },
  });
  if (!branch) {
    throw ApiError.notFound("No active shop found for this branch");
  }

  const shopName = branch.organization._count.branches > 1 ? shopTitle(branch) : branch.organization.name;
  const [title, body] = listingNews(shopName, input.reason)[input.decision];
  const data = { type: "SHOP_LISTING", organizationId };

  const managers = (
    await prisma.organizationMembership.findMany({
      where: { organizationId, status: "ACTIVE", role: { in: [...MANAGER_ROLES] } },
      select: { userId: true, role: true, branchAccess: true, user: { select: { email: true, isActive: true } } },
      orderBy: { createdAt: "asc" },
    })
  ).filter((membership) => membership.user.isActive && hasBranchAccess(membership.branchAccess, branch.id));

  await recordNotificationLog(prisma, { organizationId, type: "SHOP_LISTING", title, body, data, branchId: branch.id });

  const tokens = await prisma.deviceToken.findMany({
    where: { ownerType: "USER", ownerId: { in: managers.map((membership) => membership.userId) } },
    select: { expoPushToken: true },
  });
  if (tokens.length > 0) {
    void sendPushToTokens({ tokens: tokens.map((row) => row.expoPushToken), title, body, data, channelId: "order_alert" });
  }

  const owner = managers.find((membership) => membership.role === "ORG_ADMIN");
  if (owner) {
    void sendMail({ to: owner.user.email, subject: title, ...renderNoticeEmail({ heading: title, lines: [body] }) }).catch((error) =>
      console.warn(`[marketplace] Could not email the listing decision for branch ${branch.id}`, error),
    );
  }

  return { organizationId, branchId: branch.id, decision: input.decision };
}

/** "Add more items" after checkout, relayed by NearCart — see sales-orders/add-items.service.ts. */
export async function changeAddedItems(
  organizationId: string,
  externalOrderId: string,
  input: { action: "start" | "cancel" } | { action: "add"; requestId: string; lines: AddedLine[] },
) {
  if (input.action === "add") await addItemsToOrder(organizationId, externalOrderId, input);
  else if (input.action === "start") await startAddingItems(organizationId, externalOrderId);
  else await cancelAddingItems(organizationId, externalOrderId);

  return getSalesOrderByExternalId(externalOrderId);
}

/** NearCart relaying which priced photo items the customer accepted. Idempotent. */
export async function respondToPhotoItems(
  organizationId: string,
  externalOrderId: string,
  input: { acceptedLineIds: string[] },
) {
  const order = await prisma.salesOrder.findFirst({
    where: { externalOrderId, organizationId },
    select: { id: true },
  });

  if (!order) {
    throw ApiError.notFound("Sales order not found");
  }

  const { applied } = await answerPhotoItems(organizationId, order.id, input.acceptedLineIds);

  return { ...(await getSalesOrderByExternalId(externalOrderId)), applied };
}
