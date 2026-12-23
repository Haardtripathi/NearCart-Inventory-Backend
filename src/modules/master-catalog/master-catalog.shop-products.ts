import type { DbClient } from "../../types/prisma";
import { getMasterVariantTemplateId } from "../../utils/masterCatalog";

/** One size (variant) this shop sells, with the catalog item and size it came from. */
export interface ShopVariantRow {
  productId: string;
  productName: string;
  masterItemId: string | null;
  hasVariants: boolean;
  /** Null only for a product without any size left. */
  variantId: string | null;
  variantName: string | null;
  barcode: string | null;
  isDefault: boolean;
  templateId: string | null;
}

interface MasterItemForMatching {
  id: string;
  variantTemplates: Array<{ id: string; name: string; barcode: string | null }>;
}

/**
 * The shop's live products that came from these catalog items, plus anything it sells under one of
 * these barcodes (the same goods typed in by hand). Oldest product first.
 *
 * One raw statement instead of three Prisma ones: every statement is a round trip to the remote
 * database, and this runs on each catalog page and inside the cart's transaction.
 */
export async function loadShopVariants(
  db: DbClient,
  organizationId: string,
  masterItemIds: string[],
  barcodes: string[],
): Promise<ShopVariantRow[]> {
  if (masterItemIds.length === 0 && barcodes.length === 0) {
    return [];
  }

  const columns = `p."id" AS "productId", p."name" AS "productName", p."masterCatalogItemId" AS "masterItemId",
    p."hasVariants" AS "hasVariants", p."createdAt" AS "productCreatedAt", v."id" AS "variantId", v."name" AS "variantName",
    v."barcode" AS "barcode", v."isDefault" AS "isDefault", v."metadata" AS "metadata", v."createdAt" AS "variantCreatedAt"`;

  const rows = await db.$queryRawUnsafe<
    Array<Omit<ShopVariantRow, "templateId" | "hasVariants" | "isDefault"> & {
      hasVariants: unknown;
      isDefault: unknown;
      metadata: unknown;
    }>
  >(
    `SELECT ${columns}
     FROM "Product" p LEFT JOIN "ProductVariant" v ON v."productId" = p."id" AND v."deletedAt" IS NULL
     WHERE p."organizationId" = ? AND p."deletedAt" IS NULL AND p."masterCatalogItemId" IN (SELECT "value" FROM json_each(?))
     UNION
     SELECT ${columns}
     FROM "ProductVariant" v JOIN "Product" p ON p."id" = v."productId" AND p."deletedAt" IS NULL
     WHERE v."organizationId" = ? AND v."deletedAt" IS NULL AND v."barcode" IN (SELECT "value" FROM json_each(?))
     ORDER BY "productCreatedAt", "productId", "isDefault" DESC, "variantCreatedAt", "variantId"`,
    organizationId,
    JSON.stringify(masterItemIds),
    organizationId,
    JSON.stringify(barcodes),
  );

  return rows.map((row) => ({
    productId: row.productId,
    productName: row.productName,
    masterItemId: row.masterItemId,
    hasVariants: Boolean(row.hasVariants),
    variantId: row.variantId,
    variantName: row.variantName,
    barcode: row.barcode,
    isDefault: Boolean(row.isDefault),
    templateId: getMasterVariantTemplateId(row.metadata),
  }));
}

export function collectBarcodes(items: MasterItemForMatching[]): string[] {
  return Array.from(
    new Set(
      items.flatMap((item) => item.variantTemplates.flatMap((template) => (template.barcode ? [template.barcode] : []))),
    ),
  );
}

function sameName(left: string | null, right: string) {
  const normalize = (value: string) => value.toLowerCase().replace(/\s+/g, "");
  return left !== null && normalize(left) === normalize(right);
}

/** Which sizes of a catalog item the shop already sells, and as which of its own variants. */
export function matchMasterItemToShop(item: MasterItemForMatching, rows: ShopVariantRow[]) {
  const linked = rows.filter((row) => row.masterItemId === item.id);
  const variantByTemplateId = new Map<string, ShopVariantRow>();
  const usedVariantIds = new Set<string>();

  const assign = (templateId: string, row: ShopVariantRow | undefined) => {
    if (row?.variantId && !variantByTemplateId.has(templateId) && !usedVariantIds.has(row.variantId)) {
      variantByTemplateId.set(templateId, row);
      usedVariantIds.add(row.variantId);
    }
  };

  for (const template of item.variantTemplates) {
    assign(template.id, linked.find((row) => row.templateId === template.id));
  }

  // Products added before sizes were recorded, or whose size id is gone from the catalog.
  const templateIds = new Set(item.variantTemplates.map((template) => template.id));
  const unknown = linked.filter((row) => row.variantId && !(row.templateId && templateIds.has(row.templateId)));

  for (const template of item.variantTemplates) {
    assign(template.id, unknown.find((row) => sameName(row.variantName, template.name)));
  }

  if (item.variantTemplates.length === 1 && linked.length === 1) {
    assign(item.variantTemplates[0]!.id, unknown[0]);
  }

  for (const template of item.variantTemplates) {
    if (template.barcode) {
      assign(template.id, rows.find((row) => row.barcode === template.barcode));
    }
  }

  const product = linked[0] ?? null;
  const productId = product?.productId ?? variantByTemplateId.values().next().value?.productId ?? null;

  return {
    /** The shop's product made from this item: new sizes join it. */
    product,
    productRows: product ? linked.filter((row) => row.productId === product.productId) : [],
    variantByTemplateId,
    inShop: productId ? { productId, variantTemplateIds: Array.from(variantByTemplateId.keys()) } : null,
  };
}
