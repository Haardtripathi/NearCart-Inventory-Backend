/**
 * Loads prisma/master-data/<industry>/{categories,brands}.json and items/*.json into the master catalog.
 *
 *   node --import tsx prisma/import-master-data.ts                      # dry run: counts what would change
 *   node --import tsx prisma/import-master-data.ts --apply              # writes
 *
 *   --dir <folder>          other data folder (default prisma/master-data, its `sample` folder is skipped)
 *   --industry a,b          only these industry codes
 *   --deactivate-missing    also set isActive=false on things an earlier import created that left the files
 *   --allow-remote          needed for any DATABASE_URL that is not file:
 *   --allow-source-photos   on a remote database: accept photos that still point at the source site
 *
 * Rows are matched by code, so ids never change and a second run changes nothing. No category, item or
 * size is ever deleted.
 * Only rows this importer made (metadata.importedBy) are ever updated: a code or slug that belongs to
 * something else stops the run. The industry itself must exist (prisma/seed.ts, SEED_SCOPE=core).
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { PrismaLibSql } from "@prisma/adapter-libsql";
import { LanguageCode, Prisma, PrismaClient, ProductType, TrackMethod } from "@prisma/client";

import { buildMasterItemSearchText, normalizeMasterCatalogAliasValues } from "../src/utils/masterCatalog";
import { certainFoodType, type FoodType } from "../src/utils/foodType";
import { slugify } from "../src/utils/slug";

const IMPORTER = "master-data";
const LANGUAGES = ["EN", "HI", "GU"] as const;
const UNIT_CODES = new Set(["pcs", "kg", "g", "l", "ml", "m", "cm", "box", "pack"]);
const TAX_CODES = new Set(["GST0", "GST5", "GST12", "GST18"]);

type Names = Partial<Record<(typeof LANGUAGES)[number], string | null>>;
type Photo = { url: string; originalUrl: string; licence: string; attribution: string; sourcePage: string };
type Source = { name: string; url: string | null; licence: string; fetchedAt: string };

interface CategoryFile {
  code: string;
  /** Becomes the slug of the category in a shop, so it must match the usual shop slugs (milk, biscuits) and never change. */
  slug: string;
  /** Code of the category prisma/seed.ts already made for the same thing: that row is used, not a second one. */
  takesOver?: string | null;
  parentCode: string | null;
  sortOrder: number;
  iconKey?: string | null;
  imageUrl?: string | null;
  names: Names;
  descriptions?: Names;
}

interface BrandFile {
  code: string;
  names: Names;
  logo?: string | null;
}

interface VariantFile {
  code: string;
  names: Names;
  skuSuffix?: string | null;
  barcode?: string | null;
  attributes?: Record<string, unknown> | null;
  weight?: number | null;
  unitCode?: string | null;
  isDefault: boolean;
  sortOrder: number;
  mrp?: number | null;
  sellingPrice?: number | null;
  photo?: Photo | null;
  source?: Source | null;
}

interface ItemFile {
  code: string;
  categoryCode: string;
  brandCode?: string | null;
  productType: string;
  names: Names;
  shortNames?: Names;
  descriptions?: Names;
  aliases?: Array<{ language: string; value: string }>;
  trackMethod: string;
  unitCode?: string | null;
  taxCode?: string | null;
  tags?: string[];
  photo?: Photo | null;
  source?: Source | null;
  variants: VariantFile[];
}

interface IndustryData {
  code: string;
  categories: CategoryFile[];
  brands: Map<string, BrandFile>;
  items: ItemFile[];
}

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const option = (name: string) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : undefined;
};

const KNOWN_FLAGS = new Set(["--apply", "--dir", "--industry", "--deactivate-missing", "--allow-remote", "--allow-source-photos"]);
const here = __dirname;
const dataDir = path.resolve(option("dir") ?? path.join(here, "master-data"));
const apply = flag("apply");

const problems: string[] = [];

function readJson<T>(file: string): T {
  return JSON.parse(readFileSync(file, "utf8")) as T;
}

const foodTypesFile = path.join(dataDir, "food-types.json");
const foodTypes = existsSync(foodTypesFile) ? readJson<Record<string, FoodType>>(foodTypesFile) : {};

