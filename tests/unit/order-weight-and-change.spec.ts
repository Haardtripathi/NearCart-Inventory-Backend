import { describe, expect, it } from "vitest";

import { planDispatch, vehicleLoadKg, type PlannerConfig, type PlannerDriver, type PlannerOrder } from "../../src/modules/dispatch/dispatch.planner";
import { estimateWeightKg, packWeightKg } from "../../src/utils/orderWeight";
import { changeToBring, parseOrderWishes } from "../../src/utils/orderWishes";

describe("weight from pack sizes", () => {
  it.each([
    ["5 kg", 5], ["500 g", 0.5], ["750 ml", 0.75], ["1.5 L", 1.5], ["6 x 200 ml", 1.2], ["1 Ltr", 1],
    ["100 g (Pack of 4)", 0.4], ["Milk", null], ["6 pcs", null], ["1 dozen", null], ["7 lemons", null], ["3 glasses", null],
  ])("%s", (name, kg) => {
    const weight = packWeightKg(name);
    if (kg === null) expect(weight).toBeNull();
    else expect(weight).toBeCloseTo(kg);
  });

  it("adds up an order, and guesses half a kilo for things without a size", () => {
    expect(estimateWeightKg([
      { productNameSnapshot: "Atta", variantNameSnapshot: "5 kg", quantity: 4 },
      { productNameSnapshot: "Fortune Oil 1 L", variantNameSnapshot: "Standard", quantity: "2" },
      { productNameSnapshot: "Bread", variantNameSnapshot: "Bread", quantity: 2 },
    ])).toBe(23);
  });
});

describe("change to bring", () => {
  it.each([[143, 500, 357], [666, 500, 334], [143, 100, 57], [500, 500, null], [143, null, null], [0, 500, null], [142.5, 100, 57.5]])(
    "₹%s in notes of %s", (amount, note, change) => expect(changeToBring(amount, note)).toBe(change));

  it("reads only real wishes", () => {
    expect(parseOrderWishes({ wishes: { ifMissing: "SEND_REST", paysWith: 500 } })).toEqual({ ifMissing: "SEND_REST", paysWith: 500 });
    expect(parseOrderWishes({ wishes: { ifMissing: "ASK", paysWith: null } })).toBeNull();
    expect(parseOrderWishes({ addressLine: "x" })).toBeNull();
    expect(parseOrderWishes(null)).toBeNull();
  });
});

const CONFIG: PlannerConfig = {
  speedKmh: 18, roadFactor: 1.3, pickupDwellMin: 3, dropDwellMin: 2, holdMin: 8, rushExtraHoldMin: 3, saverMaxExtraMin: 10,
  standardMaxExtraMin: 1, sameCustomerMaxExtraMin: 15, minSavingRatio: 0.25, matchRadiusKm: 15, lambdaKmPerMin: 0.02,
};
const at = (km: number) => ({ latitude: 23.02 + km * 0.009, longitude: 72.53 });
const order = (id: string, weightKg: number, extra: Partial<PlannerOrder> = {}): PlannerOrder => ({
  id, branchId: "shop", pickup: at(0), drop: at(2), customerKey: "one", groupId: null, speed: "STANDARD", readyAgoMin: 0, declinedBy: [], weightKg, ...extra,
});
const driver = (id: string, vehicle: string, km: number): PlannerDriver => ({
  id, location: at(km), shopBranchId: null, capacity: 3, maxLoadKg: vehicleLoadKg(vehicle), hasUntrackedActiveOrders: false, trip: null,
});
const plan = (orders: PlannerOrder[], drivers: PlannerDriver[]) => planDispatch({ orders, drivers, pendingGroupSiblings: {}, config: CONFIG });

describe("heavy orders and vehicles", () => {
  it("passes over the bicycle next door for 25 kg", () => {
    expect(plan([order("a", 25)], [driver("cycle", "Bicycle", 0), driver("scooter", "Scooter", 3)]).assignments[0]!.driverId).toBe("scooter");
    expect(plan([order("a", 5)], [driver("cycle", "Bicycle", 0), driver("scooter", "Scooter", 3)]).assignments[0]!.driverId).toBe("cycle");
  });

  it("waits rather than sending a bicycle", () => {
    expect(plan([order("a", 25)], [driver("cycle", "Bicycle", 0)])).toMatchObject({ assignments: [], unassignedOrderIds: ["a"] });
  });

  it("puts one very heavy order on a scooter, but not two heavy ones", () => {
    expect(plan([order("a", 50)], [driver("s1", "Scooter", 0)]).assignments).toHaveLength(1);
    const two = plan([order("a", 20), order("b", 20)], [driver("s1", "Scooter", 0), driver("s2", "Bike", 0.1)]);
    expect(two.assignments.map((entry) => entry.addOrderIds.length)).toEqual([1, 1]);
    expect(plan([order("a", 10), order("b", 10)], [driver("s1", "Scooter", 0), driver("s2", "Bike", 0.1)]).assignments).toHaveLength(1);
  });
});
