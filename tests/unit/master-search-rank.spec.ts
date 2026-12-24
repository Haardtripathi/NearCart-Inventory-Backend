import { describe, expect, it } from "vitest";

import { masterItemSearchRank, splitMasterCatalogQuery } from "../../src/utils/masterCatalog";

const items = [
  { canonicalName: "Haldiram's Aloo Bhujia", searchText: "haldiram's aloo bhujia haldirams भुजिया" },
  { canonicalName: "Parle Gluco Rusk", searchText: "parle gluco rusk" },
  { canonicalName: "Parle Krackjack Biscuits", searchText: "parle krackjack biscuits glucose" },
  { canonicalName: "Parle-G Gold Biscuits", searchText: "parle-g gold biscuits पारले-जी गोल्ड parle g" },
  { canonicalName: "Tata Himalayan Rock Salt", searchText: "tata himalayan rock salt" },
  { canonicalName: "Tata Salt", searchText: "tata salt namak" },
];
const order = (query: string) => {
  const words = splitMasterCatalogQuery(query);
  return items
    .map((item) => ({ name: item.canonicalName, rank: masterItemSearchRank(item, words) }))
    .sort((a, b) => a.rank - b.rank)
    .map((item) => item.name);
};

describe("order of the catalog search", () => {
  it("puts the name that starts with the typed words first, however they are punctuated", () => {
    expect(order("parle g").slice(0, 2)).toEqual(["Parle-G Gold Biscuits", "Parle Gluco Rusk"]);
    expect(order("Parle-G")[0]).toBe("Parle-G Gold Biscuits");
    expect(order("tata salt").slice(0, 2)).toEqual(["Tata Salt", "Tata Himalayan Rock Salt"]);
    expect(order("haldirams aloo")[0]).toBe("Haldiram's Aloo Bhujia");
  });

  it("also looks at the names in other languages and other names people use", () => {
    expect(order("पारले-जी")[0]).toBe("Parle-G Gold Biscuits");
    expect(order("namak")[0]).toBe("Tata Salt");
  });
});
