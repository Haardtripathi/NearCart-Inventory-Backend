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
