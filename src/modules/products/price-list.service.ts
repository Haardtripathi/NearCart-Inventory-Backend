import { AuditAction, Prisma, ProductStatus, ProductType } from "@prisma/client";

import { prisma } from "../../config/prisma";
import { ApiError } from "../../utils/ApiError";
import { toDecimal } from "../../utils/decimal";
import { assertBranchInOrg } from "../../utils/guards";
import { toJsonValue } from "../../utils/json";
import type { LocaleContext } from "../../utils/localization";
import { copyPricesToSizes, SIZE_PRICE_MESSAGE } from "../../utils/looseSizes";
import { readSpreadsheet } from "../../utils/spreadsheet";
import { createAdjustment } from "../inventory/inventory.service";
import { importMasterCatalogCart } from "../master-catalog/master-catalog.cart.service";
import { findColumns, nameKey, PRICE_LIST_FIELDS, readAmount, readBarcode, type PriceListColumns } from "./price-list.columns";
import { createProduct } from "./products.service";

export const MAX_PRICE_LIST_LINES = 3000;
const NOTE = "From a price list";

interface ShopItem {
  variantId: string;
  name: string;
  size: string;
  price: number;
  mrp: number | null;
  cost: number;
  /** A size of loose goods: its price and stock come from the full size. */
  follows: boolean;
  /** null = this product's stock isn't counted. */
  stock: number | null;
}

/** Everything the shop sells, to look up by barcode, code or name. */
async function loadShopItems(organizationId: string, branchId: string) {
  const variants = await prisma.productVariant.findMany({
    where: { organizationId, deletedAt: null, isActive: true, product: { deletedAt: null, status: { not: ProductStatus.ARCHIVED } } },
    select: {
      id: true, name: true, sku: true, barcode: true, sellingPrice: true, mrp: true, costPrice: true, productId: true, stockVariantId: true,
      product: { select: { name: true, trackInventory: true } },
      balances: { where: { branchId }, select: { onHand: true } },
    },
  });
  const sizes = new Map<string, number>();
  for (const { productId } of variants) sizes.set(productId, (sizes.get(productId) ?? 0) + 1);

  const byBarcode = new Map<string, ShopItem>();
  const byCode = new Map<string, ShopItem>();
  const byId = new Map<string, ShopItem>();
  const byName = new Map<string, ShopItem | "SEVERAL">();
  const addName = (text: string, item: ShopItem) => {
    const key = nameKey(text);
    const known = byName.get(key);
    if (key) byName.set(key, known && known !== item ? "SEVERAL" : item);
  };
  for (const variant of variants) {
    const size = /^(default|standard)$/i.test(variant.name) || variant.name === variant.product.name ? "" : variant.name;
    const item: ShopItem = {
      variantId: variant.id, name: variant.product.name, size,
      price: variant.sellingPrice.toNumber(), mrp: variant.mrp?.toNumber() ?? null, cost: variant.costPrice.toNumber(),
      follows: Boolean(variant.stockVariantId),
      stock: variant.product.trackInventory ? (variant.balances[0]?.onHand.toNumber() ?? 0) : null,
    };
    byId.set(variant.id, item);
    if (variant.barcode) byBarcode.set(variant.barcode, item);
    byCode.set(variant.sku.toLowerCase(), item);
    addName(`${variant.product.name} ${size}`, item);
    // The size may be left out when there is only one.
    if (size && sizes.get(variant.productId) === 1) addName(variant.product.name, item);
  }
  return { byBarcode, byCode, byId, byName };
}

async function loadCatalogByBarcode(barcodes: string[]) {
  const found = new Map<string, { masterItemId: string; variantTemplateId: string; name: string; size: string }>();
  for (let i = 0; i < barcodes.length; i += 500) {
    const templates = await prisma.masterCatalogVariantTemplate.findMany({
      where: { barcode: { in: barcodes.slice(i, i + 500) }, isActive: true, masterItem: { isActive: true } },
      select: { id: true, name: true, barcode: true, masterItem: { select: { id: true, canonicalName: true } } },
    });
    for (const { id, name, barcode, masterItem } of templates) {
      found.set(barcode!, { masterItemId: masterItem.id, variantTemplateId: id, name: masterItem.canonicalName, size: name });
    }
  }
  return found;
}

/**
 * Reads the file and says what it would change, line by line; nothing is saved. A line belongs to a
 * product by barcode, by code, or by exactly the same words. Never by a guess: a wrong match would
 * put one product's price on another.
 */
