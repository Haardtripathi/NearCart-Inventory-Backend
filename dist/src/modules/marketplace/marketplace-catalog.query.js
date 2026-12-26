"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.UNTRACKED_AVAILABLE_QTY = void 0;
exports.selectCatalogCandidates = selectCatalogCandidates;
exports.searchShops = searchShops;
exports.findLiveShops = findLiveShops;
exports.listShopWords = listShopWords;
exports.searchOwnProducts = searchOwnProducts;
const prisma_1 = require("../../config/prisma");
const searchWords_1 = require("../../utils/searchWords");
// Available units the customer can actually buy, matching resolveVariantStockSummary's
// `Math.max(0, Math.floor(onHand - reserved))`. CAST(... AS INTEGER) truncates toward zero, which
// is floor for the non-negative values that survive the MAX(0, ...).
// A product whose stock the shop chose not to track is always available.
exports.UNTRACKED_AVAILABLE_QTY = 99;
const AVAILABLE_QTY_SQL = `(CASE WHEN p."trackInventory" = 0 THEN ${exports.UNTRACKED_AVAILABLE_QTY} ELSE MAX(0, CAST(COALESCE(ib."onHand", 0) - COALESCE(ib."reserved", 0) AS INTEGER)) END)`;
// Mirrors isLowStock(onHand, reorderLevel, minStockLevel): onHand <= max(reorderLevel,
// minStockLevel), with the same 0 floor decimalMax applies to nulls.
const LOW_STOCK_SQL = `p."trackInventory" = 1 AND COALESCE(ib."onHand", 0) <= MAX(COALESCE(dv."reorderLevel", 0), COALESCE(dv."minStockLevel", 0), 0)`;
// "IN_STOCK" < "LOW_STOCK" < "OUT_OF_STOCK" — the string ordering the JS comparator relied on,
// expressed as a rank so the database can sort on it.
const STOCK_RANK_SQL = `(CASE WHEN ${AVAILABLE_QTY_SQL} <= 0 THEN 2 WHEN ${LOW_STOCK_SQL} THEN 1 ELSE 0 END)`;
const AVAILABILITY_RANK_SQL = `(CASE WHEN ${AVAILABLE_QTY_SQL} > 0 THEN 0 ELSE 1 END)`;
/**
 * Localized product name as `resolveLocalizedText` would compute it: first non-blank translation
 * along the locale's fallback chain, else the base Product.name. One LEFT JOIN per fallback
 * language (at most four, usually one or two), each hitting ProductTranslation's
 * [productId, language] unique index.
 */
function buildDisplayNameSql(fallbackLanguages) {
    const joins = fallbackLanguages.map((_, index) => `pt${index}`);
    const parts = joins.map((alias) => `NULLIF(TRIM(${alias}."name"), '')`);
    parts.push(`NULLIF(TRIM(p."name"), '')`);
    return `COALESCE(${parts.join(", ")})`;
}
function buildTranslationJoins(fallbackLanguages) {
    const text = fallbackLanguages
        .map((_, index) => `LEFT JOIN "ProductTranslation" pt${index} ON pt${index}."productId" = p."id" AND pt${index}."language" = ?`)
        .join("\n  ");
    return { text, params: [...fallbackLanguages] };
}
/**
 * Everything a product can be found by, in one lower-case text with a space around every word: its
 * name (also without spaces, so "goodday" finds "Good Day"), slug, names in other languages, brand,
 * category, and the everyday names our catalog knows for it ("doodh").
 */
const SEARCH_TEXT_SQL = searchWords_1.SEARCH_SIGNS.reduce((text, sign) => `REPLACE(${text}, '${sign.replace("'", "''")}', ' ')`, `LOWER(' ' || p."name" || ' ' || p."slug" || ' ' || REPLACE(p."name", ' ', '') || ' '
    || COALESCE((SELECT GROUP_CONCAT(st."name", ' ') FROM "ProductTranslation" st WHERE st."productId" = p."id"), '') || ' '
    || COALESCE((SELECT sb."name" FROM "Brand" sb WHERE sb."id" = p."brandId"), '') || ' '
    || COALESCE((SELECT sc."name" FROM "Category" sc WHERE sc."id" = p."categoryId"), '') || ' '
    || COALESCE((SELECT GROUP_CONCAT(sa."value", ' ') FROM "MasterCatalogItemAlias" sa WHERE sa."masterItemId" = p."masterCatalogItemId"), '') || ' ')`);