function barcodeIsValid(code: string) {
  if (!/^(\d{8}|\d{12,14})$/.test(code)) {
    return false;
  }
  const digits = [...code].map(Number);
  const check = digits.pop()!;
  const sum = digits.reverse().reduce((total, digit, index) => total + digit * (index % 2 === 0 ? 3 : 1), 0);
  return (10 - (sum % 10)) % 10 === check;
}

function loadIndustries(): IndustryData[] {
  const only = option("industry")?.split(",").map((code) => code.trim());
  return readdirSync(dataDir)
    .filter((name) => name !== "sample" && statSync(path.join(dataDir, name)).isDirectory())
    .filter((name) => existsSync(path.join(dataDir, name, "categories.json")))
    .filter((name) => !only || only.includes(name))
    .map((name) => {
      const folder = path.join(dataDir, name);
      return {
        code: name,
        categories: readJson<CategoryFile[]>(path.join(folder, "categories.json")),
        brands: new Map(readJson<BrandFile[]>(path.join(folder, "brands.json")).map((brand) => [brand.code, brand])),
        items: readdirSync(path.join(folder, "items"))
          .filter((file) => file.endsWith(".json"))
          .sort()
          .flatMap((file) => readJson<ItemFile[]>(path.join(folder, "items", file))),
      };
    });
}

function validate(industries: IndustryData[]) {
  const itemCodes = new Set<string>();
  const slugs = new Set<string>();
  const barcodes = new Map<string, string>();

  for (const industry of industries) {
    const categories = new Map(industry.categories.map((category) => [category.code, category]));
    if (categories.size !== industry.categories.length) {
      problems.push(`${industry.code}: a category code is used twice`);
    }
    const categorySlugs = new Set<string>();
    for (const category of industry.categories) {
      if (!category.code.startsWith(`${industry.code}_`)) {
        problems.push(`category ${category.code}: code must start with ${industry.code}_`);
      }
      if (!category.slug || slugify(category.slug) !== category.slug || categorySlugs.has(category.slug)) {
        problems.push(`category ${category.code}: slug ${category.slug} is not valid or used twice`);
      }
      categorySlugs.add(category.slug);
      if (!category.names.EN) {
        problems.push(`category ${category.code}: no English name`);
      }
      const parent = category.parentCode ? categories.get(category.parentCode) : null;
      if (category.parentCode && (!parent || parent.parentCode)) {
        problems.push(`category ${category.code}: parent ${category.parentCode} is missing or is itself a subcategory`);
      }
    }
    for (const item of industry.items) {
      const label = `item ${item.code}`;
      const slug = slugify(item.code);
      if (itemCodes.has(item.code) || slugs.has(slug)) {
        problems.push(`${label}: code used twice`);
      }
      itemCodes.add(item.code);
      slugs.add(slug);
      if (!item.names.EN) problems.push(`${label}: no English name`);
      if (!categories.has(item.categoryCode)) problems.push(`${label}: unknown category ${item.categoryCode}`);
      if (item.brandCode && !industry.brands.has(item.brandCode)) problems.push(`${label}: unknown brand ${item.brandCode}`);
      if (!(item.productType in ProductType)) problems.push(`${label}: bad productType ${item.productType}`);
      if (!(item.trackMethod in TrackMethod)) problems.push(`${label}: bad trackMethod ${item.trackMethod}`);
      if (item.taxCode && !TAX_CODES.has(item.taxCode)) problems.push(`${label}: bad taxCode ${item.taxCode}`);
      for (const alias of item.aliases ?? []) {
        if (!(alias.language in LanguageCode)) problems.push(`${label}: bad alias language ${alias.language}`);
      }
      if (item.variants.length > 0 && item.variants.filter((variant) => variant.isDefault).length !== 1) {
        problems.push(`${label}: needs exactly one default size`);
      }
      const variantCodes = new Set<string>();
      for (const unit of [item.unitCode, ...item.variants.map((variant) => variant.unitCode)]) {
        if (unit && !UNIT_CODES.has(unit)) problems.push(`${label}: bad unitCode ${unit}`);
      }
      for (const variant of item.variants) {
        if (variantCodes.has(variant.code)) problems.push(`${label}: size ${variant.code} twice`);
        variantCodes.add(variant.code);
        if (!variant.names.EN) problems.push(`${label}/${variant.code}: no name`);
        if (variant.barcode) {
          if (!barcodeIsValid(variant.barcode)) problems.push(`${label}/${variant.code}: barcode ${variant.barcode} fails its check digit`);
          const owner = barcodes.get(variant.barcode);
          if (owner) problems.push(`${label}/${variant.code}: barcode ${variant.barcode} is also on ${owner}`);
          barcodes.set(variant.barcode, `${item.code}/${variant.code}`);
        }
      }
    }
  }
}

