import {
  AuditAction,
  LanguageCode,
  Prisma,
  ProductType,
  TrackMethod,
} from "@prisma/client";

import { prisma } from "../../config/prisma";
import { ApiError } from "../../utils/ApiError";
import { toDecimal } from "../../utils/decimal";
import type { LocaleContext } from "../../utils/localization";
import { serializeLocalizedEntity } from "../../utils/localization";
import {
  buildMasterItemSearchText,
  getMasterPhotoUrl,
  photoLinks,
  normalizeMasterCatalogAliasValues,
  parseJsonColumn,
  masterItemSearchRank,
  readMasterBrand,
  sizeSpellings,
  splitMasterCatalogQuery,
} from "../../utils/masterCatalog";
import { buildPagination, getPagination } from "../../utils/pagination";
import { slugify } from "../../utils/slug";
import { mergeTranslationsForUpdate, upsertTranslations } from "../../utils/translations";
import { toNullableJsonValue } from "../../utils/json";
import type { DbClient } from "../../types/prisma";
import { enrichWithAutoTranslations } from "../../utils/autoTranslate";
import { createAuditLog } from "../audit/audit.service";
import { collectBarcodes, loadShopVariants, matchMasterItemToShop, type ShopVariantRow } from "./master-catalog.shop-products";

/** Who is looking at the catalog: decides what "in my shop" means and whether switched-off rows show. */
export interface MasterCatalogViewer {
  organizationId: string | null;
  isPlatformAdmin: boolean;
}

interface NameDescriptionTranslationInput {
  language: LanguageCode;
  name: string;
  description?: string;
}

interface MasterItemTranslationInput extends NameDescriptionTranslationInput {
  shortName?: string;
}

interface MasterItemAliasInput {
  language: LanguageCode;
  value: string;
}

interface MasterVariantTranslationInput {
  language: LanguageCode;
  name: string;
}

interface MasterVariantTemplateInput {
  code: string;
  name: string;
  skuSuffix?: string;
  barcode?: string;
  attributes?: unknown;
  defaultCostPrice?: Prisma.Decimal.Value;
  defaultSellingPrice?: Prisma.Decimal.Value;
  defaultMrp?: Prisma.Decimal.Value;
  reorderLevel?: Prisma.Decimal.Value;
  minStockLevel?: Prisma.Decimal.Value;
  maxStockLevel?: Prisma.Decimal.Value;
  weight?: Prisma.Decimal.Value;
  unitCode?: string;
  isDefault?: boolean;
  isActive?: boolean;
  sortOrder?: number;
  metadata?: unknown;
  translations?: MasterVariantTranslationInput[];
}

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
} satisfies Prisma.MasterCatalogCategoryInclude;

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
} satisfies Prisma.MasterCatalogItemInclude;

type MasterCatalogCategoryRecord = Prisma.MasterCatalogCategoryGetPayload<{
  include: typeof masterCatalogCategoryInclude;
}>;

type MasterCatalogItemRecord = Prisma.MasterCatalogItemGetPayload<{
  include: typeof masterCatalogItemInclude;
}>;

function getMasterCategoryCanonicalFields(category: {
  code: string;
  translations: Array<{ language: LanguageCode; name: string; description: string | null }>;
}) {
  const englishTranslation = category.translations.find((translation) => translation.language === LanguageCode.EN);
  const fallbackTranslation = englishTranslation ?? category.translations[0];

  return {
    name: fallbackTranslation?.name ?? category.code,
    description: fallbackTranslation?.description ?? null,
  };
}

export function serializeMasterCatalogCategory(
  category: MasterCatalogCategoryRecord | (MasterCatalogCategoryRecord["children"][number] & { children?: unknown[] }),
  localeContext: LocaleContext,
): Record<string, unknown> {
  const canonicalFields = getMasterCategoryCanonicalFields(category);
  const localized = serializeLocalizedEntity(
    {
      ...category,
      name: canonicalFields.name,
      description: canonicalFields.description,
    },
    localeContext,
  );

  return {
    ...localized,
    parent:
      "parent" in category && category.parent
        ? serializeLocalizedEntity(
            {
              ...category.parent,
              ...getMasterCategoryCanonicalFields(category.parent),
            },
            localeContext,
          )
        : null,
    children:
      "children" in category && Array.isArray(category.children)
        ? category.children.map((child) => serializeMasterCatalogCategory(child as MasterCatalogCategoryRecord, localeContext))
        : [],
  };
}