/**
 * `column` holds a SEARCH_TEXT_SQL text. Every term has to be in it, as typed or as another word for
 * the same thing. What was typed may be part of a word (three letters or fewer: the start of one, so
 * "oil" is not found in "foil"); other words have to be there whole, or "chai" would find "Chana"
 * through "cha".
 */
function buildSearchMatch(terms, column) {
    // Only signs were typed ("%"): nothing, rather than everything.
    if (terms.length === 0)
        return { text: "0", params: [] };
    const params = [];
    const has = (pattern) => {
        params.push(pattern);
        return `${column} LIKE ?`;
    };
    const text = terms.map(({ typed, others }) => {
        const asTyped = typed.split(" ").map((word) => has(word.length <= 3 ? `% ${word}%` : `%${word}%`));
        const otherwise = others.map((other) => `(${other.split(" ").map((word) => has(`% ${word} %`)).join(" AND ")})`);
        return `(${[`(${asTyped.join(" AND ")})`, ...otherwise].join(" OR ")})`;
    });
    return { text: text.join("\n    AND "), params };
}
/** 0 when the product is, or its category mentions, what was asked for; 1 when its name does; else 2. */
function buildSearchRank(terms) {
    const words = [...new Set(terms.flatMap((term) => [term.typed, ...term.others]))].slice(0, 40);
    const inText = (sql) => `(${words.map(() => `(' ' || REPLACE(REPLACE(LOWER(${sql}), ',', ' '), '-', ' ') || ' ') LIKE ?`).join(" OR ")})`;
    const patterns = words.map((word) => `% ${word} %`);
    return {
        text: `(CASE WHEN ${inText(`COALESCE((SELECT rc."name" FROM "Category" rc WHERE rc."id" = p."categoryId"), '')`)} THEN 0
      WHEN LOWER(TRIM(SUBSTR(p."name", 1, INSTR(p."name" || '(', '(') - 1))) IN (${words.map(() => "?").join(", ")}) THEN 0
      WHEN ${inText(`p."name"`)} THEN 1 ELSE 2 END)`,
        params: [...patterns, ...words, ...patterns],
    };
}
function buildWhere(organizationId, query) {
    const clauses = [`p."organizationId" = ?`, `p."deletedAt" IS NULL`, `p."status" = 'ACTIVE'`, `p."shopOnly" = 0`];
    const params = [organizationId];
    // See buildSearchMatch. The text is worked out once per product (`search_text` in the query below).
    if (query.search?.trim()) {
        const match = buildSearchMatch((0, searchWords_1.parseSearch)(query.search), `sx."text"`);
        clauses.push(match.text);
        params.push(...match.params);
    }
    // BUG FIX (was silent): the previous Prisma `where` spread `...(search ? { OR } : {})` and then
    // `...(category ? { OR } : {})` into the same object literal, so a category or brand filter
    // overwrote the search filter's `OR` key outright and the search term was quietly ignored.
    // Each filter is its own AND-ed clause here, so search + category now compose.
    if (query.category) {
        clauses.push(`(p."categoryId" = ? OR EXISTS (SELECT 1 FROM "Category" c WHERE c."id" = p."categoryId" AND c."slug" = ?))`);
        params.push(query.category, query.category);
    }
    if (query.brand) {
        clauses.push(`(p."brandId" = ? OR EXISTS (SELECT 1 FROM "Brand" b WHERE b."id" = p."brandId" AND b."slug" = ?))`);
        params.push(query.brand, query.brand);
    }
    if (query.vegOnly) {
        clauses.push(`p."foodType" = 'VEG'`);
    }
    if (query.inStockOnly) {
        clauses.push(`${AVAILABLE_QTY_SQL} > 0`);
    }
    return { text: clauses.join("\n    AND "), params };
}
function buildOrderBy(sort, displayNameSql) {
    switch (sort) {
        case "name-asc":
            return `${displayNameSql} COLLATE NOCASE ASC, p."id" ASC`;
        case "price-asc":
            return `ROUND(dv."sellingPrice") ASC, p."name" COLLATE NOCASE ASC, p."id" ASC`;
        case "price-desc":
            return `ROUND(dv."sellingPrice") DESC, p."name" COLLATE NOCASE ASC, p."id" ASC`;
        case "newest":
            return `p."createdAt" DESC, p."id" ASC`;
        case "featured":
        default:
            return `${AVAILABILITY_RANK_SQL} ASC, ${STOCK_RANK_SQL} ASC, ${displayNameSql} COLLATE NOCASE ASC, p."id" ASC`;
    }
}
/**
 * The FROM/JOIN block shared by the page query and the fallback count query.
 *
 * `dv` picks each product's sellable variant exactly as getDefaultVariant does — the one flagged
 * isDefault, else the oldest active one. The JOIN (not LEFT JOIN) onto it also reproduces
 * serializeMarketplaceProduct returning null, and applyCatalogSort dropping it, for a product with
 * no active variant at all.
 */