/** JSON columns can come back as strings; keys are sorted so the comparison ignores their order. */
function canonicalJson(value: unknown): string {
  let parsed = value;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      // a plain string is compared as it is
    }
  }
  const sort = (entry: unknown): unknown =>
    Array.isArray(entry)
      ? entry.map(sort)
      : entry && typeof entry === "object"
        ? Object.fromEntries(
            Object.entries(entry as Record<string, unknown>)
              .filter(([, inner]) => inner !== undefined)
              .sort(([a], [b]) => (a < b ? -1 : 1))
              .map(([key, inner]) => [key, sort(inner)]),
          )
        : entry;
  return JSON.stringify(sort(parsed ?? null));
}

const JSON_FIELDS = new Set(["metadata", "tags", "attributes"]);
const DECIMAL_FIELDS = new Set(["weight", "defaultMrp", "defaultSellingPrice"]);

/** The fields of `wanted` that differ from the row in the database, or null when nothing differs. */
function changedFields<T extends Record<string, unknown>>(row: Record<string, unknown>, wanted: T): Partial<T> | null {
  const changes: Partial<T> = {};
  for (const [key, value] of Object.entries(wanted)) {
    const current = row[key];
    let same: boolean;
    if (JSON_FIELDS.has(key)) {
      same = canonicalJson(current) === canonicalJson(value === Prisma.DbNull ? null : value);
    } else if (DECIMAL_FIELDS.has(key)) {
      same = (current === null) === (value === null) && (current === null || Number(current) === Number(value));
    } else {
      same = (current ?? null) === (value ?? null);
    }
    if (!same) {
      (changes as Record<string, unknown>)[key] = value;
    }
  }
  return Object.keys(changes).length > 0 ? changes : null;
}

function importedByUs(metadata: unknown) {
  let parsed = metadata;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return false;
    }
  }
  return Boolean(parsed && typeof parsed === "object" && (parsed as Record<string, unknown>).importedBy === IMPORTER);
}

interface TranslationRow {
  language: LanguageCode;
  name: string;
  shortName?: string | null;
  description?: string | null;
}

function translationRows(names: Names, shortNames?: Names, descriptions?: Names): TranslationRow[] {
  return LANGUAGES.filter((language) => names[language]?.trim()).map((language) => ({
    language: language as LanguageCode,
    name: names[language]!.trim(),
    shortName: shortNames?.[language]?.trim() || null,
    description: descriptions?.[language]?.trim() || null,
  }));
}

type Counter = { created: number; updated: number; unchanged: number };
const counters: Record<string, Counter> = {};
function count(entity: string, kind: keyof Counter, amount = 1) {
  counters[entity] ??= { created: 0, updated: 0, unchanged: 0 };
  counters[entity][kind] += amount;
}

const CHUNK = 200;
function chunks<T>(rows: T[], size = CHUNK): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < rows.length; index += size) {
    result.push(rows.slice(index, index + size));
  }
  return result;
}

type Operation = Prisma.PrismaPromise<unknown>;

async function run(prisma: PrismaClient, operations: Operation[]) {
  if (!apply) {
    return;
  }
  // One round trip per chunk, all or nothing within it. A stopped run is finished by running it again.
  for (const part of chunks(operations, 100)) {
    await prisma.$transaction(part);
  }
}

/** Rows of one table whose foreign key is in `ids`, read in chunks (SQLite limits bound values). */
async function readIn<T>(ids: string[], read: (part: string[]) => Promise<T[]>): Promise<T[]> {
  const rows: T[] = [];
  for (const part of chunks(ids, 500)) {
    rows.push(...(await read(part)));
  }
  return rows;
}

function groupBy<T>(rows: T[], key: (row: T) => string) {
  const map = new Map<string, T[]>();
  for (const row of rows) {
    const id = key(row);
    const group = map.get(id);
    if (group) group.push(row);
    else map.set(id, [row]);
  }
  return map;
}

