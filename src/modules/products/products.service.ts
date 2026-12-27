import {
  AuditAction,
  LanguageCode,
  Prisma,
  ProductSourceType,
  ProductStatus,
  ProductType,
  TrackMethod,
} from "@prisma/client";

import { prisma } from "../../config/prisma";
import { certainFoodType } from "../../utils/foodType";
import { copyPricesToSizes, SIZE_PRICE_MESSAGE } from "../../utils/looseSizes";
import { notSoldOnline } from "../../utils/notSoldOnline";
import { toDecimal } from "../../utils/decimal";
import { ApiError } from "../../utils/ApiError";
import {
  assertBrandInOrg,
  assertCategoryInOrg,
  assertIndustryExists,
  assertProductInOrg,
  assertTaxRateInOrg,
  assertUnitAvailable,
  assertVariantInOrg,
} from "../../utils/guards";
import type { LocaleContext } from "../../utils/localization";
import { serializeLocalizedEntity } from "../../utils/localization";
import { buildPagination, getPagination } from "../../utils/pagination";
import { freeSlug, slugOwnerSelect, slugOwnersWhere } from "../../utils/freeSlug";
import { slugify } from "../../utils/slug";
import { mergeTranslationsForUpdate, translationsAfterEdit, upsertTranslations } from "../../utils/translations";
import { toNullableJsonValue } from "../../utils/json";
import type { DbClient } from "../../types/prisma";
import { enrichWithAutoTranslations } from "../../utils/autoTranslate";
import { searchOwnProducts } from "../marketplace/marketplace-catalog.query";
import { createAuditLog } from "../audit/audit.service";

interface ProductTranslationInput {
  language: LanguageCode;
  name: string;
  description?: string;
}

interface VariantTranslationInput {
  language: LanguageCode;
  name: string;
}

interface VariantInput {
  name?: string;
  sku: string;
  barcode?: string;
  attributes?: unknown;
  costPrice: Prisma.Decimal.Value;
  sellingPrice: Prisma.Decimal.Value;
  mrp?: Prisma.Decimal.Value | null;
  reorderLevel?: Prisma.Decimal.Value | null;
  minStockLevel?: Prisma.Decimal.Value | null;
  maxStockLevel?: Prisma.Decimal.Value | null;
  weight?: Prisma.Decimal.Value | null;
  unitId?: string;
  isDefault?: boolean;
  isActive?: boolean;
  imageUrl?: string;
  customFields?: unknown;
  metadata?: unknown;
  translations?: VariantTranslationInput[];
}

interface NormalizedVariantInput {
  name: string;
  sku: string;
  barcode: string | null;
  attributes: Prisma.InputJsonValue | Prisma.NullableJsonNullValueInput | undefined;
  costPrice: Prisma.Decimal;
  sellingPrice: Prisma.Decimal;
  mrp: Prisma.Decimal | null;
  reorderLevel: Prisma.Decimal;
  minStockLevel: Prisma.Decimal;
  maxStockLevel: Prisma.Decimal | null;
  weight: Prisma.Decimal | null;
  unitId: string | null;
  isDefault: boolean;
  isActive: boolean;
  imageUrl: string | null;
  customFields: Prisma.InputJsonValue | Prisma.NullableJsonNullValueInput | undefined;
  metadata: Prisma.InputJsonValue | Prisma.NullableJsonNullValueInput | undefined;
  translations: VariantTranslationInput[];
}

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
} satisfies Prisma.ProductInclude;

type ProductRecord = Prisma.ProductGetPayload<{
  include: typeof productInclude;
}>;

type ProductVariantRecord = ProductRecord["variants"][number];

const INTERACTIVE_TRANSACTION_OPTIONS = {
  maxWait: 10_000,
  timeout: 30_000,
} as const;

function serializeVariant(variant: ProductVariantRecord, localeContext: LocaleContext) {
  return {
    ...serializeLocalizedEntity(variant, localeContext),
    unit: variant.unit ? serializeLocalizedEntity(variant.unit, localeContext) : null,
  };
}

