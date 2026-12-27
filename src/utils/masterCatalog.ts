import { LanguageCode } from "@prisma/client";

function normalizeSearchValue(value: string | null | undefined) {
  if (typeof value !== "string") {
    return null;
  }

  const trimmed = value.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

export function normalizeMasterCatalogAliasValues(
  aliases: Array<{
    language: LanguageCode;
    value: string;
  }>,
) {
  const seen = new Set<string>();

  return aliases.filter((alias) => {
    const normalizedValue = normalizeSearchValue(alias.value);

    if (!normalizedValue) {
      return false;
    }

    const key = `${alias.language}:${normalizedValue}`;

    if (seen.has(key)) {
      return false;
    }

    seen.add(key);
    return true;
  });
}

// "Haldiram's" must be found by someone typing "haldirams", so a name with an apostrophe is kept in
// both spellings. Dropping it only from the stored text would break the opposite search.
function withoutApostrophes(value: string) {
  return value.replace(/['’‘`]/g, "");
}

/**
 * The one text a catalog search looks in. `brandName` and `barcodes` are optional so older callers
 * keep working, but every writer should pass them: shops search by brand and by scanned code.
 */
export function buildMasterItemSearchText(input: {
  canonicalName: string;
  code: string;
  slug: string;
  translations?: Array<{
    name?: string | null;
    shortName?: string | null;
  }>;
  aliases?: Array<{
    value: string;
  }>;
  brandName?: string | null;
  barcodes?: Array<string | null | undefined>;
}) {
  const values = [
    input.canonicalName,
    input.code,
    input.slug,
    ...(input.translations ?? []).flatMap((translation) => [translation.name, translation.shortName]),
    ...(input.aliases ?? []).map((alias) => alias.value),
    input.brandName,
    ...(input.barcodes ?? []),
  ]
    .map((value) => normalizeSearchValue(value))
    .filter((value): value is string => Boolean(value))
    .flatMap((value) => [value, withoutApostrophes(value)]);

  return Array.from(new Set(values)).join(" ");
}

/** A JSON column can come back from the database as text, sometimes encoded twice. */
export function parseJsonColumn(value: unknown): unknown {
  let parsed = value;

  for (let depth = 0; depth < 2 && typeof parsed === "string"; depth += 1) {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      break;
    }
  }

  return parsed;
}

/** A photo list from a JSON column. */
export function photoLinks(value: unknown): string[] {
  const parsed = parseJsonColumn(value);
  return Array.isArray(parsed) ? parsed.filter((url): url is string => typeof url === "string") : [];
}

function asRecord(value: unknown): Record<string, unknown> {
  const parsed = parseJsonColumn(value);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
}

function nonEmptyText(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/** "VEG" or "NON_VEG" when the catalog is sure, else null. */
export function getMasterFoodType(metadata: unknown): string | null {
  const foodType = asRecord(metadata).foodType;
  return foodType === "VEG" || foodType === "NON_VEG" ? foodType : null;
}

/** The item's or size's own photo, from `metadata.photo`. */
export function getMasterPhotoUrl(metadata: unknown): string | null {
  return nonEmptyText(asRecord(asRecord(metadata).photo).url);
}

/** What `metadata.brand` holds besides the name in `defaultBrandName`. There is no brand table. */
export function readMasterBrand(brand: unknown): { names: Partial<Record<LanguageCode, string>>; logoUrl: string | null } {
  const record = asRecord(brand);
  const names: Partial<Record<LanguageCode, string>> = {};

  for (const [language, name] of Object.entries(asRecord(record.names))) {
    const text = nonEmptyText(name);

    if (text && language in LanguageCode) {
      names[language as LanguageCode] = text;
    }
  }

  return { names, logoUrl: nonEmptyText(record.logo) ?? nonEmptyText(asRecord(record.logo).url) };
}

export function getMasterBrand(metadata: unknown) {
  return readMasterBrand(asRecord(metadata).brand);
}

export function getMasterVariantTemplateId(variantMetadata: unknown): string | null {
  return nonEmptyText(asRecord(variantMetadata).masterCatalogVariantTemplateId);
}

const MAX_SEARCH_WORDS = 8;

/** The words of a typed search: lower case, without the punctuation around them. */
export function splitMasterCatalogQuery(query: string | null | undefined): string[] {
  const words = (query ?? "")
    .toLowerCase()
    .replace(/%/g, " ")
    .split(/\s+/)
    // \p{M} keeps the vowel signs that end many Hindi and Gujarati words.
    .map((word) => word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}\p{M}]+$/gu, ""))
    .filter(Boolean);

  return Array.from(new Set(words)).slice(0, MAX_SEARCH_WORDS);
}

const UNIT_SPELLINGS: Record<string, string> = {
  g: "g", gm: "g", gms: "g", gram: "g", grams: "g",
  kg: "kg", kgs: "kg", kilo: "kg",
  ml: "ml",
  l: "l", lt: "l", ltr: "l", ltrs: "l", litre: "l", litres: "l", liter: "l", liters: "l",
  pc: "pc", pcs: "pc", piece: "pc", pieces: "pc",
  pack: "pack", packet: "pack", packets: "pack",
};

/** How well an item fits what was typed; lower is better. "parle g" lists Parle-G before Parle Gluco Rusk. */
export function masterItemSearchRank(item: { canonicalName: string; searchText: string }, words: string[]): number {
  const plain = (text: string) => ` ${text.toLowerCase().replace(/['’‘`]/g, "").replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim()} `;
  const typed = plain(words.join(" "));
  const start = typed.trimEnd();
  const name = plain(item.canonicalName);

  if (name.startsWith(typed)) return 0;
  if (name.startsWith(start)) return 1;
  if (start.trim().split(" ").every((word) => name.includes(` ${word}`))) return 2;
  // Names in the other languages and the names people use for it.
  return plain(item.searchText).includes(start) ? 3 : 4;
}

/**
 * How a word could be written in a size's name ("500 g"), or an empty list when it is not about a
 * size. Shops type "500gm" and "1ltr" while the search text only holds the product's name.
 */
export function sizeSpellings(word: string): string[] {
  const match = /^(\d+(?:\.\d+)?)?([a-z]*)$/.exec(word);

  if (!match || (!match[1] && !UNIT_SPELLINGS[match[2]!])) {
    return [];
  }

  const [, amount, unitWord] = match;
  const unit = UNIT_SPELLINGS[unitWord!];

  if (!amount) {
    return [unit!];
  }

  if (!unitWord) {
    return [amount];
  }

  return unit ? [`${amount} ${unit}`, `${amount}${unit}`] : [word];
}

/** Two categories of a shop with the same key look the same to its customers. */
export function categoryNameKey(name: string): string {
  return name.trim().replace(/\s+/g, " ").toLowerCase();
}