/** Compares translations of one owner; returns the operations that make them equal. */
function syncTranslations(
  entity: string,
  current: Array<{ id: string } & TranslationRow>,
  wanted: TranslationRow[],
  fields: Array<"name" | "shortName" | "description">,
  create: (row: TranslationRow) => Operation,
  update: (id: string, data: Partial<TranslationRow>) => Operation,
): Operation[] {
  const operations: Operation[] = [];
  const byLanguage = new Map(current.map((row) => [row.language, row]));
  for (const row of wanted) {
    const existing = byLanguage.get(row.language);
    if (!existing) {
      count(entity, "created");
      operations.push(create(row));
      continue;
    }
    const wantedFields = Object.fromEntries(fields.map((field) => [field, row[field] ?? null]));
    const changes = changedFields(existing as unknown as Record<string, unknown>, wantedFields);
    if (changes) {
      count(entity, "updated");
      operations.push(update(existing.id, changes as Partial<TranslationRow>));
    } else {
      count(entity, "unchanged");
    }
  }
  return operations;
}

const databaseCode = (category: CategoryFile) => category.takesOver ?? category.code;

async function importCategories(prisma: PrismaClient, industryId: string, data: IndustryData) {
  const existing = await prisma.masterCatalogCategory.findMany({ where: { industryId }, include: { translations: true } });
  const byCode = new Map(existing.map((row) => [row.code, row]));
  const slugOwner = new Map(existing.map((row) => [row.slug, row.code]));
  const idByCode = new Map(existing.map((row) => [row.code, row.id]));

  for (const category of data.categories) {
    const row = byCode.get(databaseCode(category));
    if (row && !category.takesOver && !importedByUs(row.metadata)) {
      problems.push(`category ${category.code} already exists and was not made by this importer`);
    }
    const owner = slugOwner.get(category.slug);
    if (owner && owner !== databaseCode(category)) {
      problems.push(`category ${category.code}: slug ${category.slug} is taken by ${owner}`);
    }
  }
  if (problems.length > 0) {
    return idByCode;
  }

  // Parents first, so that a child always finds the id it points to.
  const ordered = [...data.categories].sort((a, b) => Number(Boolean(a.parentCode)) - Number(Boolean(b.parentCode)));
  for (const category of ordered) {
    const wanted = {
      parentId: category.parentCode ? idByCode.get(category.parentCode) ?? null : null,
      slug: category.slug,
      sortOrder: category.sortOrder,
      iconKey: category.iconKey ?? null,
      imageUrl: category.imageUrl ?? null,
      isActive: true,
      // Rows of prisma/seed.ts are not marked as ours, so --deactivate-missing never switches them off.
      ...(category.takesOver ? {} : { metadata: { importedBy: IMPORTER } as Prisma.InputJsonValue }),
    };
    const translations = translationRows(category.names, undefined, category.descriptions);
    const row = byCode.get(databaseCode(category));
    if (!row) {
      count("categories", "created");
      count("categoryTranslations", "created", translations.length);
      if (apply) {
        const created = await prisma.masterCatalogCategory.create({
          data: {
            ...wanted,
            industryId,
            code: databaseCode(category),
            translations: { create: translations.map(({ language, name, description }) => ({ language, name, description })) },
          },
        });
        idByCode.set(category.code, created.id);
      }
      continue;
    }
    idByCode.set(category.code, row.id);
    const operations: Operation[] = [];
    const changes = changedFields(row as unknown as Record<string, unknown>, wanted);
    count("categories", changes ? "updated" : "unchanged");
    if (changes) {
      operations.push(prisma.masterCatalogCategory.update({ where: { id: row.id }, data: changes }));
    }
    operations.push(
      ...syncTranslations(
        "categoryTranslations",
        row.translations,
        translations,
        ["name", "description"],
        ({ language, name, description }) =>
          prisma.masterCatalogCategoryTranslation.create({ data: { masterCategoryId: row.id, language, name, description } }),
        (id, changed) => prisma.masterCatalogCategoryTranslation.update({ where: { id }, data: changed as { name?: string; description?: string | null } }),
      ),
    );
    await run(prisma, operations);
  }

  return idByCode;
}