function serializeProduct(product: ProductRecord, localeContext: LocaleContext) {
  const localizedProduct = serializeLocalizedEntity(product, localeContext);

  return {
    ...localizedProduct,
    /** Why customers can never buy it on NearCart; null = the shop decides (`shopOnly`). */
    notSoldOnline: notSoldOnline(product.name),
    category: product.category
      ? {
          ...serializeLocalizedEntity(product.category, localeContext),
          parent: product.category.parent
            ? serializeLocalizedEntity(product.category.parent, localeContext)
            : null,
        }
      : null,
    brand: product.brand ? serializeLocalizedEntity(product.brand, localeContext) : null,
    industry: product.industry ? serializeLocalizedEntity(product.industry, localeContext) : null,
    primaryUnit: product.primaryUnit ? serializeLocalizedEntity(product.primaryUnit, localeContext) : null,
    variants: product.variants.map((variant) => serializeVariant(variant, localeContext)),
  };
}

async function getProductRecordById(organizationId: string, productId: string) {
  const product = await prisma.product.findFirst({
    where: {
      id: productId,
      organizationId,
      deletedAt: null,
    },
    include: productInclude,
  });

  if (!product) {
    throw ApiError.notFound("Product not found");
  }

  return product;
}

async function validateProductReferences(
  organizationId: string,
  input: {
    categoryId?: string;
    brandId?: string;
    taxRateId?: string;
    industryId?: string;
    primaryUnitId?: string;
  },
) {
  if (input.categoryId) {
    await assertCategoryInOrg(prisma, organizationId, input.categoryId);
  }

  if (input.brandId) {
    await assertBrandInOrg(prisma, organizationId, input.brandId);
  }

  if (input.taxRateId) {
    await assertTaxRateInOrg(prisma, organizationId, input.taxRateId);
  }

  if (input.industryId) {
    await assertIndustryExists(prisma, input.industryId);
  }

  if (input.primaryUnitId) {
    await assertUnitAvailable(prisma, organizationId, input.primaryUnitId);
  }
}

async function validateVariantReferenceUnits(organizationId: string, variants: VariantInput[]) {
  for (const variant of variants) {
    if (variant.unitId) {
      await assertUnitAvailable(prisma, organizationId, variant.unitId);
    }
  }
}

function ensureRequestVariantUniqueness(variants: VariantInput[]) {
  const skuSet = new Set<string>();
  const barcodeSet = new Set<string>();

  for (const variant of variants) {
    const sku = variant.sku.trim();

    if (skuSet.has(sku)) {
      throw ApiError.badRequest("Duplicate SKU found in request payload");
    }

    skuSet.add(sku);

    if (variant.barcode) {
      const barcode = variant.barcode.trim();

      if (barcodeSet.has(barcode)) {
        throw ApiError.badRequest("Duplicate barcode found in request payload");
      }

      barcodeSet.add(barcode);
    }
  }
}

