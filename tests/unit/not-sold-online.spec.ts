import { describe, expect, it } from "vitest";

import { notSoldOnline } from "../../src/utils/notSoldOnline";

describe("goods that can't be sold on NearCart", () => {
  it.each([
    ["Gold Flake Kings 10s", "TOBACCO"], ["Classic Mild Cigarettes", "TOBACCO"], ["Vimal Gutka", "TOBACCO"], ["Baba 120 Zarda", "TOBACCO"],
    ["Ganesh Beedi 25", "TOBACCO"], ["તમાકુ 50 ગ્રામ", "TOBACCO"], ["गुटखा", "TOBACCO"],
    ["Kingfisher Strong Beer 650 ml", "ALCOHOL"], ["Old Monk Rum", "ALCOHOL"], ["Sula Red Wine", "ALCOHOL"],
    ["Azithromycin 500 mg (3 tablets)", "MEDICINE"], ["Augmentin 625 Duo", "MEDICINE"], ["Alprazolam 0.5", "MEDICINE"], ["MTP Kit", "MEDICINE"], ["Atorvastatin 10", "MEDICINE"],
  ])("%s", (name, kind) => expect(notSoldOnline(name)).toBe(kind));

  it.each([
    "Park Avenue Beer Shampoo", "Heineken 0.0% Beer", "Kingfisher Non-Alcoholic Beer", "Rum & Raisin Ice Cream", "Red Wine Vinegar", "Wine Glass (set of 6)",
    "Schweppes Ginger Beer", "Rum Cake", "Ginger 250 g", "Drumsticks", "Serum", "Pan Masala Mukhwas", "Aloe Vera Gel", "Original Lays", "Bidiya Rice", "Crumble Biscuits",
    "Dolo 650", "Crocin Advance", "ORS Orange", "Vicks VapoRub", "Band-Aid", "Insulin Cooler Pouch", "Antibiotic-free Chicken", "Digene Mint", "Dettol", "Cough Syrup (Honitus)",
  ])("%s is fine", (name) => expect(notSoldOnline(name)).toBeNull());
});