function itemFields(industryId: string, categoryId: string | null, item: ItemFile, brand: BrandFile | null, categorySlug?: string) {
  const aliases = normalizeMasterCatalogAliasValues(
    (item.aliases ?? []).map((alias) => ({ language: alias.language as LanguageCode, value: alias.value.trim() })),
  );
  const slug = slugify(item.code);
  const translations = translationRows(item.names, item.shortNames, item.descriptions);
  const variantBarcodes = item.variants.map((variant) => variant.barcode);
  // `brandName` and `barcodes` are read once the other branch's version of this helper is merged.
  // Until then they are ignored, so the brand is also passed as an alias (it is in most names anyway).
  const searchInput = {
    canonicalName: item.names.EN!.trim(),
    code: item.code,
    slug,
    translations,
    aliases: [...aliases, ...LANGUAGES.map((language) => ({ value: brand?.names[language] ?? "" }))],
    brandName: brand?.names.EN ?? null,
    barcodes: variantBarcodes,
  };
  return {
    aliases,
    translations,
    fields: {
      industryId,
      masterCategoryId: categoryId,
      slug,
      canonicalName: item.names.EN!.trim(),
      canonicalDescription: item.descriptions?.EN?.trim() || null,
      productType: item.productType as ProductType,
      defaultTrackMethod: item.trackMethod as TrackMethod,
      defaultUnitCode: item.unitCode ?? null,
      defaultBrandName: brand?.names.EN ?? null,
      defaultTaxCode: item.taxCode ?? null,
      hasVariants: item.variants.length > 0,
      defaultImageUrl: item.photo?.url ?? null,
      tags: (item.tags ?? []) as Prisma.InputJsonValue,
      metadata: JSON.parse(
        JSON.stringify({
          importedBy: IMPORTER,
          brand: brand ? { code: brand.code, names: brand.names, logo: brand.logo ?? null } : undefined,
          photo: item.photo ?? undefined,
          source: item.source ?? undefined,
          // The mark on the pack (scripts/master-data/food_types.py), else what is certain anyway.
          foodType: foodTypes[item.code] ?? certainFoodType(item.names.EN!, categorySlug) ?? undefined,
        }),
      ) as Prisma.InputJsonValue,
      searchText: buildMasterItemSearchText(searchInput),
      isActive: true,
    },
  };
}

function variantFields(variant: VariantFile) {
  return {
    name: variant.names.EN!.trim(),
    skuSuffix: variant.skuSuffix ?? null,
    barcode: variant.barcode ?? null,
    attributes: (variant.attributes ?? Prisma.DbNull) as Prisma.InputJsonValue,
    defaultMrp: variant.mrp ?? null,
    defaultSellingPrice: variant.sellingPrice ?? null,
    weight: variant.weight ?? null,
    unitCode: variant.unitCode ?? null,
    isDefault: variant.isDefault,
    isActive: true,
    sortOrder: variant.sortOrder,
    metadata: JSON.parse(
      JSON.stringify({ importedBy: IMPORTER, photo: variant.photo ?? undefined, source: variant.source ?? undefined }),
    ) as Prisma.InputJsonValue,
  };
}