async function ensureVariantUniquenessInDb(
  organizationId: string,
  variants: VariantInput[],
  excludeVariantId?: string,
) {
  for (const variant of variants) {
    const existingSku = await prisma.productVariant.findFirst({
      where: {
        organizationId,
        sku: variant.sku.trim(),
        deletedAt: null,
        ...(excludeVariantId ? { id: { not: excludeVariantId } } : {}),
      },
      select: { id: true },
    });

    if (existingSku) {
      throw ApiError.conflict(`SKU ${variant.sku.trim()} already exists`);
    }

    if (variant.barcode) {
      const existingBarcode = await prisma.productVariant.findFirst({
        where: {
          organizationId,
          barcode: variant.barcode.trim(),
          deletedAt: null,
          ...(excludeVariantId ? { id: { not: excludeVariantId } } : {}),
        },
        select: { id: true },
      });

      if (existingBarcode) {
        throw ApiError.conflict(`Barcode ${variant.barcode.trim()} already exists`);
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
function assertNonNegativeVariantFields(fields: {
  costPrice: Prisma.Decimal;
  sellingPrice: Prisma.Decimal;
  mrp: Prisma.Decimal | null;
  reorderLevel: Prisma.Decimal;
  minStockLevel: Prisma.Decimal;
  maxStockLevel: Prisma.Decimal | null;
  weight: Prisma.Decimal | null;
}) {
  const checks: Array<[string, Prisma.Decimal | null]> = [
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
      throw ApiError.badRequest(`${field} cannot be negative`);
    }
  }
}

/** Selling above the printed MRP is against the law in India, so the shop hears it here first. */
const decimalOrNull = (value: Prisma.Decimal.Value | null) => (value === null ? null : toDecimal(value));

function assertNotAboveMrp(sellingPrice: Prisma.Decimal, mrp: Prisma.Decimal | null) {
  if (mrp && mrp.greaterThan(0) && sellingPrice.greaterThan(mrp)) {
    throw ApiError.badRequest(`The selling price can't be more than the MRP (₹${mrp.toString()})`);
  }
}

function normalizeVariantPayload(
  productName: string,
  hasVariants: boolean,
  variants: VariantInput[],
): NormalizedVariantInput[] {
  let defaultIndex = variants.findIndex((variant) => variant.isDefault);

  if (defaultIndex < 0) {
    defaultIndex = 0;
  }

  return variants.map((variant, index) => {
    const costPrice = toDecimal(variant.costPrice);
    const sellingPrice = toDecimal(variant.sellingPrice);
    const mrp = variant.mrp != null ? toDecimal(variant.mrp) : null;
    const reorderLevel = variant.reorderLevel !== undefined ? toDecimal(variant.reorderLevel) : new Prisma.Decimal(0);
    const minStockLevel = variant.minStockLevel !== undefined ? toDecimal(variant.minStockLevel) : new Prisma.Decimal(0);
    const maxStockLevel = variant.maxStockLevel != null ? toDecimal(variant.maxStockLevel) : null;
    const weight = variant.weight != null ? toDecimal(variant.weight) : null;

    assertNonNegativeVariantFields({ costPrice, sellingPrice, mrp, reorderLevel, minStockLevel, maxStockLevel, weight });
    assertNotAboveMrp(sellingPrice, mrp);

    return {
      name: variant.name?.trim() || (hasVariants ? `${productName.trim()} ${index + 1}` : productName.trim()),
      sku: variant.sku.trim(),
      barcode: variant.barcode?.trim() || null,
      attributes: toNullableJsonValue(variant.attributes),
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
      customFields: toNullableJsonValue(variant.customFields),
      metadata: toNullableJsonValue(variant.metadata),
      translations: variant.translations ?? [],
    };
  });
}

async function upsertProductTranslations(
  db: DbClient,
  productId: string,
  translations: ProductTranslationInput[],
) {
  await upsertTranslations({
    entries: translations,
    listExisting: () =>
      db.productTranslation.findMany({
        where: {
          productId,
        },
        select: {
          id: true,
          language: true,
        },
      }),
    create: (translation) =>
      db.productTranslation.create({
        data: {
          productId,
          language: translation.language,
          name: translation.name.trim(),
          description: translation.description?.trim() ?? null,
        },
      }),
    update: (existing, translation) =>
      db.productTranslation.update({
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

async function upsertVariantTranslations(
  db: DbClient,
  variantId: string,
  translations: VariantTranslationInput[],
) {
  await upsertTranslations({
    entries: translations,
    listExisting: () =>
      db.productVariantTranslation.findMany({
        where: {
          variantId,
        },
        select: {
          id: true,
          language: true,
        },
      }),
    create: (translation) =>
      db.productVariantTranslation.create({
        data: {
          variantId,
          language: translation.language,
          name: translation.name.trim(),
        },
      }),
    update: (existing, translation) =>
      db.productVariantTranslation.update({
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
async function createVariantRecord(
  db: DbClient,
  organizationId: string,
  productId: string,
  input: NormalizedVariantInput,
) {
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
async function enrichVariantPayloadTranslations(
  organizationId: string,
  variants: NormalizedVariantInput[],
  skipAutoTranslate?: boolean,
): Promise<NormalizedVariantInput[]> {
  return Promise.all(
    variants.map(async (variant) => ({
      ...variant,
      translations: await enrichWithAutoTranslations<VariantTranslationInput>({
        organizationId,
        baseName: variant.name,
        existingTranslations: variant.translations,
        skipAutoTranslate,
      }),
    })),
  );
}

export async function listProducts(
  organizationId: string,
  query: {
    page: number;
    limit: number;
    search?: string;
    status?: ProductStatus;
    categoryId?: string;
    brandId?: string;
    hasVariants?: boolean;
  },
  localeContext: LocaleContext,
) {
  const { page, limit, skip } = getPagination(query.page, query.limit);

  if (query.search?.trim()) {
    const { search, status, categoryId, brandId, hasVariants } = query;
    const { ids, totalItems } = await searchOwnProducts(organizationId, { search, status, categoryId, brandId, hasVariants, limit, offset: skip });
    const products = await prisma.product.findMany({ where: { id: { in: ids } }, include: productInclude });
    const productById = new Map(products.map((product) => [product.id, product]));
    return {
      items: ids.flatMap((id) => productById.get(id) ?? []).map((item) => serializeProduct(item, localeContext)),
      pagination: buildPagination(page, limit, totalItems),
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

  const [items, totalItems] = await prisma.$transaction([
    prisma.product.findMany({
      where,
      include: productInclude,
      orderBy: {
        createdAt: "desc",
      },
      skip,
      take: limit,
    }),
    prisma.product.count({ where }),
  ]);

  return {
    items: items.map((item) => serializeProduct(item, localeContext)),
    pagination: buildPagination(page, limit, totalItems),
  };
}

export async function createProduct(
  organizationId: string,
  actorUserId: string,
  input: {
    categoryId?: string;
    brandId?: string;
    taxRateId?: string;
    industryId?: string;
    name: string;
    slug?: string;
    description?: string;
    productType: ProductType;
    status?: ProductStatus;
    hasVariants?: boolean;
    trackInventory?: boolean;
    allowBackorder?: boolean;
    allowNegativeStock?: boolean;
    shopOnly?: boolean;
    maxPerOrder?: number | null;
    foodType?: string | null;
    morePhotos?: string[];
    trackMethod?: TrackMethod;
    primaryUnitId?: string;
    imageUrl?: string;
    tags?: unknown;
    customFields?: unknown;
    metadata?: unknown;
    translations?: ProductTranslationInput[];
    defaultVariant?: VariantInput;
    variants?: VariantInput[];
    skipAutoTranslate?: boolean;
  },
  localeContext: LocaleContext,
) {
  await validateProductReferences(organizationId, input);

  const computedHasVariants = input.productType === ProductType.VARIABLE || input.hasVariants === true;

  if (computedHasVariants && input.productType !== ProductType.VARIABLE) {
    throw ApiError.badRequest("Products with variants must use productType VARIABLE");
  }

  const rawVariants = (computedHasVariants
    ? input.variants ?? (input.defaultVariant ? [input.defaultVariant] : [])
    : input.defaultVariant
      ? [input.defaultVariant]
      : input.variants?.length
        ? [input.variants[0]]
        : []).filter((variant): variant is VariantInput => Boolean(variant));

  if (rawVariants.length === 0) {
    throw ApiError.badRequest(
      computedHasVariants
        ? "Variable products require at least one variant"
        : "Simple products require a default variant",
    );
  }

  if (!computedHasVariants && rawVariants.length > 1) {
    throw ApiError.badRequest("Simple products can only have one active default variant");
  }

  await validateVariantReferenceUnits(organizationId, rawVariants);
  ensureRequestVariantUniqueness(rawVariants);
  await ensureVariantUniquenessInDb(organizationId, rawVariants);

  const translations = await enrichWithAutoTranslations<ProductTranslationInput>({
    organizationId,
    baseName: input.name,
    baseDescription: input.description,
    existingTranslations: input.translations,
    skipAutoTranslate: input.skipAutoTranslate,
  });

  const normalizedVariants = await enrichVariantPayloadTranslations(
    organizationId,
    normalizeVariantPayload(input.name, computedHasVariants, rawVariants),
    input.skipAutoTranslate,
  );
  const slug = await freeSlug({
    kind: "product",
    name: input.name,
    slug: input.slug,
    findOwners: (base) => prisma.product.findMany({ where: slugOwnersWhere(organizationId, base), select: slugOwnerSelect }),
  });
  const categorySlug = input.categoryId && input.foodType === undefined
    ? (await prisma.category.findUnique({ where: { id: input.categoryId }, select: { slug: true } }))?.slug
    : null;

  const productId = await prisma.$transaction(
    async (tx) => {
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
          sourceType: ProductSourceType.MANUAL,
          status: input.status ?? ProductStatus.ACTIVE,
          hasVariants: computedHasVariants,
          trackInventory: input.trackInventory ?? true,
          allowBackorder: input.allowBackorder ?? false,
          allowNegativeStock: input.allowNegativeStock ?? false,
          shopOnly: Boolean(input.shopOnly || notSoldOnline(input.name)),
          maxPerOrder: input.maxPerOrder ?? null,
          foodType: input.foodType === undefined ? certainFoodType(input.name, categorySlug) : input.foodType,
          morePhotos: toNullableJsonValue(input.morePhotos),
          trackMethod: input.trackMethod ?? TrackMethod.PIECE,
          primaryUnitId: input.primaryUnitId ?? null,
          imageUrl: input.imageUrl ?? null,
          tags: toNullableJsonValue(input.tags),
          customFields: toNullableJsonValue(input.customFields),
          metadata: toNullableJsonValue(input.metadata),
          createdById: actorUserId,
          updatedById: actorUserId,
        },
      });

      await upsertProductTranslations(tx, product.id, translations);

      for (const variant of normalizedVariants) {
        await createVariantRecord(tx, organizationId, product.id, variant);
      }

      return product.id;
    },
    INTERACTIVE_TRANSACTION_OPTIONS,
  );

  const product = await getProductRecordById(organizationId, productId);

  await createAuditLog(prisma, {
    organizationId,
    actorUserId,
    action: AuditAction.CREATE,
    entityType: "Product",
    entityId: product.id,
    after: product,
  });

  return serializeProduct(product, localeContext);
}

export async function getProductById(
  organizationId: string,
  productId: string,
  localeContext: LocaleContext,
) {
  return serializeProduct(await getProductRecordById(organizationId, productId), localeContext);
}

export async function updateProduct(
  organizationId: string,
  productId: string,
  actorUserId: string,
  input: Partial<{
    categoryId: string;
    brandId: string;
    taxRateId: string;
    industryId: string;
    name: string;
    slug: string;
    description: string;
    productType: ProductType;
    status: ProductStatus;
    hasVariants: boolean;
    trackInventory: boolean;
    allowBackorder: boolean;
    allowNegativeStock: boolean;
    shopOnly: boolean;
    maxPerOrder: number | null;
    foodType: string | null;
    morePhotos: string[];
    trackMethod: TrackMethod;
    primaryUnitId: string;
    imageUrl: string;
    tags: unknown;
    customFields: unknown;
    metadata: unknown;
    translations: ProductTranslationInput[];
  }>,
  localeContext: LocaleContext,
) {
  const existing = await getProductRecordById(organizationId, productId);
  const translations = await enrichWithAutoTranslations<ProductTranslationInput>({
    organizationId,
    baseName: input.name ?? existing.name,
    baseDescription: (input.description ?? existing.description) || undefined,
    existingTranslations: translationsAfterEdit(existing, input),
  });
  await validateProductReferences(organizationId, input);

  const nextHasVariants = input.hasVariants ?? existing.hasVariants;
  const nextProductType = input.productType ?? existing.productType;

  if (nextHasVariants && nextProductType !== ProductType.VARIABLE) {
    throw ApiError.badRequest("Products with variants must use productType VARIABLE");
  }

  if (!nextHasVariants && existing.variants.length > 1) {
    throw ApiError.badRequest("Cannot convert a product with multiple variants into a simple product");
  }

  await prisma.$transaction(
    async (tx) => {
      await tx.product.update({
        where: { id: productId },
        data: {
          ...(input.categoryId !== undefined ? { categoryId: input.categoryId || null } : {}),
          ...(input.brandId !== undefined ? { brandId: input.brandId || null } : {}),
          ...(input.taxRateId !== undefined ? { taxRateId: input.taxRateId || null } : {}),
          ...(input.industryId !== undefined ? { industryId: input.industryId || null } : {}),
          ...(input.name ? { name: input.name.trim() } : {}),
          ...(input.slug ? { slug: slugify(input.slug) } : {}),
          ...(input.description !== undefined ? { description: input.description || null } : {}),
          ...(input.productType ? { productType: input.productType } : {}),
          ...(input.status ? { status: input.status } : {}),
          ...(input.hasVariants !== undefined ? { hasVariants: input.hasVariants } : {}),
          ...(input.trackInventory !== undefined ? { trackInventory: input.trackInventory } : {}),
          ...(input.allowBackorder !== undefined ? { allowBackorder: input.allowBackorder } : {}),
          ...(input.allowNegativeStock !== undefined ? { allowNegativeStock: input.allowNegativeStock } : {}),
          ...(notSoldOnline(input.name ?? existing.name)
            ? { shopOnly: true }
            : input.shopOnly !== undefined ? { shopOnly: input.shopOnly } : {}),
          ...(input.maxPerOrder !== undefined ? { maxPerOrder: input.maxPerOrder } : {}),
          // Renamed to something with meat or egg in it: the old green dot must not stay.
          ...(input.foodType !== undefined
            ? { foodType: input.foodType }
            : input.name && certainFoodType(input.name) === "NON_VEG" ? { foodType: "NON_VEG" } : {}),
          ...(input.morePhotos !== undefined ? { morePhotos: toNullableJsonValue(input.morePhotos) } : {}),
          ...(input.trackMethod ? { trackMethod: input.trackMethod } : {}),
          ...(input.primaryUnitId !== undefined ? { primaryUnitId: input.primaryUnitId || null } : {}),
          ...(input.imageUrl !== undefined ? { imageUrl: input.imageUrl || null } : {}),
          ...(input.tags !== undefined ? { tags: toNullableJsonValue(input.tags) } : {}),
          ...(input.customFields !== undefined ? { customFields: toNullableJsonValue(input.customFields) } : {}),
          ...(input.metadata !== undefined ? { metadata: toNullableJsonValue(input.metadata) } : {}),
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
    },
    INTERACTIVE_TRANSACTION_OPTIONS,
  );

  const updated = await getProductRecordById(organizationId, productId);

  await createAuditLog(prisma, {
    organizationId,
    actorUserId,
    action: AuditAction.UPDATE,
    entityType: "Product",
    entityId: updated.id,
    before: existing,
    after: updated,
  });

  return serializeProduct(updated, localeContext);
}

export async function deleteProduct(organizationId: string, productId: string, actorUserId: string) {
  const existing = await getProductRecordById(organizationId, productId);

  const deleted = await prisma.$transaction(
    async (tx) => {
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
          status: ProductStatus.ARCHIVED,
          deletedAt: new Date(),
          updatedById: actorUserId,
        },
      });
    },
    INTERACTIVE_TRANSACTION_OPTIONS,
  );

  await createAuditLog(prisma, {
    organizationId,
    actorUserId,
    action: AuditAction.DELETE,
    entityType: "Product",
    entityId: deleted.id,
    before: existing,
    after: deleted,
  });

  return deleted;
}

export async function listVariants(
  organizationId: string,
  productId: string,
  localeContext: LocaleContext,
) {
  const product = await getProductRecordById(organizationId, productId);
  return product.variants.map((variant) => serializeVariant(variant, localeContext));
}

export async function createVariant(
  organizationId: string,
  productId: string,
  actorUserId: string,
  input: VariantInput,
  localeContext: LocaleContext,
) {
  const product = await getProductRecordById(organizationId, productId);

  if (product.status === ProductStatus.ARCHIVED) {
    throw ApiError.badRequest("Cannot create variant for archived product");
  }

  if (!product.hasVariants || product.productType !== ProductType.VARIABLE) {
    throw ApiError.badRequest("Variants can only be added to variable products");
  }

  await validateVariantReferenceUnits(organizationId, [input]);
  ensureRequestVariantUniqueness([input]);
  await ensureVariantUniquenessInDb(organizationId, [input]);

  const shouldBeDefault = input.isDefault ?? product.variants.every((variant) => !variant.isDefault);
  const normalized = (
    await enrichVariantPayloadTranslations(
      organizationId,
      normalizeVariantPayload(product.name, true, [{ ...input, isDefault: shouldBeDefault }]),
    )
  )[0]!;

  const created = await prisma.$transaction(
    async (tx) => {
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
    },
    INTERACTIVE_TRANSACTION_OPTIONS,
  );

  const createdVariant = await prisma.productVariant.findUniqueOrThrow({
    where: { id: created.id },
    include: {
      translations: {
        orderBy: {
          language: "asc",
        },
      },
    },
  });

  await createAuditLog(prisma, {
    organizationId,
    actorUserId,
    action: AuditAction.CREATE,
    entityType: "ProductVariant",
    entityId: created.id,
    after: createdVariant,
  });

  return serializeVariant(createdVariant as ProductVariantRecord, localeContext);
}

export async function updateVariant(
  organizationId: string,
  productId: string,
  variantId: string,
  actorUserId: string,
  input: Partial<VariantInput>,
  localeContext: LocaleContext,
) {
  const product = await getProductRecordById(organizationId, productId);
  const existing = await assertVariantInOrg(prisma, organizationId, variantId);
  const existingVariant = product.variants.find((variant) => variant.id === variantId);

  if (existing.productId !== productId) {
    throw ApiError.badRequest("Variant does not belong to the selected product");
  }

  if (!existingVariant) {
    throw ApiError.notFound("Variant not found");
  }

  if (product.status === ProductStatus.ARCHIVED) {
    throw ApiError.badRequest("Cannot edit variants for archived product");
  }

  if (input.unitId) {
    await assertUnitAvailable(prisma, organizationId, input.unitId);
  }

  // A form sends the old price back unchanged; only a new one is refused.
  if (existing.stockVariantId) {
    if (input.sellingPrice !== undefined && !toDecimal(input.sellingPrice).equals(existing.sellingPrice)) throw ApiError.badRequest(SIZE_PRICE_MESSAGE);
    const { sellingPrice: _price, mrp: _mrp, costPrice: _cost, isDefault: _default, ...rest } = input;
    input = rest;
  }

  // Same guard as normalizeVariantPayload (create path) — see assertNonNegativeVariantFields.
  assertNonNegativeVariantFields({
    costPrice: input.costPrice !== undefined ? toDecimal(input.costPrice) : existing.costPrice,
    sellingPrice: input.sellingPrice !== undefined ? toDecimal(input.sellingPrice) : existing.sellingPrice,
    mrp: input.mrp !== undefined ? decimalOrNull(input.mrp) : existing.mrp,
    reorderLevel: input.reorderLevel !== undefined ? toDecimal(input.reorderLevel) : existing.reorderLevel,
    minStockLevel: input.minStockLevel !== undefined ? toDecimal(input.minStockLevel) : existing.minStockLevel,
    maxStockLevel: input.maxStockLevel !== undefined ? decimalOrNull(input.maxStockLevel) : existing.maxStockLevel,
    weight: input.weight !== undefined ? decimalOrNull(input.weight) : existing.weight,
  });
  // Old rows above their MRP stay editable: only a new price or a new MRP is checked.
  const sellingPrice = input.sellingPrice !== undefined ? toDecimal(input.sellingPrice) : existing.sellingPrice;
  const mrp = input.mrp !== undefined ? decimalOrNull(input.mrp) : existing.mrp;
  if (!sellingPrice.equals(existing.sellingPrice) || (mrp && !(existing.mrp && mrp.equals(existing.mrp)))) {
    assertNotAboveMrp(sellingPrice, mrp);
  }

  await ensureVariantUniquenessInDb(
    organizationId,
    [
      {
        sku: input.sku ?? existing.sku,
        barcode: input.barcode ?? existing.barcode ?? undefined,
        costPrice: input.costPrice ?? existing.costPrice,
        sellingPrice: input.sellingPrice ?? existing.sellingPrice,
      },
    ],
    variantId,
  );

  const nextName = input.name !== undefined ? input.name.trim() || product.name : existingVariant.name;
  const renamed = nextName !== existingVariant.name;
  const storedTranslations = existingVariant.translations.map(({ language, name }) => ({ language, name }));
  // Customers read the translated size, so a corrected size drops the translations of the wrong one
  // (also when a form sends them back unchanged) and keeps only what the shop retyped.
  const translations = await enrichWithAutoTranslations<VariantTranslationInput>({
    organizationId,
    baseName: nextName,
    existingTranslations: renamed
      ? (input.translations ?? []).filter(
          (sent) => !storedTranslations.some((stored) => stored.language === sent.language && stored.name === sent.name.trim()),
        )
      : mergeTranslationsForUpdate(storedTranslations, input.translations),
  });

  const shouldBeDefault = input.isDefault === true;

  const updated = await prisma.$transaction(
    async (tx) => {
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
        throw ApiError.badRequest("Simple products must keep one active default variant");
      }

      const variant = await tx.productVariant.update({
        where: { id: variantId },
        data: {
          name: nextName,
          ...(input.sku ? { sku: input.sku.trim() } : {}),
          ...(input.barcode !== undefined ? { barcode: input.barcode || null } : {}),
          ...(input.attributes !== undefined ? { attributes: toNullableJsonValue(input.attributes) } : {}),
          ...(input.costPrice !== undefined ? { costPrice: toDecimal(input.costPrice) } : {}),
          ...(input.sellingPrice !== undefined ? { sellingPrice: toDecimal(input.sellingPrice) } : {}),
          ...(input.mrp !== undefined ? { mrp: decimalOrNull(input.mrp) } : {}),
          ...(input.reorderLevel !== undefined ? { reorderLevel: toDecimal(input.reorderLevel) } : {}),
          ...(input.minStockLevel !== undefined ? { minStockLevel: toDecimal(input.minStockLevel) } : {}),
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
          ...(input.customFields !== undefined ? { customFields: toNullableJsonValue(input.customFields) } : {}),
          ...(input.metadata !== undefined ? { metadata: toNullableJsonValue(input.metadata) } : {}),
        },
      });

      if (product.hasVariants) await copyPricesToSizes(tx, [variantId]);
      if (renamed) await tx.productVariantTranslation.deleteMany({ where: { variantId } });
      await upsertVariantTranslations(tx, variantId, translations);

      return variant;
    },
    INTERACTIVE_TRANSACTION_OPTIONS,
  );

  const updatedVariant = await prisma.productVariant.findUniqueOrThrow({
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

  await createAuditLog(prisma, {
    organizationId,
    actorUserId,
    action: AuditAction.UPDATE,
    entityType: "ProductVariant",
    entityId: updated.id,
    before: existing,
    after: updatedVariant,
  });

  return serializeVariant(updatedVariant as ProductVariantRecord, localeContext);
}

export async function deleteVariant(
  organizationId: string,
  productId: string,
  variantId: string,
  actorUserId: string,
) {
  const product = await getProductRecordById(organizationId, productId);
  const existing = await assertVariantInOrg(prisma, organizationId, variantId);

  if (existing.productId !== productId) {
    throw ApiError.badRequest("Variant does not belong to the selected product");
  }

  const activeVariants = product.variants;
  if (activeVariants.some((variant) => variant.stockVariantId === variantId)) {
    throw ApiError.badRequest("The other sizes are taken from this one. Stop selling it loose first.");
  }

  if (!product.hasVariants || activeVariants.length <= 1) {
    throw ApiError.badRequest("Simple products must keep exactly one active default variant");
  }

  const deleted = await prisma.$transaction(
    async (tx) => {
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
    },
    INTERACTIVE_TRANSACTION_OPTIONS,
  );

  await createAuditLog(prisma, {
    organizationId,
    actorUserId,
    action: AuditAction.DELETE,
    entityType: "ProductVariant",
    entityId: deleted.id,
    before: existing,
    after: deleted,
  });

  return deleted;
}
