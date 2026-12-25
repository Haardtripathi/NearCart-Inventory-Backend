/** What a driver reads as "Pick up from". */
import { describe, expect, it } from "vitest";

import { shopTitle } from "../../src/utils/shopTitle";

const title = (shop: string, branch: string) => shopTitle({ name: branch, organization: { name: shop } });

describe("the name of a shop for people outside it", () => {
  it("is the shop's own name when the branch's says nothing", () => {
    for (const branch of ["Main shop", "Main Branch", "main", "Shop", "Head office", "Branch 1", "First store", "  "]) expect(title("Ramesh Kirana", branch), branch).toBe("Ramesh Kirana");
  });

  it("adds the branch when it does, without saying the shop twice", () => {
    expect(title("Ramesh Kirana", "Satellite")).toBe("Ramesh Kirana · Satellite");
    expect(title("Ramesh Kirana", "Main Road")).toBe("Ramesh Kirana · Main Road");
    expect(title("Gokul Dairy · Shivranjani", "Gokul Dairy - Shivranjani")).toBe("Gokul Dairy - Shivranjani");
    expect(title("gokul dairy", "Gokul Dairy")).toBe("Gokul Dairy");
  });
});