async function importItems(prisma: PrismaClient, industryId: string, data: IndustryData, categoryIds: Map<string, string>) {
  const categorySlugs = new Map(data.categories.map((category) => [category.code, category.slug]));
  const codes = data.items.map((item) => item.code);
  const existing = await readIn(codes, (part) => prisma.masterCatalogItem.findMany({ where: { code: { in: part } } }));
  const bySlug = await readIn(codes.map(slugify), (part) =>
    prisma.masterCatalogItem.findMany({ where: { slug: { in: part } }, select: { code: true, slug: true } }),
  );
  const wantedSlugs = new Map(codes.map((code) => [slugify(code), code]));
  for (const row of bySlug) {
    if (wantedSlugs.get(row.slug) !== row.code) problems.push(`item ${wantedSlugs.get(row.slug)}: slug is taken by ${row.code}`);
  }
  for (const row of existing) {
    if (!importedByUs(row.metadata)) problems.push(`item ${row.code} already exists and was not made by this importer`);
  }
  if (problems.length > 0) {
    return;
  }

  const byCode = new Map(existing.map((row) => [row.code, row]));
  const prepared = data.items.map((item) => ({
    item,
    ...itemFields(industryId, categoryIds.get(item.categoryCode) ?? null, item, item.brandCode ? data.brands.get(item.brandCode)! : null, categorySlugs.get(item.categoryCode)),
  }));

  // New items: one bulk insert per table instead of a query per row.
  const fresh = prepared.filter(({ item }) => !byCode.has(item.code));
  for (const part of chunks(fresh)) {
    count("items", "created", part.length);
    count("itemTranslations", "created", part.reduce((sum, entry) => sum + entry.translations.length, 0));
    count("itemAliases", "created", part.reduce((sum, entry) => sum + entry.aliases.length, 0));
    count("variants", "created", part.reduce((sum, entry) => sum + entry.item.variants.length, 0));
    const variantNames = (variant: VariantFile) => translationRows(variant.names);
    count("variantTranslations", "created", part.reduce((sum, { item }) => sum + item.variants.reduce((n, variant) => n + variantNames(variant).length, 0), 0));
    if (!apply) {
      continue;
    }
    await prisma.$transaction(
      async (tx) => {
        const items = await tx.masterCatalogItem.createManyAndReturn({
          data: part.map(({ item, fields }) => ({ code: item.code, ...fields })),
          select: { id: true, code: true },
        });
        const itemIds = new Map(items.map((row) => [row.code, row.id]));
        await tx.masterCatalogItemTranslation.createMany({
          data: part.flatMap(({ item, translations }) => translations.map((row) => ({ masterItemId: itemIds.get(item.code)!, ...row }))),
        });
        await tx.masterCatalogItemAlias.createMany({
          data: part.flatMap(({ item, aliases }) => aliases.map((alias) => ({ masterItemId: itemIds.get(item.code)!, ...alias }))),
        });
        const variants = await tx.masterCatalogVariantTemplate.createManyAndReturn({
          data: part.flatMap(({ item }) =>
            item.variants.map((variant) => ({ masterItemId: itemIds.get(item.code)!, code: variant.code, ...variantFields(variant) })),
          ),
          select: { id: true, code: true, masterItemId: true },
        });
        const variantIds = new Map(variants.map((row) => [`${row.masterItemId}/${row.code}`, row.id]));
        await tx.masterCatalogVariantTranslation.createMany({
          data: part.flatMap(({ item }) =>
            item.variants.flatMap((variant) =>
              variantNames(variant).map(({ language, name }) => ({
                masterVariantTemplateId: variantIds.get(`${itemIds.get(item.code)}/${variant.code}`)!,
                language,
                name,
              })),
            ),
          ),
        });
      },
      { timeout: 60_000, maxWait: 20_000 },
    );
  }

  // Known items: read everything once, then write only real differences.
  const known = prepared.filter(({ item }) => byCode.has(item.code));
  const knownIds = known.map(({ item }) => byCode.get(item.code)!.id);
  const [translationsNow, aliasesNow, variantsNow] = [
    groupBy(await readIn(knownIds, (part) => prisma.masterCatalogItemTranslation.findMany({ where: { masterItemId: { in: part } } })), (row) => row.masterItemId),
    groupBy(await readIn(knownIds, (part) => prisma.masterCatalogItemAlias.findMany({ where: { masterItemId: { in: part } } })), (row) => row.masterItemId),
    groupBy(
      await readIn(knownIds, (part) => prisma.masterCatalogVariantTemplate.findMany({ where: { masterItemId: { in: part } }, include: { translations: true } })),
      (row) => row.masterItemId,
    ),
  ];

  let operations: Operation[] = [];
  for (const { item, fields, translations, aliases } of known) {
    const row = byCode.get(item.code)!;
    const changes = changedFields(row as unknown as Record<string, unknown>, fields);
    count("items", changes ? "updated" : "unchanged");
    if (changes) {
      operations.push(prisma.masterCatalogItem.update({ where: { id: row.id }, data: changes }));
    }
    operations.push(
      ...syncTranslations(
        "itemTranslations",
        translationsNow.get(row.id) ?? [],
        translations,
        ["name", "shortName", "description"],
        (translation) => prisma.masterCatalogItemTranslation.create({ data: { masterItemId: row.id, ...translation } }),
        (id, changed) => prisma.masterCatalogItemTranslation.update({ where: { id }, data: changed as { name?: string } }),
      ),
    );

    // Aliases have neither a code nor isActive: add new ones, and drop those that left the file only
    // with --deactivate-missing. The search text always follows the file.
    const aliasKey = (alias: { language: string; value: string }) => `${alias.language}:${alias.value}`;
    const current = aliasesNow.get(row.id) ?? [];
    const currentKeys = new Set(current.map(aliasKey));
    const wantedKeys = new Set(aliases.map(aliasKey));
    const added = aliases.filter((alias) => !currentKeys.has(aliasKey(alias)));
    const removed = current.filter((alias) => !wantedKeys.has(aliasKey(alias)));
    count("itemAliases", "unchanged", aliases.length - added.length);
    count("itemAliases", "created", added.length);
    if (added.length > 0) {
      operations.push(prisma.masterCatalogItemAlias.createMany({ data: added.map((alias) => ({ masterItemId: row.id, ...alias })) }));
    }
    if (removed.length > 0 && flag("deactivate-missing")) {
      count("itemAliases", "updated", removed.length);
      operations.push(prisma.masterCatalogItemAlias.deleteMany({ where: { id: { in: removed.map((alias) => alias.id) } } }));
    }

    const variantsByCode = new Map((variantsNow.get(row.id) ?? []).map((variant) => [variant.code, variant]));
    for (const variant of item.variants) {
      const existingVariant = variantsByCode.get(variant.code);
      const names = translationRows(variant.names);
      if (!existingVariant) {
        count("variants", "created");
        count("variantTranslations", "created", names.length);
        operations.push(
          prisma.masterCatalogVariantTemplate.create({
            data: {
              masterItemId: row.id,
              code: variant.code,
              ...variantFields(variant),
              translations: { create: names.map(({ language, name }) => ({ language, name })) },
            },
          }),
        );
        continue;
      }
      const variantChanges = changedFields(existingVariant as unknown as Record<string, unknown>, variantFields(variant));
      count("variants", variantChanges ? "updated" : "unchanged");
      if (variantChanges) {
        operations.push(prisma.masterCatalogVariantTemplate.update({ where: { id: existingVariant.id }, data: variantChanges }));
      }
      operations.push(
        ...syncTranslations(
          "variantTranslations",
          existingVariant.translations,
          names,
          ["name"],
          ({ language, name }) => prisma.masterCatalogVariantTranslation.create({ data: { masterVariantTemplateId: existingVariant.id, language, name } }),
          (id, changed) => prisma.masterCatalogVariantTranslation.update({ where: { id }, data: changed as { name?: string } }),
        ),
      );
    }

    if (operations.length >= 100) {
      await run(prisma, operations);
      operations = [];
    }
  }
  await run(prisma, operations);
}

