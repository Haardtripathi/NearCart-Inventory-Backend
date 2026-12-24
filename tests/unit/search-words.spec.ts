import { describe, expect, it } from "vitest";

import { correctSearch, normalizeSearch, parseSearch, searchRelevance } from "../../src/utils/searchWords";

const typed = (text: string) => parseSearch(text).map((term) => term.typed);
const others = (text: string) => parseSearch(text).flatMap((term) => term.others);

describe("words shoppers use", () => {
  it("knows the same thing in English, Hindi and Gujarati, both ways", () => {
    for (const word of ["doodh", "dudh", "दूध", "દૂધ"]) expect(others(word)).toContain("milk");
    expect(others("milk")).toContain("doodh");
    for (const [word, meaning] of [["chawal", "rice"], ["bateta", "potato"], ["dungli", "onion"], ["namak", "salt"], ["chini", "sugar"], ["sabun", "soap"], ["anda", "eggs"]] as const) {
      expect(others(word)).toContain(meaning);
    }
    expect(others("doodh")).not.toContain("bottle gourd");
    // Understood when typed, but never looked for: "patti" is on every packet of tea leaves too.
    expect(others("patti")).toContain("bandage");
    expect(others("bandage")).not.toContain("patti");
  });

  it("takes phrases as one thing and leaves out pack sizes and filler words", () => {
    expect(typed("sunflower tel")).toEqual(["sunflower tel"]);
    expect(typed("1 kg aloo")).toEqual(["aloo"]);
    expect(typed("amul milk 500ml")).toEqual(["amul", "milk"]);
    expect(typed("fresh milk near me")).toEqual(["milk"]);
  });

  it("keeps numbers that are part of a name, and never ends up with nothing to look for", () => {
    expect(typed("7up")).toEqual(["7up"]);
    expect(typed("5 star")).toEqual(["5", "star"]);
    expect(typed("dolo 650")).toEqual(["dolo 650"]);
    expect(typed("1 kg")).toEqual(["1", "kg"]);
    expect(typed("near me")).toEqual(["near", "me"]);
    expect(typed("%%")).toEqual([]);
  });

  it("reads signs as spaces", () => {
    expect(normalizeSearch("  Parle-G  (Gold) ")).toBe("parle g gold");
  });

  it("ranks the thing itself above things named after it", () => {
    const score = (name: string, category: string, text: string) => searchRelevance({ name, category }, parseSearch(text));
    expect(score("Amul Taaza", "Milk", "doodh")).toBeGreaterThan(score("Cadbury Dairy Milk", "Chocolates", "doodh"));
    expect(score("Dettol Soap", "Bath Soap", "dettol")).toBeGreaterThan(score("Savlon Cream", "Antiseptic", "dettol"));
    expect(score("Potato", "Vegetables", "aloo")).toBeGreaterThan(score("Haldiram's Aloo Bhujia", "Namkeen & Farsan", "aloo"));
    expect(score("Banana (Robusta)", "Fruits", "kela")).toBeGreaterThan(score("Kela Wafers", "Chips & Crisps", "kela"));
    expect(score("Pepsi Can", "Soft Drinks & Soda", "pepsi")).toBeGreaterThan(score("Sprite", "Soft Drinks & Soda", "pepsi"));
    expect(score("Amul Masti Buttermilk", "Curd, Chaas & Lassi", "chaa")).toBeLessThan(score("Tata Tea Gold", "Tea", "chaa"));
    expect(score("Tata Tea Gold", "Tea", "cha")).toBeGreaterThan(score("Chana Dal", "Dals & Pulses", "cha"));
  });

  it("puts slips right from the shop's own words, and leaves known words and short ones alone", () => {
    const names = ["Colgate Total Toothpaste", "Britannia Good Day", "Amul Butter"];
    expect(correctSearch("colgte", names)).toBe("colgate");
    expect(correctSearch("amul buter", names)).toBe("amul butter");
    expect(correctSearch("britania", names)).toBe("britannia");
    expect(correctSearch("dhoodh", [])).toBe("doodh");
    expect(correctSearch("butter", names)).toBeNull();
    expect(correctSearch("xyz", names)).toBeNull();
    expect(correctSearch("zzzzzz", names)).toBeNull();
  });
});
