import { describe, expect, it } from "vitest";

import { translationsAfterEdit } from "../../src/utils/translations";

const existing = {
  name: "Rice",
  description: "Old text",
  translations: [
    { language: "EN" as const, name: "Rice", description: "Old text" },
    { language: "GU" as const, name: "ચોખા", description: "જૂનું" },
  ],
};
const loaded = [
  { language: "EN" as const, name: "Rice", description: "Old text" },
  { language: "GU" as const, name: "ચોખા", description: "જૂનું" },
];
const of = (rows: Array<{ language: string; name: string; description?: string }>, language: string) => rows.find((row) => row.language === language);

describe("translationsAfterEdit", () => {
  it("English follows the typed name and description, other languages stay", () => {
    for (const translations of [undefined, loaded]) {
      const rows = translationsAfterEdit(existing, { name: "Basmati", description: "New text", translations });
      expect(of(rows, "EN")).toEqual({ language: "EN", name: "Basmati", description: "New text" });
      expect(of(rows, "GU")).toEqual(loaded[1]);
    }
  });

  it("retyped English is kept", () => {
    const rows = translationsAfterEdit(existing, { name: "Basmati", translations: [{ language: "EN", name: "Basmati (long grain)", description: "Old text" }] });
    expect(of(rows, "EN")).toEqual({ language: "EN", name: "Basmati (long grain)", description: "Old text" });
  });

  it("an English text that differs on purpose survives a save that changes something else", () => {
    const own = { ...existing, translations: [{ language: "EN" as const, name: "Rice, loose", description: "Old text" }] };
    const rows = translationsAfterEdit(own, { name: "Rice", description: "Old text", translations: [{ language: "EN", name: "Rice, loose", description: "Old text" }] });
    expect(of(rows, "EN")).toEqual({ language: "EN", name: "Rice, loose", description: "Old text" });
  });

  it("an emptied description is emptied in every language, unless one is typed", () => {
    expect(translationsAfterEdit(existing, { description: "", translations: loaded }).map((row) => row.description)).toEqual([undefined, undefined]);
    expect(translationsAfterEdit(existing, { description: "" }).map((row) => row.description)).toEqual([undefined, undefined]);
    expect(of(translationsAfterEdit(existing, { description: "", translations: [{ language: "GU", name: "ચોખા", description: "નવું" }] }), "GU")?.description).toBe("નવું");
  });

  it("a copy of the English text in another language follows, a real translation doesn't", () => {
    const copy = { ...existing, translations: [existing.translations[0], { language: "HI" as const, name: "Rice", description: "Old text" }, existing.translations[1]] };
    const rows = translationsAfterEdit(copy, { name: "Basmati", description: "New text" });
    expect(of(rows, "HI")).toEqual({ language: "HI", name: "Basmati", description: "New text" });
    expect(of(rows, "GU")).toEqual(loaded[1]);
  });

  it("nothing sent, nothing changed", () => {
    expect(translationsAfterEdit(existing, {})).toEqual(loaded);
  });
});