function buildFrom(organizationId, branchId, translationJoins) {
    return {
        text: `
  FROM "Product" p
  JOIN (
    SELECT v."id" AS "variantId", v."productId", v."sellingPrice", v."reorderLevel", v."minStockLevel",
           ROW_NUMBER() OVER (PARTITION BY v."productId" ORDER BY v."isDefault" DESC, v."createdAt" ASC) AS rn
    FROM "ProductVariant" v
    WHERE v."organizationId" = ? AND v."deletedAt" IS NULL AND v."isActive" = 1 AND v."sellingPrice" >= 0.5
  ) dv ON dv."productId" = p."id" AND dv.rn = 1
  LEFT JOIN "InventoryBalance" ib ON ib."variantId" = dv."variantId" AND ib."branchId" = ?
  ${translationJoins.text}`,
        params: [organizationId, branchId, ...translationJoins.params],
    };
}
async function selectCatalogCandidates(organizationId, query, localeContext, page) {
    const fallbackLanguages = localeContext.fallbackLanguages.slice(0, 4);
    const displayNameSql = buildDisplayNameSql(fallbackLanguages);
    const translationJoins = buildTranslationJoins(fallbackLanguages);
    const from = buildFrom(organizationId, query.branchId, translationJoins);
    const where = buildWhere(organizationId, query);
    const searching = Boolean(query.search?.trim());
    const terms = (0, searchWords_1.parseSearch)(query.search ?? "");
    // MATERIALIZED, or SQLite works the text out again for every word it looks for.
    const searchText = searching
        ? {
            text: `WITH search_text AS MATERIALIZED (
    SELECT p."id" AS "productId", ${SEARCH_TEXT_SQL} AS "text"
    FROM "Product" p WHERE p."organizationId" = ? AND p."deletedAt" IS NULL AND p."status" = 'ACTIVE' AND p."shopOnly" = 0
  ) `,
            params: [organizationId],
        }
        : { text: "", params: [] };
    const searchJoin = searching ? `\n  JOIN search_text sx ON sx."productId" = p."id"` : "";
    // A search lists the thing itself first; the other sorts are the customer's own choice.
    const rank = terms.length > 0 && query.sort === "featured" ? buildSearchRank(terms) : null;
    const sql = `${searchText.text}SELECT p."id" AS "id", COUNT(*) OVER () AS "totalItems"${from.text}${searchJoin}
  WHERE ${where.text}
  ORDER BY ${rank ? `${rank.text} ASC, ` : ""}${buildOrderBy(query.sort, displayNameSql)}
  LIMIT ? OFFSET ?`;
    const rows = await prisma_1.prisma.$queryRawUnsafe(sql, ...searchText.params, ...from.params, ...where.params, ...(rank?.params ?? []), page.take, page.skip);
    if (rows.length > 0) {
        return {
            productIds: rows.map((row) => row.id),
            totalItems: Number(rows[0].totalItems),
        };
    }
    // An empty page past the first one tells us nothing about the total (the window function needs
    // at least one row), so fall back to a dedicated COUNT. Page 1 coming back empty genuinely means
    // zero matches, and costs no extra round trip.
    if (page.skip === 0) {
        return { productIds: [], totalItems: 0 };
    }
    const countRows = await prisma_1.prisma.$queryRawUnsafe(`${searchText.text}SELECT COUNT(*) AS "totalItems"${from.text}${searchJoin}
  WHERE ${where.text}`, ...searchText.params, ...from.params, ...where.params);
    return { productIds: [], totalItems: Number(countRows[0]?.totalItems ?? 0) };
}
// Enough to put the best ones first here; only those few are then read in full.
const HITS_READ_PER_SHOP = 60;
const shopValues = (shops) => shops.map(() => "(?, ?)").join(", ");
const shopParams = (shops) => shops.flatMap((shop) => [shop.organizationId, shop.branchId]);
/**
 * One search over many shops, in one query. NearCart used to ask for each nearby shop's catalog on
 * its own: about 11 queries a shop, so 90 for one search with eight shops around.
 */