function serializeMasterCatalogVariantTemplate(
  variantTemplate: MasterCatalogItemRecord["variantTemplates"][number],
  localeContext: LocaleContext,
) {
  return {
    ...serializeLocalizedEntity(variantTemplate, localeContext),
    attributes: parseJsonColumn(variantTemplate.attributes),
    metadata: parseJsonColumn(variantTemplate.metadata),
    imageUrl: getMasterPhotoUrl(variantTemplate.metadata),
  };
}

export function serializeMasterCatalogItem(
  item: MasterCatalogItemRecord,
  localeContext: LocaleContext,
  options?: {
    viewer: MasterCatalogViewer;
    organizationIndustryIds: Set<string>;
    shopVariants: ShopVariantRow[];
  },
): Record<string, unknown> {
  const localized = serializeLocalizedEntity(
    {
      ...item,
      name: item.canonicalName,
      description: item.canonicalDescription,
    },
    localeContext,
    {
      getName: (translation) => (translation as MasterCatalogItemRecord["translations"][number]).name,
      getDescription: (translation) =>
        (translation as MasterCatalogItemRecord["translations"][number]).description,
    },
  );

  const match = matchMasterItemToShop(item, options?.shopVariants ?? []);
  const importable =
    Boolean(options?.viewer.organizationId) &&
    item.isActive &&
    Boolean(options?.organizationIndustryIds.has(item.industryId));
  // Only NearCart's own catalog editor needs switched-off sizes: a shop can't add them.
  const variantTemplates =
    options && !options.viewer.isPlatformAdmin
      ? item.variantTemplates.filter((variantTemplate) => variantTemplate.isActive)
      : item.variantTemplates;

  return {
    ...localized,
    tags: parseJsonColumn(item.tags),
    customFieldsTemplate: parseJsonColumn(item.customFieldsTemplate),
    metadata: parseJsonColumn(item.metadata),
    morePhotos: photoLinks(item.morePhotos),
    category: item.category ? serializeMasterCatalogCategory(item.category as MasterCatalogCategoryRecord, localeContext) : null,
    variantTemplates: variantTemplates.map((variantTemplate) =>
      serializeMasterCatalogVariantTemplate(variantTemplate, localeContext),
    ),
    alreadyImportedProductId: match.product?.productId ?? null,
    inShop: match.inShop,
    importable,
  };
}

async function serializeItemsForViewer(
  items: MasterCatalogItemRecord[],
  localeContext: LocaleContext,
  viewer: MasterCatalogViewer,
  extraBarcodes: string[] = [],
) {
  const [organizationIndustryIds, shopVariants] = await Promise.all([
    getOrganizationIndustryIds(viewer.organizationId),
    viewer.organizationId
      ? loadShopVariants(
          prisma,
          viewer.organizationId,
          items.map((item) => item.id),
          [...collectBarcodes(items), ...extraBarcodes],
        )
      : [],
  ]);

  return {
    shopVariants,
    organizationIndustryIds,
    items: items.map((item) =>
      serializeMasterCatalogItem(item, localeContext, { viewer, organizationIndustryIds, shopVariants }),
    ),
  };
}

async function getOrganizationIndustryIds(organizationId: string | null | undefined) {
  if (!organizationId) {
    return new Set<string>();
  }

  const configs = await prisma.organizationIndustryConfig.findMany({
    where: {
      organizationId,
    },
    select: {
      industryId: true,
    },
  });

  return new Set(configs.map((config) => config.industryId));
}

async function getMasterCatalogCategoryRecordById(categoryId: string) {
  const category = await prisma.masterCatalogCategory.findUnique({
    where: {
      id: categoryId,
    },
    include: masterCatalogCategoryInclude,
  });

  if (!category) {
    throw ApiError.notFound("Master catalog category not found");
  }

  return category;
}

async function getMasterCatalogItemRecordById(itemId: string) {
  const item = await prisma.masterCatalogItem.findUnique({
    where: {
      id: itemId,
    },
    include: masterCatalogItemInclude,
  });

  if (!item) {
    throw ApiError.notFound("Master catalog item not found");
  }

  return item;
}

