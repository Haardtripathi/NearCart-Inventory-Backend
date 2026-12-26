import type { SheetRow } from "../../utils/spreadsheet";

export const PRICE_LIST_FIELDS = ["name", "size", "barcode", "code", "price", "mrp", "cost", "stock"] as const;
export type PriceListField = (typeof PRICE_LIST_FIELDS)[number];
/** Which column holds what; a field that isn't in the file is missing. */
export type PriceListColumns = Partial<Record<PriceListField, number>>;

/** What billing programs (Tally, Vyapar, Marg, Busy) and shopkeepers write above their columns. The first match wins. */
const HEADINGS: Record<PriceListField, RegExp[]> = {
  barcode: [/^(bar ?code|ean|upc|gtin)\b/, /\bbar ?code\b/, /बारकोड|બારકોડ/],
  mrp: [/^m ?r ?p\b/, /\bmrp\b/, /एमआरपी|એમઆરપી/],
  cost: [/^(purchase|buying|cost|landing)( (price|rate|cost))?$/, /^net (price|rate|cost)\b/, /\b(purchase|buying|cost|landing) (price|rate)\b/, /^p ?rate$/, /खरीद|ખરીદ/],
  price: [/^(sale|sales|selling|retail|sell|offer|our) (price|rate)\b/, /^selling$/, /\b(sale|sales|selling|retail) (price|rate)\b/, /^s ?rate$/, /^(price|rate)\b/, /\b(price|rate)\b/, /^(भाव|कीमत|दाम|रेट|मूल्य)|બિક્રી|વેચાણ|^(ભાવ|કિંમત|રેટ)/],
  stock: [/^(closing|current|available|in|on hand)? ?(stock|qty|quantity|balance)\b/, /\b(stock|qty|quantity)\b/, /स्टॉक|मात्रा|સ્ટોક|જથ્થો/],
  size: [/^(pack|pack size|size|packing|weight|unit size|variant|pack of)\b/, /^(साइज़?|वज़?न)|સાઇઝ|વજન/],
  code: [/^(sku|item code|product code|code|item no|article)\b/],
  name: [/^(items?|products?|particulars|description|goods|name|article)( (names?|description|title|details))?$/, /\bname\b/, /नाम|सामान|वस्तु|નામ|વસ્તુ/],
};

/** "GST rate", "Stock value", "Brand name": words we look for, but not what they mean here. */
const OTHER_COLUMN = /^(tax|c?gst|sgst|igst|hsn|disc|discount)\b|\b(value|amount|group|category|brand|supplier|vendor|company|type|date)\b/;

const heading = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();

function readHeadings(row: SheetRow): PriceListColumns {
  const columns: PriceListColumns = {};
  const used = new Set<number>();
  for (const field of Object.keys(HEADINGS) as PriceListField[]) {
    for (const pattern of HEADINGS[field]) {
      const index = row.findIndex((cell, column) => !used.has(column) && cell.length <= 40 && !OTHER_COLUMN.test(heading(cell)) && pattern.test(heading(cell)));
      if (index < 0) continue;
      columns[field] = index;
      used.add(index);
      break;
    }
  }
  return columns;
}

/** The row with the column names (after a shop name, an address, a date…) and what they mean. */
export function findColumns(rows: SheetRow[]): { headerRow: number; columns: PriceListColumns } {
  let best = { headerRow: -1, columns: {} as PriceListColumns, found: 0 };
  rows.slice(0, 20).forEach((row, index) => {
    // A row with an amount in it is a product already: "Rate cutter, 45".
    if (row.some((cell) => /^[₹\d][\d.,]*$/.test(cell))) return;
    const columns = readHeadings(row);
    const found = Object.keys(columns).length;
    if (found > best.found) best = { headerRow: index, columns, found };
  });
  return best.found >= 2 ? { headerRow: best.headerRow, columns: best.columns } : { headerRow: -1, columns: {} };
}

/** "₹ 1,250.00", "Rs. 45/-", "12 PCS", "(3.00)" as a number; null when there is none. */
export function readAmount(text: string | undefined): number | null {
  if (!text) return null;
  const cleaned = text.replace(/^\s*(₹|rs\.?|inr)\s*/i, "").replace(/,/g, "").trim();
  const found = /^(\()?(-?\d+(?:\.\d+)?|-?\.\d+)/.exec(cleaned);
  if (!found) return null;
  const amount = Number(found[2]);
  return found[1] ? -amount : amount;
}

/** Digits only; null for what Excel cut short ("8.90106E+12" is no barcode any more). */
export function readBarcode(text: string | undefined): string | null {
  if (!text) return null;
  const digits = text.replace(/^'/, "").replace(/[\s-]/g, "");
  return /^\d{8,14}$/.test(digits) ? digits : null;
}

const UNITS: Array<[RegExp, string]> = [
  [/(\d)\s*(?:kgs?|kilos?|kilograms?)\b/g, "$1kg "],
  [/(\d)\s*(?:gms?|grams?|grm|gr|g)\b/g, "$1g "],
  [/(\d)\s*(?:mls?|millilitres?|milliliters?)\b/g, "$1ml "],
  [/(\d)\s*(?:ltrs?|litres?|liters?|lts?|l)\b/g, "$1l "],
  [/(\d)\s*(?:pcs?|pieces?|nos?|units?|n)\b/g, "$1pcs "],
];

/** The same for "Amul Butter 500 gm" and "AMUL BUTTER - 500g": the words, in any order. */
export function nameKey(text: string): string {
  let key = text.normalize("NFKC").toLowerCase().replace(/(\d)\.0+\b/g, "$1");
  for (const [pattern, unit] of UNITS) key = key.replace(pattern, unit);
  return [...new Set(key.replace(/(\d)\.(\d)/g, "$1_$2").split(/[^\p{L}\p{M}\p{N}_]+/u).filter(Boolean))].sort().join(" ");
}