/** Things an earlier import created that are no longer in the files. Switched off only when asked. */
async function handleMissing(prisma: PrismaClient, industryId: string, data: IndustryData) {
  const wantedItems = new Map(data.items.map((item) => [item.code, new Set(item.variants.map((variant) => variant.code))]));
  const items = (await prisma.masterCatalogItem.findMany({
    where: { industryId, isActive: true },
    select: { id: true, code: true, metadata: true, variantTemplates: { where: { isActive: true }, select: { id: true, code: true, metadata: true } } },
  })).filter((item) => importedByUs(item.metadata));
  const missingItems = items.filter((item) => !wantedItems.has(item.code));
  const missingVariants = items.flatMap((item) => {
    const wanted = wantedItems.get(item.code);
    return wanted ? item.variantTemplates.filter((variant) => importedByUs(variant.metadata) && !wanted.has(variant.code)) : [];
  });
  const wantedCategories = new Set(data.categories.map((category) => category.code));
  const missingCategories = (await prisma.masterCatalogCategory.findMany({ where: { industryId, isActive: true } })).filter(
    (category) => importedByUs(category.metadata) && !wantedCategories.has(category.code),
  );

  const total = missingItems.length + missingVariants.length + missingCategories.length;
  if (total === 0) {
    return;
  }
  const what = `${missingItems.length} items, ${missingVariants.length} sizes and ${missingCategories.length} categories left the files`;
  if (!flag("deactivate-missing")) {
    console.log(`  ${data.code}: ${what}; still active (use --deactivate-missing to switch them off)`);
    return;
  }
  console.log(`  ${data.code}: ${what}; ${apply ? "switched off" : "would be switched off"}`);
  const operations: Operation[] = [
    ...chunks(missingItems).map((part) => prisma.masterCatalogItem.updateMany({ where: { id: { in: part.map((row) => row.id) } }, data: { isActive: false } })),
    ...chunks(missingVariants).map((part) =>
      prisma.masterCatalogVariantTemplate.updateMany({ where: { id: { in: part.map((row) => row.id) } }, data: { isActive: false } }),
    ),
    ...chunks(missingCategories).map((part) => prisma.masterCatalogCategory.updateMany({ where: { id: { in: part.map((row) => row.id) } }, data: { isActive: false } })),
  ];
  await run(prisma, operations);
}