export async function readPriceList(organizationId: string, branchId: string, file: Buffer, chosen?: PriceListColumns) {
  await assertBranchInOrg(prisma, organizationId, branchId);
  const rows = readSpreadsheet(file, MAX_PRICE_LIST_LINES + 21);
  if (!rows.some((row) => row.length > 0)) throw ApiError.badRequest("There is nothing in this file.");
  const { headerRow, columns: found } = findColumns(rows);
  const columns = chosen ?? found;
  const width = Math.max(...rows.slice(0, 30).map((row) => row.length));
  const sample = rows.slice(headerRow + 1).find((row) => row.length > 0) ?? [];
  const headings = Array.from({ length: width }, (_, index) => ({ title: rows[headerRow]?.[index] || `Column ${index + 1}`, example: sample[index] ?? "" }));
  const canMatch = [columns.name, columns.barcode, columns.code].some((column) => column !== undefined);
  const hasAmounts = [columns.price, columns.mrp, columns.stock].some((column) => column !== undefined);
  // The shop says which column is which; the app shows these headings.
  if (!canMatch || !hasAmounts) return { headings, columns, lines: [], needsColumns: true, cutOff: false };

  const shop = await loadShopItems(organizationId, branchId);
  const seen = new Map<string, number>();
  const data = rows.slice(headerRow + 1);
  const lines = data.slice(0, MAX_PRICE_LIST_LINES).flatMap((row, index) => {
    const cell = (field: (typeof PRICE_LIST_FIELDS)[number]) => (columns[field] === undefined ? "" : (row[columns[field]!] ?? ""));
    const barcode = readBarcode(cell("barcode"));
    const name = cell("name").slice(0, 200);
    const size = cell("size").slice(0, 100);
    const code = cell("code").toLowerCase();
    if (!name && !barcode && !code) return [];
    const amounts = { price: readAmount(cell("price")), mrp: readAmount(cell("mrp")), cost: readAmount(cell("cost")), stock: readAmount(cell("stock")) };
    // "Total", a page number, a group name between the products.
    if (Object.values(amounts).every((amount) => amount === null)) return [];
    if (!barcode && /^(grand |sub ?)?total\b/i.test(name)) return [];

    const byName = shop.byName.get(nameKey(`${name} ${size}`));
    const match = (barcode && shop.byBarcode.get(barcode)) || (code && shop.byCode.get(code)) || (name && byName !== "SEVERAL" && byName) || null;
    const notes: string[] = [];
    // Only an MRP in the list: that is the price.
    const price = positive(amounts.price) ?? (columns.price === undefined ? positive(amounts.mrp) : null);
    const mrp = positive(amounts.mrp);
    let problem: string | null = null;
    const limit = mrp ?? match?.mrp ?? null;
    if (price !== null && limit !== null && price > limit) problem = `The price ₹${price} is above the MRP ₹${limit}.`;
    if (!match && byName === "SEVERAL") problem ??= "You have more than one product with this name.";
    if (match?.follows) problem ??= SIZE_PRICE_MESSAGE;
    if (!match && !name) problem ??= "You don't have this product, and the list has no name for it.";
    if (!match && price === null) problem ??= "No price for this new product.";
    if (amounts.stock !== null && amounts.stock < 0) notes.push("The stock is below 0 in the file, so it is left as it is.");
    if (match?.stock === null && amounts.stock !== null) notes.push("You don't count the stock of this product.");

    const key = match?.variantId ?? barcode ?? nameKey(`${name} ${size}`);
    const earlier = seen.get(key);
    if (earlier) problem ??= `The same product as line ${earlier}.`;
    else seen.set(key, headerRow + index + 2);

    return [{
      line: headerRow + index + 2, name, size, barcode, price, mrp,
      cost: positive(amounts.cost),
      stock: amounts.stock !== null && amounts.stock >= 0 && match?.stock !== null ? amounts.stock : null,
      match, catalogName: null as string | null, problem, note: notes[0] ?? null,
    }];
  });

  const catalog = await loadCatalogByBarcode([...new Set(lines.flatMap((line) => (!line.match && line.barcode ? [line.barcode] : [])))]);
  for (const line of lines) {
    const entry = !line.match && line.barcode ? catalog.get(line.barcode) : undefined;
    if (entry) {
      line.catalogName = `${entry.name} ${entry.size}`.trim();
      if (line.problem?.startsWith("You don't have")) line.problem = null;
    }
  }
  return { headings, columns, lines, needsColumns: false, cutOff: data.slice(MAX_PRICE_LIST_LINES).some((row) => row.length > 0) };
}

const positive = (amount: number | null) => (amount !== null && amount > 0 ? Math.round(amount * 100) / 100 : null);

interface PriceListLine {
  line: number;
  variantId?: string;
  name: string;
  size: string;
  barcode?: string | null;
  price?: number | null;
  mrp?: number | null;
  cost?: number | null;
  stock?: number | null;
}