async function rebuildMasterItemSearchText(db: DbClient, masterItemId: string) {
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

  const searchText = buildMasterItemSearchText({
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

async function upsertMasterCategoryTranslations(
  db: DbClient,
  masterCategoryId: string,
  translations: NameDescriptionTranslationInput[],
) {
  await upsertTranslations({
    entries: translations,
    listExisting: () =>
      db.masterCatalogCategoryTranslation.findMany({
        where: {
          masterCategoryId,
        },
        select: {
          id: true,
          language: true,
        },
      }),
    create: (translation) =>
      db.masterCatalogCategoryTranslation.create({
        data: {
          masterCategoryId,
          language: translation.language,
          name: translation.name.trim(),
          description: translation.description?.trim() ?? null,
        },
      }),
    update: (existing, translation) =>
      db.masterCatalogCategoryTranslation.update({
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

async function upsertMasterItemTranslations(
  db: DbClient,
  masterItemId: string,
  translations: MasterItemTranslationInput[],
) {
  await upsertTranslations({
    entries: translations,
    listExisting: () =>
      db.masterCatalogItemTranslation.findMany({
        where: {
          masterItemId,
        },
        select: {
          id: true,
          language: true,
        },
      }),
    create: (translation) =>
      db.masterCatalogItemTranslation.create({
        data: {
          masterItemId,
          language: translation.language,
          name: translation.name.trim(),
          shortName: translation.shortName?.trim() ?? null,
          description: translation.description?.trim() ?? null,
        },
      }),
    update: (existing, translation) =>
      db.masterCatalogItemTranslation.update({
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

async function replaceMasterItemAliases(
  db: DbClient,
  masterItemId: string,
  aliases: MasterItemAliasInput[],
) {
  const normalizedAliases = normalizeMasterCatalogAliasValues(
    aliases.map((alias) => ({
      language: alias.language,
      value: alias.value.trim(),
    })),
  );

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

async function upsertMasterVariantTranslations(
  db: DbClient,
  masterVariantTemplateId: string,
  translations: MasterVariantTranslationInput[],
) {
  await upsertTranslations({
    entries: translations,
    listExisting: () =>
      db.masterCatalogVariantTranslation.findMany({
        where: {
          masterVariantTemplateId,
        },
        select: {
          id: true,
          language: true,
        },
      }),
    create: (translation) =>
      db.masterCatalogVariantTranslation.create({
        data: {
          masterVariantTemplateId,
          language: translation.language,
          name: translation.name.trim(),
        },
      }),
    update: (existing, translation) =>
      db.masterCatalogVariantTranslation.update({
        where: {
          id: existing.id,
        },
        data: {
          name: translation.name.trim(),
        },
      }),
  });
}

async function normalizeMasterVariantDefaults(
  db: DbClient,
  masterItemId: string,
  preferredDefaultCode?: string,
) {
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

  const preferredTemplate =
    (preferredDefaultCode ? templates.find((template) => template.code === preferredDefaultCode) : null) ??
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
async function enrichVariantTemplateTranslations(
  templates: MasterVariantTemplateInput[],
): Promise<MasterVariantTemplateInput[]> {
  return Promise.all(
    templates.map(async (template) => ({
      ...template,
      translations: await enrichWithAutoTranslations<MasterVariantTranslationInput>({
        baseName: template.name,
        existingTranslations: template.translations,
      }),
    })),
  );
}

async function upsertMasterVariantTemplates(
  db: DbClient,
  masterItemId: string,
  templates: MasterVariantTemplateInput[],
) {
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
          attributes: toNullableJsonValue(template.attributes),
          defaultCostPrice:
            template.defaultCostPrice !== undefined ? toDecimal(template.defaultCostPrice) : undefined,
          defaultSellingPrice:
            template.defaultSellingPrice !== undefined ? toDecimal(template.defaultSellingPrice) : undefined,
          defaultMrp: template.defaultMrp !== undefined ? toDecimal(template.defaultMrp) : undefined,
          reorderLevel:
            template.reorderLevel !== undefined ? toDecimal(template.reorderLevel) : undefined,
          minStockLevel:
            template.minStockLevel !== undefined ? toDecimal(template.minStockLevel) : undefined,
          maxStockLevel:
            template.maxStockLevel !== undefined ? toDecimal(template.maxStockLevel) : undefined,
          weight: template.weight !== undefined ? toDecimal(template.weight) : undefined,
          unitCode: template.unitCode?.trim() ?? null,
          isActive: template.isActive ?? true,
          sortOrder: template.sortOrder ?? 0,
          metadata: toNullableJsonValue(template.metadata),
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
        attributes: toNullableJsonValue(template.attributes),
        defaultCostPrice:
          template.defaultCostPrice !== undefined ? toDecimal(template.defaultCostPrice) : null,
        defaultSellingPrice:
          template.defaultSellingPrice !== undefined ? toDecimal(template.defaultSellingPrice) : null,
        defaultMrp: template.defaultMrp !== undefined ? toDecimal(template.defaultMrp) : null,
        reorderLevel:
          template.reorderLevel !== undefined ? toDecimal(template.reorderLevel) : new Prisma.Decimal(0),
        minStockLevel:
          template.minStockLevel !== undefined ? toDecimal(template.minStockLevel) : new Prisma.Decimal(0),
        maxStockLevel: template.maxStockLevel !== undefined ? toDecimal(template.maxStockLevel) : null,
        weight: template.weight !== undefined ? toDecimal(template.weight) : null,
        unitCode: template.unitCode?.trim() ?? null,
        isDefault: template.isDefault ?? false,
        isActive: template.isActive ?? true,
        sortOrder: template.sortOrder ?? 0,
        metadata: toNullableJsonValue(template.metadata),
      },
    });

    await upsertMasterVariantTranslations(db, created.id, translations);
  }

  await normalizeMasterVariantDefaults(db, masterItemId, preferredDefaultCode);
}

export async function getMasterCatalogCategories(
  query: {
    industryId: string;
    parentId?: string;
    search?: string;
    page: number;
    limit: number;
  },
  localeContext: LocaleContext,
) {
  const { page, limit, skip } = getPagination(query.page, query.limit);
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

  const [items, totalItems] = await prisma.$transaction([
    prisma.masterCatalogCategory.findMany({
      where,
      include: masterCatalogCategoryInclude,
      orderBy: [{ sortOrder: "asc" }, { code: "asc" }],
      skip,
      take: limit,
    }),
    prisma.masterCatalogCategory.count({ where }),
  ]);

  return {
    items: items.map((item) => serializeMasterCatalogCategory(item, localeContext)),
    pagination: buildPagination(page, limit, totalItems),
  };
}

export async function getMasterCatalogCategoryTree(
  query: {
    industryId: string;
    activeOnly?: boolean;
  },
  localeContext: LocaleContext,
) {
  const [allCategories, itemCounts] = await Promise.all([
    prisma.masterCatalogCategory.findMany({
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
    prisma.masterCatalogItem.groupBy({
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
  const pathToRoot = (categoryId: string) => {
    const path: typeof allCategories = [];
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
  const itemCountById = new Map<string, number>();

  for (const row of itemCounts) {
    for (const category of row.masterCategoryId ? pathToRoot(row.masterCategoryId) : []) {
      itemCountById.set(category.id, (itemCountById.get(category.id) ?? 0) + row._count._all);
    }
  }

  const localizedCategories = categories.map((category) =>
    serializeLocalizedEntity(
      {
        ...category,
        ...getMasterCategoryCanonicalFields(category),
      },
      localeContext,
    ),
  );

  const map = new Map(
    localizedCategories.map((category) => [
      category.id,
      {
        ...category,
        metadata: parseJsonColumn(category.metadata),
        itemCount: itemCountById.get(category.id) ?? 0,
        children: [] as Array<Record<string, unknown>>,
      },
    ]),
  );
  const roots: Array<Record<string, unknown>> = [];

  for (const category of categories) {
    const current = map.get(category.id)!;

    if (category.parentId && map.has(category.parentId)) {
      map.get(category.parentId)!.children.push(current);
      continue;
    }

    roots.push(current);
  }

  return roots;
}

export async function createMasterCatalogCategory(
  actorUserId: string,
  input: {
    industryId: string;
    parentId?: string;
    code: string;
    slug?: string;
    sortOrder?: number;
    iconKey?: string;
    imageUrl?: string;
    isActive?: boolean;
    metadata?: unknown;
    translations: NameDescriptionTranslationInput[];
  },
  localeContext: LocaleContext,
) {
  const category = await prisma.$transaction(async (tx) => {
    const created = await tx.masterCatalogCategory.create({
      data: {
        industryId: input.industryId,
        parentId: input.parentId ?? null,
        code: slugify(input.code).replace(/-/g, "_"),
        slug: slugify(input.slug ?? input.code),
        sortOrder: input.sortOrder ?? 0,
        iconKey: input.iconKey?.trim() ?? null,
        imageUrl: input.imageUrl?.trim() ?? null,
        isActive: input.isActive ?? true,
        metadata: toNullableJsonValue(input.metadata),
      },
    });

    await upsertMasterCategoryTranslations(tx, created.id, input.translations);
    return created;
  });

  const record = await getMasterCatalogCategoryRecordById(category.id);

  await createAuditLog(prisma, {
    actorUserId,
    action: AuditAction.CREATE,
    entityType: "MasterCatalogCategory",
    entityId: category.id,
    after: record,
  });

  return serializeMasterCatalogCategory(record, localeContext);
}

export async function updateMasterCatalogCategory(
  categoryId: string,
  actorUserId: string,
  input: Partial<{
    industryId: string;
    parentId: string;
    code: string;
    slug: string;
    sortOrder: number;
    iconKey: string;
    imageUrl: string;
    isActive: boolean;
    metadata: unknown;
    translations: NameDescriptionTranslationInput[];
  }>,
  localeContext: LocaleContext,
) {
  const existing = await getMasterCatalogCategoryRecordById(categoryId);

  await prisma.$transaction(async (tx) => {
    await tx.masterCatalogCategory.update({
      where: {
        id: categoryId,
      },
      data: {
        ...(input.industryId !== undefined ? { industryId: input.industryId } : {}),
        ...(input.parentId !== undefined ? { parentId: input.parentId || null } : {}),
        ...(input.code ? { code: slugify(input.code).replace(/-/g, "_") } : {}),
        ...(input.slug ? { slug: slugify(input.slug) } : {}),
        ...(input.sortOrder !== undefined ? { sortOrder: input.sortOrder } : {}),
        ...(input.iconKey !== undefined ? { iconKey: input.iconKey || null } : {}),
        ...(input.imageUrl !== undefined ? { imageUrl: input.imageUrl || null } : {}),
        ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
        ...(input.metadata !== undefined ? { metadata: toNullableJsonValue(input.metadata) } : {}),
      },
    });

    await upsertMasterCategoryTranslations(tx, categoryId, input.translations ?? []);
  });

  const updated = await getMasterCatalogCategoryRecordById(categoryId);

  await createAuditLog(prisma, {
    actorUserId,
    action: AuditAction.UPDATE,
    entityType: "MasterCatalogCategory",
    entityId: categoryId,
    before: existing,
    after: updated,
  });

  return serializeMasterCatalogCategory(updated, localeContext);
}

/** Items of a category and of everything below it. */
function inCategoryWhere(categoryId: string): Prisma.MasterCatalogItemWhereInput {
  return {
    OR: [
      { masterCategoryId: categoryId },
      { category: { parentId: categoryId } },
      { category: { parent: { parentId: categoryId } } },
    ],
  };
}

/** One typed word: in the item's names, brand or barcode, or in the name of one of its sizes. */
function searchWordWhere(word: string): Prisma.MasterCatalogItemWhereInput {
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
      ...sizeSpellings(word).map((spelling) => ({
        variantTemplates: { some: { isActive: true, name: { contains: spelling } } },
      })),
    ],
  };
}

/** Best match first. SQLite can't rank these, so the matches are ranked here before any item is read. */
async function rankMasterItems(where: Prisma.MasterCatalogItemWhereInput, words: string[]): Promise<string[]> {
  const matches = await prisma.masterCatalogItem.findMany({
    where,
    select: { id: true, canonicalName: true, searchText: true },
    orderBy: [{ canonicalName: "asc" }, { id: "asc" }],
  });
  return matches
    .map((item) => ({ id: item.id, rank: masterItemSearchRank(item, words) }))
    .sort((a, b) => a.rank - b.rank)
    .map((item) => item.id);
}

/**
 * What a shop could add for each of these searches: the best catalog items of its kind of shop, or
 * of any kind when it never said what it is.
 * A search it already sells something for is left out, and so is one the catalog doesn't know.
 */
export async function findMasterItemsToAdd(organizationId: string, searches: string[], localeContext: LocaleContext, itemsPerSearch: number) {
  const industryIds = [...(await getOrganizationIndustryIds(organizationId))];
  const ofItsKind = industryIds.length > 0 ? { industryId: { in: industryIds } } : {};
  const matches = await Promise.all(
    searches.map(async (search) => {
      const words = splitMasterCatalogQuery(search);
      if (words.length === 0) return [];
      return (await rankMasterItems({ ...ofItsKind, isActive: true, AND: words.map(searchWordWhere) }, words)).slice(0, itemsPerSearch);
    }),
  );

  const records = await prisma.masterCatalogItem.findMany({ where: { id: { in: matches.flat() } }, include: masterCatalogItemInclude });
  const { items } = await serializeItemsForViewer(records, localeContext, { organizationId, isPlatformAdmin: false });
  const byId = new Map(
    records.map((record, index) => [
      record.id,
      {
        id: record.id,
        industryId: record.industryId,
        name: String(items[index]!.displayName ?? record.canonicalName),
        imageUrl: record.defaultImageUrl,
        inShop: items[index]!.inShop !== null,
      },
    ]),
  );

  return matches.map((ids) => {
    const found = ids.flatMap((id) => byId.get(id) ?? []);
    return found.some((item) => item.inShop) ? [] : found.map(({ inShop: _, ...item }) => item);
  });
}

export async function getMasterCatalogItems(
  query: {
    industryId: string;
    categoryId?: string;
    q?: string;
    brand?: string;
    hasVariants?: boolean;
    isActive?: boolean;
    page: number;
    limit: number;
  },
  localeContext: LocaleContext,
  viewer: MasterCatalogViewer,
) {
  const { page, limit, skip } = getPagination(query.page, query.limit);
  const words = splitMasterCatalogQuery(query.q);
  // A shop can't add a switched-off item, so it only sees one when it asks for them.
  const isActive = query.isActive ?? (viewer.isPlatformAdmin ? undefined : true);
  const where: Prisma.MasterCatalogItemWhereInput = {
    industryId: query.industryId,
    ...(query.brand ? { defaultBrandName: query.brand } : {}),
    ...(query.hasVariants !== undefined ? { hasVariants: query.hasVariants } : {}),
    ...(isActive !== undefined ? { isActive } : {}),
    AND: [
      ...(query.categoryId ? [inCategoryWhere(query.categoryId)] : []),
      ...words.map(searchWordWhere),
    ],
  };

  const orderBy = [{ canonicalName: "asc" as const }, { id: "asc" as const }];

  if (words.length > 0) {
    const matches = await rankMasterItems(where, words);
    const pageIds = matches.slice(skip, skip + limit);
    const byId = new Map(
      (await prisma.masterCatalogItem.findMany({ where: { id: { in: pageIds } }, include: masterCatalogItemInclude })).map((item) => [item.id, item]),
    );
    const items = pageIds.flatMap((id) => byId.get(id) ?? []);

    return {
      items: (await serializeItemsForViewer(items, localeContext, viewer)).items,
      pagination: buildPagination(page, limit, matches.length),
    };
  }

  const [items, totalItems] = await Promise.all([
    prisma.masterCatalogItem.findMany({
      where,
      include: masterCatalogItemInclude,
      orderBy,
      skip,
      take: limit,
    }),
    prisma.masterCatalogItem.count({ where }),
  ]);

  return {
    items: (await serializeItemsForViewer(items, localeContext, viewer)).items,
    pagination: buildPagination(page, limit, totalItems),
  };
}

export async function getMasterCatalogBrands(
  query: {
    industryId: string;
    categoryId?: string;
    q?: string;
  },
  localeContext: LocaleContext,
) {
  const rows = await prisma.$queryRawUnsafe<Array<{ name: string; itemCount: number | bigint; brand: unknown }>>(
    `SELECT i."defaultBrandName" AS "name", COUNT(*) AS "itemCount",
            MAX(CASE WHEN json_valid(i."metadata") THEN json_extract(i."metadata", '$.brand') END) AS "brand"
     FROM "MasterCatalogItem" i
     WHERE i."industryId" = ? AND i."isActive" = 1 AND TRIM(COALESCE(i."defaultBrandName", '')) <> ''
     ${
       query.categoryId
         ? `AND i."masterCategoryId" IN (
              SELECT c."id" FROM "MasterCatalogCategory" c LEFT JOIN "MasterCatalogCategory" parent ON parent."id" = c."parentId"
              WHERE ? IN (c."id", c."parentId", parent."parentId"))`
         : ""
     }
     GROUP BY i."defaultBrandName"
     ORDER BY "itemCount" DESC, i."defaultBrandName" COLLATE NOCASE ASC`,
    query.industryId,
    ...(query.categoryId ? [query.categoryId] : []),
  );
  const words = splitMasterCatalogQuery(query.q).map((word) => word.replace(/['’‘`]/g, ""));

  return {
    items: rows
      .map((row) => ({ name: row.name, itemCount: Number(row.itemCount), ...readMasterBrand(row.brand) }))
      .filter((brand) => {
        const text = [brand.name, ...Object.values(brand.names)].join(" ").toLowerCase().replace(/['’‘`]/g, "");
        return words.every((word) => text.includes(word));
      })
      .map((brand) => ({
        name: brand.name,
        displayName:
          localeContext.fallbackLanguages.map((language) => brand.names[language]).find(Boolean) ?? brand.name,
        logoUrl: brand.logoUrl,
        itemCount: brand.itemCount,
      })),
  };
}

/** The same code as different scanners read it: a 12-digit US code is a 13-digit one without its first 0. */
function barcodeSpellings(code: string) {
  return [code, ...(/^\d{12}$/.test(code) ? [`0${code}`] : []), ...(/^0\d{12}$/.test(code) ? [code.slice(1)] : [])];
}

export async function getMasterCatalogItemByBarcode(
  code: string,
  localeContext: LocaleContext,
  viewer: MasterCatalogViewer,
) {
  const barcodes = barcodeSpellings(code);
  const records = await prisma.masterCatalogItem.findMany({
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
  const { items, shopVariants, organizationIndustryIds } = await serializeItemsForViewer(
    records,
    localeContext,
    viewer,
    barcodes,
  );
  // The same goods can be listed under two kinds of shop: prefer the one for this shop.
  const index = Math.max(0, records.findIndex((record) => organizationIndustryIds.has(record.industryId)));
  const record = records[index];
  const template = record?.variantTemplates.find(
    (candidate) => candidate.isActive && candidate.barcode !== null && barcodes.includes(candidate.barcode),
  );
  const shopVariant =
    shopVariants.find((row) => row.barcode !== null && barcodes.includes(row.barcode)) ??
    (record && template ? matchMasterItemToShop(record, shopVariants).variantByTemplateId.get(template.id) : undefined);

  return {
    item: items[index] ?? null,
    variantTemplateId: template?.id ?? null,
    shopVariant: shopVariant?.variantId
      ? {
          productId: shopVariant.productId,
          variantId: shopVariant.variantId,
          name:
            shopVariant.hasVariants && shopVariant.variantName && shopVariant.variantName !== shopVariant.productName
              ? `${shopVariant.productName} (${shopVariant.variantName})`
              : shopVariant.productName,
        }
      : null,
  };
}

export async function getMasterCatalogItemById(
  itemId: string,
  localeContext: LocaleContext,
  viewer: MasterCatalogViewer,
) {
  const item = await getMasterCatalogItemRecordById(itemId);

  return (await serializeItemsForViewer([item], localeContext, viewer)).items[0]!;
}

export async function createMasterCatalogItem(
  actorUserId: string,
  input: {
    industryId: string;
    masterCategoryId?: string;
    code: string;
    slug?: string;
    canonicalName: string;
    canonicalDescription?: string;
    productType: ProductType;
    defaultTrackMethod: TrackMethod;
    defaultUnitCode?: string;
    defaultBrandName?: string;
    defaultTaxCode?: string;
    hasVariants?: boolean;
    trackInventory?: boolean;
    allowBackorder?: boolean;
    allowNegativeStock?: boolean;
    defaultImageUrl?: string | null;
    morePhotos?: string[];
    tags?: unknown;
    customFieldsTemplate?: unknown;
    metadata?: unknown;
    isActive?: boolean;
    translations?: MasterItemTranslationInput[];
    aliases?: MasterItemAliasInput[];
    variantTemplates?: MasterVariantTemplateInput[];
  },
  localeContext: LocaleContext,
) {
  const translations = await enrichWithAutoTranslations<MasterItemTranslationInput>({
    baseName: input.canonicalName,
    baseDescription: input.canonicalDescription,
    existingTranslations: input.translations,
  });
  const variantTemplates = await enrichVariantTemplateTranslations(input.variantTemplates ?? []);

  const item = await prisma.$transaction(
    async (tx) => {
      const created = await tx.masterCatalogItem.create({
        data: {
          industryId: input.industryId,
          masterCategoryId: input.masterCategoryId ?? null,
          code: slugify(input.code).replace(/-/g, "_"),
          slug: slugify(input.slug ?? input.code),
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
          morePhotos: toNullableJsonValue(input.morePhotos),
          tags: toNullableJsonValue(input.tags),
          customFieldsTemplate: toNullableJsonValue(input.customFieldsTemplate),
          metadata: toNullableJsonValue(input.metadata),
          searchText: "",
          isActive: input.isActive ?? true,
        },
      });

      await upsertMasterItemTranslations(tx, created.id, translations);
      await replaceMasterItemAliases(tx, created.id, input.aliases ?? []);
      await upsertMasterVariantTemplates(tx, created.id, variantTemplates);
      await rebuildMasterItemSearchText(tx, created.id);

      return created;
    },
    { timeout: 20000, maxWait: 10000 },
  );

  const record = await getMasterCatalogItemRecordById(item.id);

  await createAuditLog(prisma, {
    actorUserId,
    action: AuditAction.CREATE,
    entityType: "MasterCatalogItem",
    entityId: item.id,
    after: record,
  });

  return serializeMasterCatalogItem(record, localeContext);
}

export async function updateMasterCatalogItem(
  itemId: string,
  actorUserId: string,
  input: Partial<{
    industryId: string;
    masterCategoryId: string;
    code: string;
    slug: string;
    canonicalName: string;
    canonicalDescription: string;
    productType: ProductType;
    defaultTrackMethod: TrackMethod;
    defaultUnitCode: string;
    defaultBrandName: string;
    defaultTaxCode: string;
    hasVariants: boolean;
    trackInventory: boolean;
    allowBackorder: boolean;
    allowNegativeStock: boolean;
    defaultImageUrl: string | null;
    morePhotos: string[];
    tags: unknown;
    customFieldsTemplate: unknown;
    metadata: unknown;
    isActive: boolean;
    translations: MasterItemTranslationInput[];
    aliases: MasterItemAliasInput[];
    variantTemplates: MasterVariantTemplateInput[];
  }>,
  localeContext: LocaleContext,
) {
  const existing = await getMasterCatalogItemRecordById(itemId);
  const translations = await enrichWithAutoTranslations<MasterItemTranslationInput>({
    baseName: input.canonicalName ?? existing.canonicalName,
    baseDescription: input.canonicalDescription ?? existing.canonicalDescription ?? undefined,
    existingTranslations: mergeTranslationsForUpdate(
      existing.translations.map((translation) => ({
        language: translation.language,
        name: translation.name,
        shortName: translation.shortName ?? undefined,
        description: translation.description ?? undefined,
      })),
      input.translations,
    ),
  });
  const variantTemplates =
    input.variantTemplates !== undefined ? await enrichVariantTemplateTranslations(input.variantTemplates) : undefined;

  await prisma.$transaction(
    async (tx) => {
    await tx.masterCatalogItem.update({
      where: {
        id: itemId,
      },
      data: {
        ...(input.industryId !== undefined ? { industryId: input.industryId } : {}),
        ...(input.masterCategoryId !== undefined ? { masterCategoryId: input.masterCategoryId || null } : {}),
        ...(input.code ? { code: slugify(input.code).replace(/-/g, "_") } : {}),
        ...(input.slug ? { slug: slugify(input.slug) } : {}),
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
        ...(input.morePhotos !== undefined ? { morePhotos: toNullableJsonValue(input.morePhotos) } : {}),
        ...(input.tags !== undefined ? { tags: toNullableJsonValue(input.tags) } : {}),
        ...(input.customFieldsTemplate !== undefined
          ? { customFieldsTemplate: toNullableJsonValue(input.customFieldsTemplate) }
          : {}),
        ...(input.metadata !== undefined ? { metadata: toNullableJsonValue(input.metadata) } : {}),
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
          if (getMasterPhotoUrl(template.metadata) !== oldPhoto) continue;
          const { photo: _old, ...metadata } = parseJsonColumn(template.metadata) as Record<string, unknown>;
          await tx.masterCatalogVariantTemplate.update({ where: { id: template.id }, data: { metadata: toNullableJsonValue(metadata) } });
        }
      }

      await rebuildMasterItemSearchText(tx, itemId);
    },
    { timeout: 20000, maxWait: 10000 },
  );

  const updated = await getMasterCatalogItemRecordById(itemId);

  await createAuditLog(prisma, {
    actorUserId,
    action: AuditAction.UPDATE,
    entityType: "MasterCatalogItem",
    entityId: itemId,
    before: existing,
    after: updated,
  });

  return serializeMasterCatalogItem(updated, localeContext);
}

export async function getFeaturedMasterCatalogItems(
  industryId: string,
  query: {
    limit: number;
  },
  localeContext: LocaleContext,
  viewer: MasterCatalogViewer,
) {
  const items = await prisma.masterCatalogItem.findMany({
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