/** scripts/master-data/upload-photos.ts writes this map; its URLs replace those of the source sites. */
function useHostedPhotos(industries: IndustryData[]) {
  const file = path.join(here, "master-data", "hosted-photos.json");
  const hosted = existsSync(file) ? readJson<Record<string, { originalUrl: string; url: string }>>(file) : {};
  // by address, not by key: a size that shows the item's own photo is uploaded once, under the item's key
  const hostedByAddress = new Map(Object.values(hosted).map((entry) => [entry.originalUrl, entry.url]));
  let onSourceSite = 0;
  const swap = (photo?: Photo | null) => {
    if (!photo) return;
    const hostedUrl = hostedByAddress.get(photo.url);
    if (hostedUrl) {
      photo.url = hostedUrl;
    } else if (photo.url === photo.originalUrl || /openfoodfacts|openbeautyfacts|openproductsfacts|wikimedia/.test(photo.url)) {
      onSourceSite += 1;
    }
  };
  for (const item of industries.flatMap((industry) => industry.items)) {
    swap(item.photo);
    for (const variant of item.variants) swap(variant.photo);
  }
  return onSourceSite;
}

function stopIfProblems() {
  if (problems.length > 0) {
    console.error(`Stopped, nothing more was written. ${problems.length} problem(s):`);
    problems.slice(0, 40).forEach((problem) => console.error(`  - ${problem}`));
    process.exit(1);
  }
}

async function main() {
  const unknown = args.filter((arg) => arg.startsWith("--") && !KNOWN_FLAGS.has(arg));
  if (unknown.length > 0) {
    throw new Error(`Unknown option ${unknown.join(", ")}`);
  }
  const url = process.env.DATABASE_URL ?? "";
  if (!url) {
    throw new Error("DATABASE_URL is not set");
  }
  const remote = !url.toLowerCase().startsWith("file:");
  if (remote && !flag("allow-remote")) {
    throw new Error("DATABASE_URL is not a local file: database. Add --allow-remote if this really is the one you mean.");
  }

  const started = Date.now();
  const industries = loadIndustries();
  if (industries.length === 0) {
    throw new Error(`No master data found in ${dataDir}`);
  }
  const onSourceSite = useHostedPhotos(industries);
  validate(industries);
  stopIfProblems();
  console.log(`${apply ? "IMPORT" : "DRY RUN"} into ${remote ? "a REMOTE database" : url}: ${industries.map((entry) => `${entry.code} (${entry.items.length} items)`).join(", ")}`);
  if (onSourceSite > 0) {
    console.log(`  ${onSourceSite} photo links still point at the site they came from (run scripts/master-data/upload-photos.ts first)`);
    if (remote && apply && !flag("allow-source-photos")) {
      throw new Error("Upload the photos first, or add --allow-source-photos.");
    }
  }

  const prisma = new PrismaClient({
    adapter: new PrismaLibSql({ url, ...(process.env.DATABASE_AUTH_TOKEN ? { authToken: process.env.DATABASE_AUTH_TOKEN } : {}) }),
    log: ["warn", "error"],
  });
  try {
    const rows = await prisma.industry.findMany({ where: { code: { in: industries.map((entry) => entry.code) } }, select: { id: true, code: true } });
    const industryIds = new Map(rows.map((row) => [row.code, row.id]));
    for (const industry of industries) {
      if (!industryIds.has(industry.code)) problems.push(`industry ${industry.code} is not in this database; run prisma/seed.ts with SEED_SCOPE=core first`);
    }
    stopIfProblems();
    for (const industry of industries) {
      const industryId = industryIds.get(industry.code)!;
      const categoryIds = await importCategories(prisma, industryId, industry);
      stopIfProblems();
      await importItems(prisma, industryId, industry, categoryIds);
      stopIfProblems();
      await handleMissing(prisma, industryId, industry);
    }
  } finally {
    await prisma.$disconnect();
  }

  console.table(counters);
  const touched = Object.values(counters).reduce((sum, entry) => sum + entry.created + entry.updated, 0);
  console.log(`${touched} rows ${apply ? "written" : "would be written"} in ${((Date.now() - started) / 1000).toFixed(1)} s`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