/** Saves the lines the shop ticked. A line that can't be saved is named; the others are saved. Sending the same lines again changes nothing. */
export async function applyPriceList(organizationId: string, actorUserId: string, branchId: string, lines: PriceListLine[], localeContext: LocaleContext) {
  await assertBranchInOrg(prisma, organizationId, branchId);
  const [shop, catalog] = await Promise.all([
    loadShopItems(organizationId, branchId),
    loadCatalogByBarcode(lines.flatMap((line) => (!line.variantId && line.barcode ? [line.barcode] : []))),
  ]);
  const failed: Array<{ line: number; message: string }> = [];
  const fail = (line: PriceListLine, error: unknown) => {
    if (!(error instanceof ApiError)) console.warn("[price-list] line not saved:", error);
    failed.push({ line: line.line, message: error instanceof ApiError ? error.message : "Not saved. Try again." });
  };
  let added = 0;

  const known: Array<{ line: PriceListLine; item: ShopItem }> = [];
  for (const line of lines) {
    // A new product sent twice is there the second time.
    const byName = line.name ? shop.byName.get(nameKey(`${line.name} ${line.size}`)) : undefined;
    const item = line.variantId ? shop.byId.get(line.variantId) : ((line.barcode && shop.byBarcode.get(line.barcode)) || (byName !== "SEVERAL" && byName) || undefined);
    if (item) known.push({ line, item });
    else if (line.variantId) fail(line, ApiError.badRequest("This product is gone."));
    else {
      try {
        await addProduct(line);
        added += 1;
      } catch (error) {
        fail(line, error);
      }
    }
  }

  const changes = known.flatMap(({ line, item }) => {
    if (item.follows) {
      fail(line, ApiError.badRequest(SIZE_PRICE_MESSAGE));
      return [];
    }
    const price = line.price ?? item.price;
    const mrp = line.mrp ?? item.mrp;
    if (line.price !== null && line.price !== undefined && line.price < 1) {
      fail(line, ApiError.badRequest("The price must be at least ₹1."));
      return [];
    }
    if (mrp !== null && mrp > 0 && price > mrp) {
      fail(line, ApiError.badRequest(`The price ₹${price} is above the MRP ₹${mrp}.`));
      return [];
    }
    const before = { sellingPrice: item.price, mrp: item.mrp, costPrice: item.cost };
    const after = { sellingPrice: price, mrp, costPrice: line.cost ?? item.cost };
    return [{ line, item, before, after, isNew: JSON.stringify(before) !== JSON.stringify(after) }];
  });
  const priced = changes.filter((change) => change.isNew);
  if (priced.length > 0) {
    await prisma.$transaction(
      async (tx) => {
        for (const { item, after } of priced) {
          await tx.productVariant.updateMany({ where: { id: item.variantId, organizationId, deletedAt: null }, data: after });
        }
        await copyPricesToSizes(tx, priced.map(({ item }) => item.variantId));
        await tx.auditLog.createMany({
          data: priced.map(({ item, before, after }) => ({
            organizationId, actorUserId, action: AuditAction.UPDATE, entityType: "ProductVariant", entityId: item.variantId,
            before: toJsonValue(before), after: toJsonValue({ ...after, note: NOTE }),
          })),
        });
      },
      { maxWait: 10_000, timeout: 30_000 },
    );
  }

  const changed = new Set(priced.map(({ line }) => line.line));
  for (const { line, item } of changes) {
    if (line.stock === null || line.stock === undefined || item.stock === null) continue;
    const difference = toDecimal(line.stock).toDecimalPlaces(3).minus(item.stock);
    if (difference.isZero()) continue;
    try {
      await createAdjustment(organizationId, actorUserId, {
        branchId, variantId: item.variantId, quantity: difference.abs().toString(), direction: difference.isPositive() ? "IN" : "OUT", note: NOTE,
      });
      changed.add(line.line);
    } catch (error) {
      changed.delete(line.line);
      fail(line, error);
    }
  }
  return { added, changed: changed.size, same: lines.length - added - changed.size - failed.length, failed };

  async function addProduct(line: PriceListLine) {
    if (!line.price || line.price < 1) throw ApiError.badRequest("The price must be at least ₹1.");
    if (line.mrp && line.price > line.mrp) throw ApiError.badRequest(`The price ₹${line.price} is above the MRP ₹${line.mrp}.`);
    const entry = line.barcode ? catalog.get(line.barcode) : undefined;
    if (entry) {
      const { masterItemId, variantTemplateId } = entry;
      const { results } = await importMasterCatalogCart(organizationId, actorUserId, {
        branchId, lines: [{ masterItemId, variantTemplateId, sellingPrice: line.price, mrp: line.mrp, costPrice: line.cost, openingStock: line.stock }],
      });
      if (results[0]?.status !== "ADDED") throw ApiError.badRequest(results[0]?.reason ?? "Not saved. Try again.");
      return;
    }
    if (!line.name) throw ApiError.badRequest("This product has no name.");
    const { variants } = await createProduct(
      organizationId,
      actorUserId,
      {
        name: line.name, productType: ProductType.SIMPLE, skipAutoTranslate: true,
        defaultVariant: {
          name: line.size || undefined, sku: line.barcode ?? `LIST-${Date.now().toString(36)}-${line.line}`.toUpperCase(), barcode: line.barcode ?? undefined,
          costPrice: line.cost ?? 0, sellingPrice: line.price, mrp: line.mrp ?? undefined,
        },
      },
      localeContext,
    );
    if (line.stock) {
      await createAdjustment(organizationId, actorUserId, { branchId, variantId: variants[0]!.id, quantity: new Prisma.Decimal(line.stock).toDecimalPlaces(3).toString(), direction: "IN", note: NOTE });
    }
  }
}
