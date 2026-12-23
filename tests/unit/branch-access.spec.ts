import { describe, expect, it } from "vitest";

import { hasBranchAccess, normalizeBranchAccess, resolveBranchFilter } from "../../src/utils/branchAccess";

const limited = { scope: "SELECTED", branchIds: ["branch-1"] };

describe("branch access read from the database", () => {
  it.each([
    ["an object", limited],
    ["text", JSON.stringify(limited)],
    ["text encoded twice", JSON.stringify(JSON.stringify(limited))],
  ])("keeps the limit when it is stored as %s", (_label, stored) => {
    expect(normalizeBranchAccess(stored)).toEqual(limited);
    expect(hasBranchAccess(stored, "branch-1")).toBe(true);
    expect(hasBranchAccess(stored, "branch-2")).toBe(false);
    expect(resolveBranchFilter(stored)).toEqual(["branch-1"]);
  });

  it.each([[""], ["not json"], ['{"scope":"SELECTED"'], [JSON.stringify("ALL")]])(
    "gives no branch at all when the text cannot be read: %s",
    (stored) => {
      expect(hasBranchAccess(stored, "branch-1")).toBe(false);
      expect(resolveBranchFilter(stored)).toEqual([]);
    },
  );

  it.each([[null], [undefined], ["null"], [{ scope: "ALL", branchIds: [] }], ['{"scope":"ALL","branchIds":[]}']])(
    "still means every branch when no limit is set: %s",
    (stored) => {
      expect(hasBranchAccess(stored, "branch-1")).toBe(true);
    },
  );
});
