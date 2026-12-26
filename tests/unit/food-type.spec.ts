import { describe, expect, it } from "vitest";

import { certainFoodType } from "../../src/utils/foodType";

describe("the veg mark nobody had to type", () => {
  it.each([
    ["Farm Eggs", "eggs", "NON_VEG"],
    ["Brown Egg Tray", "eggs", null],
    ["Chicken Nuggets", "frozen", "NON_VEG"],
    ["Everest Chicken Masala", "masala", null],
    ["Prawn Pickle", "pickles", "NON_VEG"],
    ["Mango Drink", "juices", "VEG"],
    ["Eggless Cake", "cakes", null],
    ["Veg Hakka Noodles", "noodles", null],
    ["ઈંડા", null, "NON_VEG"],
    ["Eggplant", "vegetables", "VEG"],
    ["Tomato", "vegetables", "VEG"],
    ["Toor Dal", "dal", "VEG"],
    ["Chocolate Cake", "cakes", null],
    ["Bath Soap", "soaps", null],
  ])("%s in %s is %s", (name, category, expected) => {
    expect(certainFoodType(name, category)).toBe(expected);
  });
});
