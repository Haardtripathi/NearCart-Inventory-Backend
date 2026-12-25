import { describe, expect, it } from "vitest";

import { notSoldOnline } from "../../src/utils/notSoldOnline";

describe("goods that can't be sold on NearCart", () => {
  it.each([
    ["Gold Flake Kings 10s", "TOBACCO"], ["Classic Mild Cigarettes", "TOBACCO"], ["Vimal Gutka", "TOBACCO"], ["Baba 120 Zarda", "TOBACCO"],
    ["Ganesh Beedi 25", "TOBACCO"], ["તમાકુ 50 ગ્રામ", "TOBACCO"], ["गुटखा", "TOBACCO"],
    ["Kingfisher Strong Beer 650 ml", "ALCOHOL"], ["Old Monk Rum", "ALCOHOL"], ["Sula Red Wine", "ALCOHOL"],
  ])("%s", (name, kind) => expect(notSoldOnline(name)).toBe(kind));

  it.each([
    "Park Avenue Beer Shampoo", "Heineken 0.0% Beer", "Kingfisher Non-Alcoholic Beer", "Rum & Raisin Ice Cream", "Red Wine Vinegar", "Wine Glass (set of 6)",
    "Schweppes Ginger Beer", "Rum Cake", "Ginger 250 g", "Drumsticks", "Serum", "Pan Masala Mukhwas", "Aloe Vera Gel", "Original Lays", "Bidiya Rice", "Crumble Biscuits",
  ])("%s is fine", (name) => expect(notSoldOnline(name)).toBeNull());
});