async function searchShops(shops, search, only) {
    const terms = (0, searchWords_1.parseSearch)(search);
    if (shops.length === 0 || terms.length === 0)
        return [];
    const match = buildSearchMatch(terms, `st."text"`);
    const rank = buildSearchRank(terms);
    const rows = await prisma_1.prisma.$queryRawUnsafe(`WITH shop("organizationId", "branchId") AS (VALUES ${shopValues(shops)}),
  search_text AS MATERIALIZED (
    SELECT p."id" AS "productId", ${SEARCH_TEXT_SQL} AS "text"
    FROM "Product" p
    WHERE p."organizationId" IN (SELECT "organizationId" FROM shop) AND p."deletedAt" IS NULL AND p."status" = 'ACTIVE' AND p."shopOnly" = 0${only.vegOnly ? ` AND p."foodType" = 'VEG'` : ""}
  ),
  hit AS MATERIALIZED (SELECT st."productId" FROM search_text st WHERE ${match.text}),
  dv AS (
    SELECT v."id" AS "variantId", v."productId", v."reorderLevel", v."minStockLevel",
           ROW_NUMBER() OVER (PARTITION BY v."productId" ORDER BY v."isDefault" DESC, v."createdAt" ASC) AS rn
    FROM "ProductVariant" v
    WHERE v."productId" IN (SELECT "productId" FROM hit) AND v."deletedAt" IS NULL AND v."isActive" = 1 AND v."sellingPrice" >= 0.5
  ),
  ranked AS (
    SELECT p."id" AS "id", p."name" AS "name", shop."organizationId", shop."branchId",
           (SELECT c."name" FROM "Category" c WHERE c."id" = p."categoryId") AS "categoryName",
           COUNT(*) OVER (PARTITION BY shop."branchId") AS "totalItems",
           ROW_NUMBER() OVER (PARTITION BY shop."branchId" ORDER BY ${rank.text} ASC, ${AVAILABILITY_RANK_SQL} ASC, ${STOCK_RANK_SQL} ASC, p."name" COLLATE NOCASE ASC, p."id" ASC) AS "place"
    FROM hit
    JOIN "Product" p ON p."id" = hit."productId"
    JOIN shop ON shop."organizationId" = p."organizationId"
    JOIN dv ON dv."productId" = p."id" AND dv.rn = 1
    LEFT JOIN "InventoryBalance" ib ON ib."variantId" = dv."variantId" AND ib."branchId" = shop."branchId"
    ${only.inStockOnly ? `WHERE ${AVAILABLE_QTY_SQL} > 0` : ""}
  )
  SELECT "id", "name", "organizationId", "branchId", "categoryName", "totalItems" FROM ranked
  WHERE "place" <= ${HITS_READ_PER_SHOP} ORDER BY "branchId", "place"`, ...shopParams(shops), ...match.params, ...rank.params);
    return rows.map((row) => ({ ...row, totalItems: Number(row.totalItems) }));
}
/** The shops of these that are open for business here, with the language each one writes in. */
async function findLiveShops(shops) {
    if (shops.length === 0)
        return [];
    return prisma_1.prisma.$queryRawUnsafe(`WITH shop("organizationId", "branchId") AS (VALUES ${shopValues(shops)})
  SELECT o."id" AS "organizationId", b."id" AS "branchId", o."defaultLanguage" AS "defaultLanguage"
  FROM shop
  JOIN "Organization" o ON o."id" = shop."organizationId" AND o."deletedAt" IS NULL AND o."status" = 'ACTIVE'
  JOIN "Branch" b ON b."id" = shop."branchId" AND b."organizationId" = o."id" AND b."deletedAt" IS NULL AND b."isActive" = 1`, ...shopParams(shops));
}
/** The words these shops use, to put typing slips right with (see correctSearch). */
async function listShopWords(shops) {
    const organizationIds = [...new Set(shops.map((shop) => shop.organizationId))];
    if (organizationIds.length === 0)
        return [];
    const rows = await prisma_1.prisma.$queryRawUnsafe(`SELECT DISTINCT p."name" || ' ' || COALESCE(b."name", '') || ' ' || COALESCE(c."name", '') AS "words"
  FROM "Product" p LEFT JOIN "Brand" b ON b."id" = p."brandId" LEFT JOIN "Category" c ON c."id" = p."categoryId"
  WHERE p."organizationId" IN (${organizationIds.map(() => "?").join(", ")}) AND p."deletedAt" IS NULL AND p."status" = 'ACTIVE' AND p."shopOnly" = 0
  LIMIT 5000`, ...organizationIds);
    return rows.map((row) => row.words);
}
/**
 * The shop searching its own products, also hidden ones: the same everyday words customers use, plus
 * a piece of a barcode, SKU or variant name. A scanned barcode comes first, then the closest names.
 */
