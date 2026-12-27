import {
  AuditAction,
  Prisma,
  ProductSourceType,
  ProductStatus,
  ProductType,
} from "@prisma/client";

import { prisma } from "../../config/prisma";
import { notSoldOnline } from "../../utils/notSoldOnline";
import { ApiError } from "../../utils/ApiError";
import { assertCategoryInOrg, assertOrganizationExists } from "../../utils/guards";
import type { LocaleContext } from "../../utils/localization";
import { toDecimal } from "../../utils/decimal";
import { toNullableJsonValue } from "../../utils/json";
import { categoryNameKey, getMasterFoodType, getMasterPhotoUrl, parseJsonColumn, photoLinks } from "../../utils/masterCatalog";
import { slugify } from "../../utils/slug";
import type { DbClient } from "../../types/prisma";
import { createAuditLog } from "../audit/audit.service";
import { getProductById } from "../products/products.service";

const importMasterCatalogItemInclude = {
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
  translations: {
    orderBy: {
      language: "asc",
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
  aliases: true,
} satisfies Prisma.MasterCatalogItemInclude;

type ImportMasterCatalogItemRecord = Prisma.MasterCatalogItemGetPayload<{
  include: typeof importMasterCatalogItemInclude;
}>;

type ImportMasterCatalogCategoryNode =
  | NonNullable<ImportMasterCatalogItemRecord["category"]>
  | NonNullable<NonNullable<ImportMasterCatalogItemRecord["category"]>["parent"]>;

interface ImportPricingOverride {
  masterVariantTemplateId?: string;
  sellingPrice?: Prisma.Decimal.Value;
  costPrice?: Prisma.Decimal.Value;
  mrp?: Prisma.Decimal.Value;
}

interface ImportMasterCatalogItemInput {
  organizationId?: string;
  categoryMode: "AUTO_CREATE" | "USE_EXISTING";
  existingCategoryId?: string;
  allowDuplicate?: boolean;
  strictIndustryMatch?: boolean;
  forceImport?: boolean;
  defaultVariantTemplateId?: string;
  pricingOverrides?: {
    variantPrices?: ImportPricingOverride[];
  };
  namingOverrides?: {
    canonicalName?: string;
  };
}

function getCategoryCanonicalFields(category: ImportMasterCatalogCategoryNode) {
  const englishTranslation = category.translations.find((translation) => translation.language === "EN");
  const fallbackTranslation = englishTranslation ?? category.translations[0];

  return {
    name: fallbackTranslation?.name ?? category.code,
    description: fallbackTranslation?.description ?? null,
  };
}

async function resolveImportOrganizationId(activeOrganizationId: string, bodyOrganizationId?: string) {
  if (bodyOrganizationId && bodyOrganizationId !== activeOrganizationId) {
    throw ApiError.badRequest("organizationId must match the active organization context");
  }

  return activeOrganizationId;
}

async function getImportMasterCatalogItem(itemId: string) {
  const item = await prisma.masterCatalogItem.findUnique({
    where: {
      id: itemId,
    },
    include: importMasterCatalogItemInclude,
  });

  if (!item) {
    throw ApiError.notFound("Master catalog item not found");
  }

  if (!item.isActive) {
    throw ApiError.badRequest("Master catalog item is inactive");
  }

  return item;
}

async function resolveUnitByCode(db: DbClient, organizationId: string, unitCode?: string | null) {
  if (!unitCode) {
    return null;
  }

  const organizationUnit = await db.unit.findFirst({
    where: {
      organizationId,
      code: unitCode,
    },
  });

  if (organizationUnit) {
    return organizationUnit;
  }

  return db.unit.findFirst({
    where: {
      organizationId: null,
      isSystem: true,
      code: unitCode,
    },
  });
}

async function resolveTaxRateId(db: DbClient, organizationId: string, taxCode?: string | null) {
  if (!taxCode) {
    return null;
  }

  const taxRate = await db.taxRate.findFirst({
    where: {
      organizationId,
      code: taxCode,
      isActive: true,
    },
    select: {
      id: true,
    },
  });

  return taxRate?.id ?? null;
}

async function resolveBrandId(db: DbClient, organizationId: string, brandName?: string | null) {
  if (!brandName) {
    return null;
  }

  const slug = slugify(brandName);
  const existingBrand = await db.brand.findFirst({
    where: {
      organizationId,
      slug,
    },
  });

  if (existingBrand) {
    if (existingBrand.deletedAt) {
      const restored = await db.brand.update({
        where: {
          id: existingBrand.id,
        },
        data: {
          name: brandName.trim(),
          isActive: true,
          deletedAt: null,
        },
      });

      return restored.id;
    }

    return existingBrand.id;
  }

  const created = await db.brand.create({
    data: {
      organizationId,
      name: brandName.trim(),
      slug,
      isActive: true,
    },
  });

  return created.id;
}

async function syncCategoryTranslationsFromMaster(
  db: DbClient,
  categoryId: string,
  masterCategory: ImportMasterCatalogCategoryNode,
) {
  for (const translation of masterCategory.translations) {
    const existing = await db.categoryTranslation.findFirst({
      where: {
        categoryId,
        language: translation.language,
      },
      select: {
        id: true,
      },
    });

    if (existing) {
      await db.categoryTranslation.update({
        where: {
          id: existing.id,
        },
        data: {
          name: translation.name,
          description: translation.description,
        },
      });
      continue;
    }

    await db.categoryTranslation.create({
      data: {
        categoryId,
        language: translation.language,
        name: translation.name,
        description: translation.description,
      },
    });
  }
}

async function ensureImportCategory(
  db: DbClient,
  organizationId: string,
  input: ImportMasterCatalogItemInput,
  masterItem: ImportMasterCatalogItemRecord,
) {
  if (input.categoryMode === "USE_EXISTING") {
    await assertCategoryInOrg(db, organizationId, input.existingCategoryId!);
    return input.existingCategoryId!;
  }

  if (!masterItem.category) {
    return null;
  }

  return ensureImportCategoryFromMasterCategory(db, organizationId, masterItem.category);
}

async function ensureImportCategoryFromMasterCategory(
  db: DbClient,
  organizationId: string,
  masterCategory: ImportMasterCatalogCategoryNode,
) : Promise<string> {
  const canonicalFields = getCategoryCanonicalFields(masterCategory);
  const existingCategory = await db.category.findFirst({
    where: {
      organizationId,
      slug: masterCategory.slug,
    },
  });

  if (!existingCategory) {
    // The shop typed this category in itself, under another slug: use that one, and leave it as it is.
    const nameKey = categoryNameKey(canonicalFields.name);
    const ownCategories = await db.category.findMany({
      where: { organizationId, deletedAt: null, name: { contains: canonicalFields.name.trim() } },
      select: { id: true, name: true, customFields: true },
    });
    const ownCategory = ownCategories.find((category) => {
      const customFields = parseJsonColumn(category.customFields) as { masterCatalogCategoryId?: unknown } | null;
      return !customFields?.masterCatalogCategoryId && categoryNameKey(category.name) === nameKey;
    });
    if (ownCategory) {
      return ownCategory.id;
    }
  }

  const parentCategory = (
    "parent" in masterCategory && masterCategory.parent ? masterCategory.parent : null
  ) as ImportMasterCatalogCategoryNode | null;
  const parentId: string | null = parentCategory
    ? await ensureImportCategoryFromMasterCategory(db, organizationId, parentCategory)
    : null;

  if (existingCategory) {
    const restoredCategory = await db.category.update({
      where: {
        id: existingCategory.id,
      },
      data: {
        name: canonicalFields.name,
        description: canonicalFields.description,
        parentId,
        isActive: true,
        ...(existingCategory.deletedAt ? { deletedAt: null } : {}),
        customFields: toNullableJsonValue({
          masterCatalogCategoryId: masterCategory.id,
          importedFromMasterCatalog: true,
        }),
      },
    });

    await syncCategoryTranslationsFromMaster(db, restoredCategory.id, masterCategory);
    return restoredCategory.id;
  }

  const createdCategory = await db.category.create({
    data: {
      organizationId,
      parentId,
      name: canonicalFields.name,
      slug: masterCategory.slug,
      description: canonicalFields.description,
      isActive: true,
      sortOrder: masterCategory.sortOrder,
      customFields: toNullableJsonValue({
        masterCatalogCategoryId: masterCategory.id,
        importedFromMasterCatalog: true,
      }),
    },
  });

  await syncCategoryTranslationsFromMaster(db, createdCategory.id, masterCategory);
  return createdCategory.id;
}

async function generateUniqueProductSlug(db: DbClient, organizationId: string, baseName: string) {
  const baseSlug = slugify(baseName);
  let candidate = baseSlug;
  let index = 2;

  while (true) {
    const existing = await db.product.findFirst({
      where: {
        organizationId,
        slug: candidate,
      },
      select: {
        id: true,
      },
    });

    if (!existing) {
      return candidate;
    }

    candidate = `${baseSlug}-${index}`;
    index += 1;
  }
}

async function generateUniqueVariantSku(db: DbClient, organizationId: string, baseSku: string) {
  const normalizedBaseSku = baseSku.trim().toUpperCase();
  let candidate = normalizedBaseSku;
  let index = 2;

  while (true) {
    const existing = await db.productVariant.findFirst({
      where: {
        organizationId,
        sku: candidate,
      },
      select: {
        id: true,
      },
    });

    if (!existing) {
      return candidate;
    }

    candidate = `${normalizedBaseSku}-${index}`;
    index += 1;
  }
}

async function resolveAvailableBarcode(db: DbClient, organizationId: string, barcode?: string | null) {
  if (!barcode) {
    return null;
  }

  const existing = await db.productVariant.findFirst({
    where: {
      organizationId,
      barcode,
    },
    select: {
      id: true,
      deletedAt: true,
      product: {
        select: {
          deletedAt: true,
        },
      },
    },
  });

  if (!existing) {
    return barcode;
  }

  if (!existing.deletedAt && !existing.product.deletedAt) {
    return null;
  }

  // Only a deleted product still has it, which must not keep the shop from scanning the new one.
  await db.productVariant.update({
    where: {
      id: existing.id,
    },
    data: {
      barcode: null,
    },
  });

  return barcode;
}

function getVariantPriceOverride(
  pricingOverrides: ImportMasterCatalogItemInput["pricingOverrides"],
  masterVariantTemplateId?: string,
) {
  return pricingOverrides?.variantPrices?.find((price) =>
    masterVariantTemplateId ? price.masterVariantTemplateId === masterVariantTemplateId : !price.masterVariantTemplateId,
  );
}

function hasPrice(value: Prisma.Decimal.Value | null | undefined) {
  return value !== undefined && value !== null && toDecimal(value).greaterThan(0);
}

/**
 * The item with only the sizes this shop will sell. A product must never be saved at ₹0, so a size
 * without a price is left out, and an item with no price at all is refused. A size the request lists
 * without a selling price is one the shop doesn't sell ("leave the price blank"), even when the
 * catalog suggests a price for it.
 */
function keepPricedSizes(
  masterItem: ImportMasterCatalogItemRecord,
  pricingOverrides: ImportMasterCatalogItemInput["pricingOverrides"],
): ImportMasterCatalogItemRecord {
  const variantTemplates = masterItem.variantTemplates.filter((template) => {
    const override = getVariantPriceOverride(pricingOverrides, template.id);
    return hasPrice(override ? override.sellingPrice : template.defaultSellingPrice);
  });
  const isPriced =
    masterItem.variantTemplates.length > 0
      ? variantTemplates.length > 0
      : hasPrice(getVariantPriceOverride(pricingOverrides)?.sellingPrice);

  if (!isPriced) {
    throw ApiError.badRequest(`Enter the selling price for ${masterItem.canonicalName}`);
  }

  return { ...masterItem, variantTemplates };
}

async function validateIndustryCompatibility(
  organizationId: string,
  masterItem: ImportMasterCatalogItemRecord,
  input: ImportMasterCatalogItemInput,
) {
  const compatibleIndustry = await prisma.organizationIndustryConfig.findFirst({
    where: {
      organizationId,
      industryId: masterItem.industryId,
    },
    select: {
      id: true,
    },
  });

  const strictIndustryMatch = input.strictIndustryMatch ?? true;

  if (compatibleIndustry) {
    return null;
  }

  if (input.forceImport) {
    return "Industry mismatch allowed by forceImport";
  }

  if (strictIndustryMatch) {
    throw ApiError.badRequest("Master catalog item industry is not enabled for this organization");
  }

  return "Industry mismatch allowed because strictIndustryMatch is disabled";
}

async function createProductTranslations(
  db: DbClient,
  productId: string,
  masterItem: ImportMasterCatalogItemRecord,
) {
  if (masterItem.translations.length === 0) {
    return;
  }

  await db.productTranslation.createMany({
    data: masterItem.translations.map((translation) => ({
      productId,
      language: translation.language,
      name: translation.name,
      description: translation.description,
    })),
  });
}

async function createVariantTranslations(
  db: DbClient,
  variantId: string,
  translations: Array<{ language: string; name: string }>,
) {
  if (translations.length === 0) {
    return;
  }

  await db.productVariantTranslation.createMany({
    data: translations.map((translation) => ({
      variantId,
      language: translation.language as never,
      name: translation.name,
    })),
  });
}

function normalizeTemplateDefaultFlags(
  templates: ImportMasterCatalogItemRecord["variantTemplates"],
  requestedDefaultTemplateId?: string,
) {
  const preferredDefaultId =
    (requestedDefaultTemplateId && templates.some((template) => template.id === requestedDefaultTemplateId)
      ? requestedDefaultTemplateId
      : null) ??
    templates.find((template) => template.isDefault)?.id ??
    templates[0]?.id ??
    null;

  return templates.map((template) => ({
    ...template,
    isDefault: template.id === preferredDefaultId,
  }));
}

async function createImportedVariants(
  db: DbClient,
  organizationId: string,
  productId: string,
  productName: string,
  masterItem: ImportMasterCatalogItemRecord,
  primaryUnitId: string | null,
  pricingOverrides: ImportMasterCatalogItemInput["pricingOverrides"],
  defaultVariantTemplateId?: string,
) {
  if (masterItem.variantTemplates.length === 0) {
    const priceOverride = getVariantPriceOverride(pricingOverrides);
    const sku = await generateUniqueVariantSku(db, organizationId, masterItem.code);

    const variant = await db.productVariant.create({
      data: {
        organizationId,
        productId,
        name: productName,
        sku,
        barcode: null,
        attributes: undefined,
        costPrice:
          priceOverride?.costPrice !== undefined ? toDecimal(priceOverride.costPrice) : new Prisma.Decimal(0),
        sellingPrice:
          priceOverride?.sellingPrice !== undefined ? toDecimal(priceOverride.sellingPrice) : new Prisma.Decimal(0),
        mrp: priceOverride?.mrp !== undefined ? toDecimal(priceOverride.mrp) : null,
        reorderLevel: new Prisma.Decimal(0),
        minStockLevel: new Prisma.Decimal(0),
        maxStockLevel: null,
        weight: null,
        unitId: primaryUnitId,
        isDefault: true,
        isActive: true,
        imageUrl: masterItem.defaultImageUrl,
        customFields: undefined,
        metadata: undefined,
      },
    });

    await createVariantTranslations(
      db,
      variant.id,
      masterItem.translations.map((translation) => ({
        language: translation.language,
        name: translation.name,
      })),
    );

    return;
  }

  const templates = normalizeTemplateDefaultFlags(masterItem.variantTemplates, defaultVariantTemplateId);

  for (const template of templates) {
    const priceOverride = getVariantPriceOverride(pricingOverrides, template.id);
    const templateUnit = await resolveUnitByCode(db, organizationId, template.unitCode ?? masterItem.defaultUnitCode);
    const skuBase = [masterItem.code, template.skuSuffix ?? template.code]
      .filter(Boolean)
      .map((part) => String(part).trim().toUpperCase())
      .join("-");
    const sku = await generateUniqueVariantSku(db, organizationId, skuBase);
    const barcode = await resolveAvailableBarcode(db, organizationId, template.barcode);

    const variant = await db.productVariant.create({
      data: {
        organizationId,
        productId,
        name: template.name,
        sku,
        barcode,
        attributes: toNullableJsonValue(template.attributes),
        costPrice:
          priceOverride?.costPrice !== undefined
            ? toDecimal(priceOverride.costPrice)
            : template.defaultCostPrice ?? new Prisma.Decimal(0),
        sellingPrice:
          priceOverride?.sellingPrice !== undefined
            ? toDecimal(priceOverride.sellingPrice)
            : template.defaultSellingPrice ?? new Prisma.Decimal(0),
        mrp: priceOverride?.mrp !== undefined ? toDecimal(priceOverride.mrp) : template.defaultMrp,
        reorderLevel: template.reorderLevel,
        minStockLevel: template.minStockLevel,
        maxStockLevel: template.maxStockLevel,
        weight: template.weight,
        unitId: templateUnit?.id ?? primaryUnitId,
        isDefault: template.isDefault,
        isActive: template.isActive,
        imageUrl: getMasterPhotoUrl(template.metadata) ?? masterItem.defaultImageUrl,
        customFields: undefined,
        metadata: toNullableJsonValue({
          masterCatalogVariantTemplateId: template.id,
        }),
      },
    });

    await createVariantTranslations(
      db,
      variant.id,
      template.translations.map((translation) => ({
        language: translation.language,
        name: translation.name,
      })),
    );
  }
}

export async function importMasterCatalogItem(
  masterItemId: string,
  actorUserId: string,
  activeOrganizationId: string,
  input: ImportMasterCatalogItemInput,
  localeContext: LocaleContext,
) {
  const organizationId = await resolveImportOrganizationId(activeOrganizationId, input.organizationId);
  await assertOrganizationExists(prisma, organizationId);

  if (input.existingCategoryId) {
    await assertCategoryInOrg(prisma, organizationId, input.existingCategoryId);
  }

  const masterItem = await getImportMasterCatalogItem(masterItemId);
  const industryWarning = await validateIndustryCompatibility(organizationId, masterItem, input);

  if (
    input.defaultVariantTemplateId &&
    !masterItem.variantTemplates.some((template) => template.id === input.defaultVariantTemplateId)
  ) {
    throw ApiError.badRequest("defaultVariantTemplateId does not belong to this master catalog item");
  }

  const existingProduct = await prisma.product.findFirst({
    where: {
      organizationId,
      masterCatalogItemId: masterItemId,
      deletedAt: null,
    },
    select: {
      id: true,
    },
  });

  if (existingProduct && !input.allowDuplicate) {
    await createAuditLog(prisma, {
      organizationId,
      actorUserId,
      action: AuditAction.CREATE,
      entityType: "MasterCatalogItemImport",
      entityId: masterItemId,
      meta: {
        returnedExistingProductId: existingProduct.id,
        industryWarning,
      },
    });

    return {
      alreadyExisted: true,
      warning: industryWarning,
      product: await getProductById(organizationId, existingProduct.id, localeContext),
    };
  }

  const pricedItem = keepPricedSizes(masterItem, input.pricingOverrides);

  const product = await prisma.$transaction(
    async (tx) => {
    const categoryId = await ensureImportCategory(tx, organizationId, input, masterItem);
    const primaryUnit = await resolveUnitByCode(tx, organizationId, masterItem.defaultUnitCode);
    const brandId = await resolveBrandId(tx, organizationId, masterItem.defaultBrandName);
    const taxRateId = await resolveTaxRateId(tx, organizationId, masterItem.defaultTaxCode);
    const productName = input.namingOverrides?.canonicalName?.trim() || masterItem.canonicalName;
    // A name the shop typed itself must show in every language: the catalog's translations are what
    // people actually see, so copying them unchanged would hide the shop's own name.
    const namedItem =
      productName === masterItem.canonicalName
        ? pricedItem
        : {
            ...pricedItem,
            translations: masterItem.translations.map((translation) => ({ ...translation, name: productName })),
          };
    const slug = await generateUniqueProductSlug(tx, organizationId, productName);
    const productType =
      masterItem.variantTemplates.length > 0 || masterItem.hasVariants ? ProductType.VARIABLE : masterItem.productType;

    const createdProduct = await tx.product.create({
      data: {
        organizationId,
        categoryId,
        brandId,
        taxRateId,
        industryId: masterItem.industryId,
        masterCatalogItemId: masterItem.id,
        name: productName,
        slug,
        description: masterItem.canonicalDescription,
        productType,
        sourceType: ProductSourceType.MASTER_TEMPLATE,
        status: ProductStatus.ACTIVE,
        hasVariants: masterItem.variantTemplates.length > 0 || masterItem.hasVariants,
        trackInventory: masterItem.trackInventory,
        allowBackorder: masterItem.allowBackorder,
        allowNegativeStock: masterItem.allowNegativeStock,
        shopOnly: notSoldOnline(productName) !== null,
        foodType: getMasterFoodType(masterItem.metadata),
        trackMethod: masterItem.defaultTrackMethod,
        primaryUnitId: primaryUnit?.id ?? null,
        imageUrl: masterItem.defaultImageUrl,
        morePhotos: photoLinks(masterItem.morePhotos),
        tags: toNullableJsonValue(masterItem.tags),
        customFields: toNullableJsonValue(masterItem.customFieldsTemplate),
        metadata: toNullableJsonValue({
          importedFromMasterCatalog: true,
          masterCatalogItemId: masterItem.id,
          industryWarning,
        }),
        createdById: actorUserId,
        updatedById: actorUserId,
      },
    });

    await createProductTranslations(tx, createdProduct.id, namedItem);
    await createImportedVariants(
      tx,
      organizationId,
      createdProduct.id,
      productName,
      namedItem,
      primaryUnit?.id ?? null,
      input.pricingOverrides,
      input.defaultVariantTemplateId,
    );

      return createdProduct;
    },
    {
      // Imports with several variant templates issue many sequential queries
      // (unit/brand/tax lookups, unique SKU/slug checks, per-variant + per-translation
      // inserts). Prisma's default interactive transaction timeout is 5s, which was
      // regularly exceeded (and the whole import failed) once an item had more than a
      // couple of variant templates. Give it more headroom.
      timeout: 20000,
      maxWait: 10000,
    },
  );

  await createAuditLog(prisma, {
    organizationId,
    actorUserId,
    action: AuditAction.CREATE,
    entityType: "MasterCatalogItemImport",
    entityId: masterItemId,
    meta: {
      importedProductId: product.id,
      categoryMode: input.categoryMode,
      forceImport: input.forceImport ?? false,
      industryWarning,
    },
  });

  return {
    alreadyExisted: false,
    warning: industryWarning,
    product: await getProductById(organizationId, product.id, localeContext),
  };
}

export async function importManyMasterCatalogItems(
  actorUserId: string,
  activeOrganizationId: string,
  input: {
    organizationId?: string;
    categoryMode: "AUTO_CREATE" | "USE_EXISTING";
    existingCategoryId?: string;
    allowDuplicate?: boolean;
    strictIndustryMatch?: boolean;
    forceImport?: boolean;
    items: Array<{
      masterItemId: string;
      defaultVariantTemplateId?: string;
      pricingOverrides?: ImportMasterCatalogItemInput["pricingOverrides"];
      namingOverrides?: ImportMasterCatalogItemInput["namingOverrides"];
    }>;
  },
  localeContext: LocaleContext,
) {
  const results = [];
  const failed: Array<{ masterItemId: string; reason: string }> = [];
  let firstError: unknown;

  for (const item of input.items) {
    let result: Awaited<ReturnType<typeof importMasterCatalogItem>>;

    try {
      result = await importMasterCatalogItem(
        item.masterItemId,
        actorUserId,
        activeOrganizationId,
        {
          organizationId: input.organizationId,
          categoryMode: input.categoryMode,
          existingCategoryId: input.existingCategoryId,
          allowDuplicate: input.allowDuplicate,
          strictIndustryMatch: input.strictIndustryMatch,
          forceImport: input.forceImport,
          defaultVariantTemplateId: item.defaultVariantTemplateId,
          pricingOverrides: item.pricingOverrides,
          namingOverrides: item.namingOverrides,
        },
        localeContext,
      );
    } catch (error) {
      firstError ??= error;
      failed.push({
        masterItemId: item.masterItemId,
        reason: error instanceof ApiError ? error.message : "Could not add this product. Please try again.",
      });

      if (!(error instanceof ApiError)) {
        console.error(`[master-catalog] Import of ${item.masterItemId} failed`, error);
      }

      continue;
    }

    results.push({
      masterItemId: item.masterItemId,
      ...result,
    });
  }

  // Nothing was saved, so an error response hides nothing.
  if (results.length === 0) {
    throw firstError;
  }

  // Each item is saved on its own: say what was added even when others failed.
  return {
    items: results,
    ...(failed.length > 0 ? { failed } : {}),
  };
}
