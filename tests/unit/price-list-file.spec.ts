import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { findColumns, nameKey, readAmount, readBarcode } from "../../src/modules/products/price-list.columns";
import { readSpreadsheet } from "../../src/utils/spreadsheet";

const fixture = (name: string) => readFileSync(path.join(__dirname, "../fixtures", name));
const csv = (text: string) => readSpreadsheet(Buffer.from(text), 100);

describe("reading a price list file", () => {
  it.each(["price-list.xlsx", "price-list.csv"])("%s, with a shop name above the columns", (name) => {
    const rows = readSpreadsheet(fixture(name), 100);
    expect(findColumns(rows)).toEqual({ headerRow: 3, columns: { name: 1, barcode: 2, price: 3, mrp: 4, stock: 5 } });
    expect(rows[4]![1]).toBe("Amul Butter 500 gm");
    expect(readBarcode(rows[4]![2])).toBe("8901262010016");
    expect(readAmount(rows[4]![3])).toBe(1250.5);
    expect(readAmount(rows[4]![5])).toBe(12);
    expect(rows[5]![1]).toBe('Tata "Salt" 1kg');
  });

  it("other ways to write a CSV", () => {
    expect(csv("Item;Rate\nMilk;27,5\n")).toEqual([["Item", "Rate"], ["Milk", "27,5"]]);
    expect(csv('Item\tRate\r\n"Milk\nfull"\t27\r\n')).toEqual([["Item", "Rate"], ["Milk\nfull", "27"]]);
    expect(readSpreadsheet(Buffer.from("\ufeffनाम,भाव\nदूध,27", "utf16le"), 9)).toEqual([["नाम", "भाव"], ["दूध", "27"]]);
    expect(readSpreadsheet(Buffer.from("Item,Rate\nCaf\xe9,27", "latin1"), 9)[1]).toEqual(["Café", "27"]);
  });

  it("says so when the file is something else", () => {
    for (const file of [Buffer.alloc(0), Buffer.from("%PDF-1.4"), Buffer.from("<html><table>"), Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 1, 2]), fixture("price-list.xlsx").subarray(0, 3000)]) {
      expect(() => readSpreadsheet(file, 10)).toThrow(/empty|can't read|old Excel/);
    }
  });

  it.each([
    [["Particulars", "Closing Qty", "Stock Value", "Rate"], { name: 0, stock: 1, price: 3 }],
    [["Item Code", "Item Name", "Brand Name", "GST Rate", "Purchase Price", "Selling Price"], { code: 0, name: 1, cost: 4, price: 5 }],
    [["S.No", "PRODUCT", "PACK", "M.R.P", "P.RATE", "S.RATE"], { name: 1, size: 2, mrp: 3, cost: 4, price: 5 }],
    [["Net Weight", "Description", "Price (incl. tax)"], { name: 1, price: 2 }],
    [["वस्तु का नाम", "भाव", "स्टॉक"], { name: 0, price: 1, stock: 2 }],
    [["નામ", "ભાવ"], { name: 0, price: 1 }],
  ])("knows the columns %j", (row, columns) => {
    expect(findColumns([row, row.map(() => "1")]).columns).toEqual(columns);
  });

  it("a list without column names has none", () => {
    expect(findColumns(csv("Milk 500 ml,27\nCurd,30"))).toEqual({ headerRow: -1, columns: {} });
  });

  it.each([["₹ 1,250.50", 1250.5], ["Rs. 45/-", 45], ["12 PCS", 12], ["(3.00)", -3], ["-2", -2], [".5", 0.5], ["free", null], ["", null]])("amount %s", (text, amount) => {
    expect(readAmount(text)).toBe(amount);
  });

  it("a barcode Excel cut short is no barcode", () => {
    expect(readBarcode("8.90106E+12")).toBeNull();
    expect(readBarcode("'8901063010031")).toBe("8901063010031");
  });

  it("the same words are the same product, other words are not", () => {
    expect(nameKey("AMUL Butter - 500g")).toBe(nameKey("Amul Butter 500 gms"));
    expect(nameKey("Fortune Oil 1 Ltr")).toBe(nameKey("fortune oil 1.0 L"));
    expect(nameKey("Milk 1.5 L")).not.toBe(nameKey("Milk 15 L"));
    expect(nameKey("Amul Butter 500g")).not.toBe(nameKey("Amul Butter 100g"));
    expect(nameKey("दूध 500 ml")).not.toBe(nameKey("दही 500 ml"));
  });
});