async function searchOwnProducts(organizationId, query) {
    const typed = query.search.trim().toLowerCase();
    if (!typed)
        return { ids: [], totalItems: 0 };
    const terms = (0, searchWords_1.parseSearch)(query.search);
    const match = buildSearchMatch(terms, `s."text"`);
    const rank = terms.length > 0 ? buildSearchRank(terms) : null;
    const variant = (test) => `EXISTS (SELECT 1 FROM "ProductVariant" v WHERE v."productId" = p."id" AND v."deletedAt" IS NULL AND (${test}))`;
    const filters = [
        ...(query.status ? [{ text: `p."status" = ?`, params: [query.status] }] : []),
        ...(query.categoryId ? [{ text: `p."categoryId" = ?`, params: [query.categoryId] }] : []),
        ...(query.brandId ? [{ text: `p."brandId" = ?`, params: [query.brandId] }] : []),
        ...(query.hasVariants !== undefined ? [{ text: `p."hasVariants" = ?`, params: [query.hasVariants ? 1 : 0] }] : []),
    ];
    const rows = await prisma_1.prisma.$queryRawUnsafe(`WITH s AS MATERIALIZED (
    SELECT p."id" AS "productId", ${SEARCH_TEXT_SQL} AS "text"
    FROM "Product" p WHERE p."organizationId" = ? AND p."deletedAt" IS NULL
  )
  SELECT p."id" AS "id", COUNT(*) OVER () AS "totalItems"
  FROM "Product" p JOIN s ON s."productId" = p."id"
  WHERE ((${match.text})
      OR INSTR(LOWER(p."name"), ?) > 0
      OR ${variant(`INSTR(LOWER(v."name"), ?) > 0 OR INSTR(LOWER(v."sku"), ?) > 0 OR INSTR(LOWER(COALESCE(v."barcode", '')), ?) > 0
        OR EXISTS (SELECT 1 FROM "ProductVariantTranslation" vt WHERE vt."variantId" = v."id" AND INSTR(LOWER(vt."name"), ?) > 0)`)})
    ${filters.map((filter) => `AND ${filter.text}`).join("\n    ")}
  ORDER BY (CASE WHEN ${variant(`LOWER(v."sku") = ? OR LOWER(COALESCE(v."barcode", '')) = ?`)} THEN 0 ELSE 1 END),
    ${rank ? `${rank.text},` : ""} (p."status" = 'ACTIVE') DESC, p."createdAt" DESC, p."id"
  LIMIT ? OFFSET ?`, organizationId, ...match.params, ...Array.from({ length: 5 }, () => typed), ...filters.flatMap((filter) => filter.params), typed, typed, ...(rank?.params ?? []), query.limit, query.offset ?? 0);
    return { ids: rows.map((row) => row.id), totalItems: Number(rows[0]?.totalItems ?? 0) };
}
