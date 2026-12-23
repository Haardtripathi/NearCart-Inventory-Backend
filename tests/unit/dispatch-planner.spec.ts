import { describe, expect, it } from "vitest";

import {
  allocateFare,
  bestRoute,
  buildStops,
  planDispatch,
  tripFare,
  vehicleCapacity,
  type PlannerConfig,
  type PlannerDriver,
  type PlannerOrder,
  type Point,
} from "../../src/modules/dispatch/dispatch.planner";

const CONFIG: PlannerConfig = {
  speedKmh: 18,
  roadFactor: 1.3,
  pickupDwellMin: 3,
  dropDwellMin: 2,
  holdMin: 8,
  rushExtraHoldMin: 3,
  saverMaxExtraMin: 10,
  standardMaxExtraMin: 1,
  sameCustomerMaxExtraMin: 15,
  minSavingRatio: 0.25,
  matchRadiusKm: 15,
  lambdaKmPerMin: 0.02,
};

// Around Shivranjani, Ahmedabad. 0.009° latitude ≈ 1 km.
const BASE = { latitude: 23.02, longitude: 72.53 };
function at(northKm: number, eastKm: number): Point {
  return { latitude: BASE.latitude + northKm * 0.009, longitude: BASE.longitude + eastKm * 0.0098 };
}

let seq = 0;
function order(partial: Partial<PlannerOrder> & { pickup: Point; drop: Point }): PlannerOrder {
  seq += 1;
  return {
    id: partial.id ?? `o${seq}`,
    branchId: partial.branchId ?? `b${seq}`,
    customerKey: partial.customerKey ?? `c${seq}`,
    groupId: null,
    speed: "STANDARD",
    readyAgoMin: 0,
    declinedBy: [],
    ...partial,
  };
}

function driver(id: string, location: Point, extra: Partial<PlannerDriver> = {}): PlannerDriver {
  return { id, location, shopBranchId: null, capacity: 3, hasUntrackedActiveOrders: false, trip: null, ...extra };
}

function plan(orders: PlannerOrder[], drivers: PlannerDriver[], pendingGroupSiblings: Record<string, number> = {}) {
  return planDispatch({ orders, drivers, pendingGroupSiblings, config: CONFIG });
}

describe("route search", () => {
  it("visits the far shop first, then the near one, then the customer", () => {
    const far = order({ id: "far", branchId: "A", customerKey: "cust", pickup: at(0, 0), drop: at(3, 0) });
    const near = order({ id: "near", branchId: "B", customerKey: "cust", pickup: at(0.4, 0), drop: at(3, 0) });
    const route = bestRoute(null, buildStops([far, near]), {}, CONFIG)!;
    expect(route.stops.map((s) => s.branchId ?? "DROP")).toEqual(["A", "B", "DROP"]);
    // One drop stop for the same customer.
    expect(route.stops.filter((s) => s.kind === "DROP")).toHaveLength(1);
  });

  it("never drops an order before picking it up", () => {
    const a = order({ pickup: at(0, 0), drop: at(0.5, 0) });
    const b = order({ pickup: at(1, 0), drop: at(0.2, 0) });
    const route = bestRoute(at(-1, 0), buildStops([a, b]), {}, CONFIG)!;
    const seen = new Set<string>();
    for (const stop of route.stops) {
      if (stop.kind === "PICKUP") stop.orderIds.forEach((id) => seen.add(id));
      else stop.orderIds.forEach((id) => expect(seen.has(id)).toBe(true));
    }
  });
});

describe("scenario table", () => {
  it("reconsiders the oldest equally eligible waiting orders on each tick with a stable ID tie-break", () => {
    const pickup = at(0, 0);
    const drop = at(2, 0);
    let waiting = [
      order({ id: "new", pickup, drop, readyAgoMin: 1 }),
      order({ id: "old-b", pickup, drop, readyAgoMin: 20 }),
      order({ id: "old-a", pickup, drop, readyAgoMin: 20 }),
    ];
    const supply = [driver("one-driver", pickup)];
    for (const expected of ["old-a", "old-b", "new"]) {
      const result = plan(waiting, supply);
      expect(result.assignments.flatMap(({ addOrderIds }) => addOrderIds)).toEqual([expected]);
      expect(result.unassignedOrderIds.sort()).toEqual(waiting.map(({ id }) => id).filter((id) => id !== expected).sort());
      waiting = waiting.filter(({ id }) => result.unassignedOrderIds.includes(id));
    }
  });

  it("splits a basket when another basket takes the only driver able to carry it whole", () => {
    const orders = ["first", "second"].flatMap((groupId) =>
      [0, 1, 2].map((i) => order({
        groupId, customerKey: groupId, branchId: `shop-${i}`,
        pickup: at(i * 0.1, 0), drop: at(2, 0), readyAgoMin: 20,
      })),
    );
    const drivers = [driver("large", at(0, 0)), ...Array.from({ length: 3 }, (_, i) =>
      driver(`small-${i}`, at(0, 0), { capacity: 2 }))];
    const result = plan(orders, drivers);
    expect(result.unassignedOrderIds).toEqual([]);
    expect(result.assignments.flatMap((assignment) => assignment.addOrderIds).sort())
      .toEqual(orders.map((order) => order.id).sort());
  });

  it("accounts for a 24-order Saver queue with opposite routes, busy drivers and mixed capacities", () => {
    const orders = Array.from({ length: 24 }, (_, i) => order({
      branchId: `shop-${i % 2}`, pickup: at((i % 2) * 0.1, 0),
      drop: at((i % 3 === 0 ? -1 : 1) * (2 + (i % 4) * 0.05), 0), speed: "SAVER", readyAgoMin: 20 + i,
    }));
    const drivers = Array.from({ length: 8 }, (_, i) => driver(`driver-${i}`, at(0, 0), {
      capacity: 2 + i % 3,
      hasUntrackedActiveOrders: i === 0 || i === 1,
    }));
    const result = plan(orders, drivers);
    expect(result.rush).toBe(true);
    expect(result.holds).toEqual([]);
    const assigned = result.assignments.flatMap((assignment) => assignment.addOrderIds);
    expect(new Set(assigned).size).toBe(assigned.length);
    expect([...assigned, ...result.unassignedOrderIds].sort()).toEqual(orders.map((order) => order.id).sort());
    expect(new Set(result.assignments.map((assignment) => assignment.driverId)).size).toBe(result.assignments.length);
    expect(assigned.length).toBeGreaterThan(0);
    expect(result.unassignedOrderIds.length).toBeGreaterThan(0);
    for (const assignment of result.assignments) {
      const assignedDriver = drivers.find(({ id }) => id === assignment.driverId)!;
      expect(assignedDriver.hasUntrackedActiveOrders).toBe(false);
      expect(assignment.addOrderIds.length).toBeLessThanOrEqual(assignedDriver.capacity);
      const picked = new Set<string>();
      for (const stop of assignment.stops) {
        for (const id of stop.orderIds) {
          if (stop.kind === "PICKUP") picked.add(id);
          else expect(picked.has(id)).toBe(true);
        }
      }
    }
  });

  it("1. single order goes to the nearest driver", () => {
    const o = order({ pickup: at(0, 0), drop: at(2, 0) });
    const result = plan([o], [driver("far", at(5, 0)), driver("near", at(0.5, 0))]);
    expect(result.assignments).toHaveLength(1);
    expect(result.assignments[0]).toMatchObject({ driverId: "near", kind: "SINGLE", addOrderIds: [o.id] });
  });

  it("2. a combined basket whose shops are all ready rides with one driver", () => {
    const a = order({ branchId: "A", customerKey: "cust", groupId: "g1", pickup: at(0, 0), drop: at(2.5, 0) });
    const b = order({ branchId: "B", customerKey: "cust", groupId: "g1", pickup: at(0.4, 0.1), drop: at(2.5, 0) });
    const result = plan([a, b], [driver("d1", at(-0.5, 0)), driver("d2", at(-0.6, 0))]);
    expect(result.assignments).toHaveLength(1);
    expect(result.assignments[0]!.kind).toBe("BASKET");
    expect(result.assignments[0]!.addOrderIds.sort()).toEqual([a.id, b.id].sort());
  });

  it("3. same customer, shops in OPPOSITE directions (not priced as one trip) → two drivers", () => {
    const north = order({ branchId: "N", customerKey: "cust", pickup: at(1.5, 0), drop: at(0, 0) });
    const south = order({ branchId: "S", customerKey: "cust", pickup: at(-1.5, 0), drop: at(0, 0) });
    const result = plan([north, south], [driver("d1", at(1.2, 0)), driver("d2", at(-1.2, 0))]);
    expect(result.assignments).toHaveLength(2);
    const byOrder = Object.fromEntries(result.assignments.map((a) => [a.addOrderIds[0], a.driverId]));
    expect(byOrder[north.id]).toBe("d1");
    expect(byOrder[south.id]).toBe("d2");
  });

  it("3b. same customer, shops on the same street but not flagged combined → still one driver", () => {
    const a = order({ branchId: "A", customerKey: "cust2", pickup: at(2, 0), drop: at(0, 0) });
    const b = order({ branchId: "B", customerKey: "cust2", pickup: at(2.1, 0), drop: at(0, 0) });
    const result = plan([a, b], [driver("d1", at(2.2, 0)), driver("d2", at(2.3, 0))]);
    expect(result.assignments).toHaveLength(1);
    expect(result.assignments[0]!.addOrderIds.sort()).toEqual([a.id, b.id].sort());
  });

  it("5. a combined basket waits for its other shop, then goes without it after the hold", () => {
    const a = order({ branchId: "A", customerKey: "cust", groupId: "g2", pickup: at(0, 0), drop: at(2, 0), readyAgoMin: 2 });
    const waiting = plan([a], [driver("d1", at(0.2, 0))], { g2: 1 });
    expect(waiting.assignments).toHaveLength(0);
    expect(waiting.holds[0]).toMatchObject({ reason: "WAITING_FOR_BASKET_SHOPS" });
    expect(waiting.holds[0]!.releaseInMin).toBeCloseTo(6);

    const late = plan([{ ...a, readyAgoMin: 8.5 }], [driver("d1", at(0.2, 0))], { g2: 1 });
    expect(late.assignments).toHaveLength(1);
  });

  it("5b. the late basket shop joins the sibling's driver if that trip is still running", () => {
    const first = order({ id: "first", branchId: "A", customerKey: "cust", groupId: "g3", pickup: at(0, 0), drop: at(2, 0) });
    const late = order({ id: "late", branchId: "B", customerKey: "cust", groupId: "g3", pickup: at(0.3, 0), drop: at(2, 0) });
    const busy = driver("busy", at(0.1, 0), { trip: { id: "t1", orders: [first] } });
    const result = plan([late], [busy, driver("idle", at(0.35, 0))]);
    expect(result.assignments[0]).toMatchObject({ driverId: "busy", tripId: "t1", kind: "INSERTED" });
  });

  it("8. two SAVER orders from one shop in the same direction are stacked", () => {
    const one = order({ branchId: "S", speed: "SAVER", pickup: at(0, 0), drop: at(2, 0) });
    const two = order({ branchId: "S", speed: "SAVER", pickup: at(0, 0), drop: at(2.4, 0.3) });
    const result = plan([one, two], [driver("d1", at(0.3, 0)), driver("d2", at(0.4, 0))]);
    expect(result.assignments).toHaveLength(1);
    expect(result.assignments[0]).toMatchObject({ kind: "STACKED" });
    expect(result.assignments[0]!.stops.filter((s) => s.kind === "PICKUP")).toHaveLength(1);
  });

  it("dispatches a ready two-shop Saver basket without waiting for another customer", () => {
    const basket = [0, 0.2].map((north, index) => order({
      groupId: "basket", customerKey: "customer", branchId: `shop-${index}`,
      speed: "SAVER", pickup: at(north, 0), drop: at(2, 0),
    }));
    const result = plan(basket, [driver("near", at(0, 0))]);
    expect(result.holds).toEqual([]);
    expect(result.assignments).toMatchObject([{ kind: "BASKET", addOrderIds: basket.map(({ id }) => id) }]);
  });

  it("sends a late Saver basket sibling without starting another hold", () => {
    const late = order({
      groupId: "basket", speed: "SAVER", pickup: at(0, 0), drop: at(2, 0), readyAgoMin: 0,
    });
    const result = plan([late], [driver("near", at(0, 0))], { basket: 0 });
    expect(result.holds).toEqual([]);
    expect(result.assignments).toMatchObject([{ kind: "SINGLE", addOrderIds: [late.id] }]);
  });

  it("chooses a feasible Saver stack when the best geographic pair has no common driver", () => {
    const a = order({ branchId: "shop", speed: "SAVER", pickup: at(0, 0), drop: at(2, 0), declinedBy: ["d2"] });
    const b = order({ branchId: "shop", speed: "SAVER", pickup: at(0, 0), drop: at(2, 0), declinedBy: ["d1"], readyAgoMin: 12 });
    const c = order({ branchId: "shop", speed: "SAVER", pickup: at(0, 0), drop: at(2, 0.3), declinedBy: ["d2"] });
    const result = plan([a, b, c], [driver("d1", at(0, 0)), driver("d2", at(0, 0))]);
    expect(result.holds).toEqual([]);
    expect(result.assignments).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "STACKED", driverId: "d1", addOrderIds: [a.id, c.id] }),
      expect.objectContaining({ kind: "SINGLE", driverId: "d2", addOrderIds: [b.id] }),
    ]));
  });

  it("8b. STANDARD orders of different customers are never stacked", () => {
    const one = order({ branchId: "S", pickup: at(0, 0), drop: at(2, 0) });
    const two = order({ branchId: "S", pickup: at(0, 0), drop: at(2.2, 0) });
    const result = plan([one, two], [driver("d1", at(0.3, 0)), driver("d2", at(0.4, 0))]);
    expect(result.assignments).toHaveLength(2);
    result.assignments.forEach((a) => expect(a.kind).toBe("SINGLE"));
  });

  it("8c. SAVER orders going opposite ways are not stacked", () => {
    const north = order({ branchId: "S", speed: "SAVER", pickup: at(0, 0), drop: at(2.5, 0), readyAgoMin: 9 });
    const south = order({ branchId: "S", speed: "SAVER", pickup: at(0, 0), drop: at(-2.5, 0), readyAgoMin: 9 });
    const result = plan([north, south], [driver("d1", at(0.3, 0)), driver("d2", at(0.4, 0))]);
    expect(result.assignments).toHaveLength(2);
  });

  it("3. a lone SAVER order waits for a partner, then goes alone after the hold", () => {
    const o = order({ speed: "SAVER", pickup: at(0, 0), drop: at(2, 0), readyAgoMin: 3 });
    const early = plan([o], [driver("d1", at(0.3, 0))]);
    expect(early.holds[0]).toMatchObject({ reason: "WAITING_FOR_SAVER_PARTNER" });
    const later = plan([{ ...o, readyAgoMin: 8 }], [driver("d1", at(0.3, 0))]);
    expect(later.assignments).toHaveLength(1);
  });

  it("10. a SAVER order joins a driver still heading to the same shop, without delaying the STANDARD customer", () => {
    const assigned = order({ id: "assigned", branchId: "S", pickup: at(0, 0), drop: at(2, 0) });
    const newcomer = order({ id: "new", branchId: "S", speed: "SAVER", pickup: at(0, 0), drop: at(2.3, 0.2) });
    // Same pickup stop (one dwell), newcomer dropped after the standard customer: nobody waits.
    const busy = driver("busy", at(-0.5, 0), { trip: { id: "t", orders: [assigned] } });
    const result = plan([newcomer], [busy]);
    expect(result.assignments[0]).toMatchObject({ driverId: "busy", kind: "INSERTED" });
    const dropOrder = result.assignments[0]!.stops.filter((s) => s.kind === "DROP").map((s) => s.orderIds[0]);
    expect(dropOrder).toEqual(["assigned", "new"]);
    expect(result.assignments[0]!.stops.filter((s) => s.kind === "PICKUP")).toHaveLength(1);
  });

  it("10a. once the STANDARD order is on board, an extra pickup stop (3 min) is too much delay", () => {
    const onboard = order({ branchId: "S", pickup: at(0, 0), drop: at(2, 0), pickedUp: true });
    const newcomer = order({ branchId: "S2", speed: "SAVER", pickup: at(0.2, 0), drop: at(2.3, 0.2), readyAgoMin: 9 });
    const busy = driver("busy", at(0, 0), { trip: { id: "t", orders: [onboard] } });
    const result = plan([newcomer], [busy]);
    expect(result.assignments).toHaveLength(0);
  });

  it("can share one pickup for two customers in the same building and serve Standard first", () => {
    const pickup = at(0, 0);
    const drop = at(1.5, 0);
    const first = order({ branchId: "shop", pickup, drop });
    const second = order({ branchId: "shop", pickup, drop, speed: "SAVER" });
    const busy = driver("busy", at(-0.1, 0), { trip: { id: "t", orders: [first] } });
    const result = plan([second], [busy]);
    expect(result.assignments[0]?.stops.map(({ kind, orderIds }) => ({ kind, orderIds }))).toEqual([
      { kind: "PICKUP", orderIds: [first.id, second.id] },
      { kind: "DROP", orderIds: [first.id] },
      { kind: "DROP", orderIds: [second.id] },
    ]);
  });

  it("10c. SAVER customers on board accept a short detour for a new SAVER pickup", () => {
    const onboard = order({ id: "onboard", branchId: "S", speed: "SAVER", pickup: at(0, 0), drop: at(2, 0), pickedUp: true });
    const newcomer = order({ id: "new", branchId: "S2", speed: "SAVER", pickup: at(0.3, 0), drop: at(2.2, 0.1) });
    const busy = driver("busy", at(0.1, 0), { trip: { id: "t", orders: [onboard] } });
    const result = plan([newcomer], [busy]);
    expect(result.assignments[0]).toMatchObject({ driverId: "busy", kind: "INSERTED" });
  });

  it("10b. a STANDARD order is never inserted into another customer's trip", () => {
    const onboard = order({ branchId: "S", pickup: at(0, 0), drop: at(2, 0), pickedUp: true });
    const newcomer = order({ branchId: "S", pickup: at(0, 0), drop: at(2.3, 0.2) });
    const busy = driver("busy", at(0, 0), { trip: { id: "t", orders: [onboard] } });
    const result = plan([newcomer], [busy]);
    expect(result.assignments).toHaveLength(0);
    expect(result.unassignedOrderIds).toEqual([newcomer.id]);
  });

  it("11. capacity: a bicycle cannot take a 3-shop basket; the basket is split rather than stuck", () => {
    const orders = ["A", "B", "C"].map((branch, i) =>
      order({ branchId: branch, customerKey: "cust", groupId: "g4", pickup: at(i * 0.3, 0), drop: at(2, 0) }),
    );
    const bikes = [driver("c1", at(0, 0), { capacity: 2 }), driver("c2", at(0.1, 0), { capacity: 2 }), driver("c3", at(0.2, 0), { capacity: 2 })];
    const result = plan(orders, bikes);
    expect(result.assignments.flatMap((a) => a.addOrderIds).sort()).toEqual(orders.map((o) => o.id).sort());
  });

  it("12. a driver who declined any order of the job is never offered it again", () => {
    const o = order({ pickup: at(0, 0), drop: at(2, 0), declinedBy: ["near"] });
    const result = plan([o], [driver("near", at(0.1, 0)), driver("far", at(3, 0))]);
    expect(result.assignments[0]!.driverId).toBe("far");
  });

  it("shop-owned drivers only take their own branch's orders", () => {
    const o = order({ branchId: "X", pickup: at(0, 0), drop: at(2, 0) });
    const result = plan([o], [driver("shopDriver", at(0, 0), { shopBranchId: "Y" }), driver("general", at(2, 0))]);
    expect(result.assignments[0]!.driverId).toBe("general");
  });

  it("drivers outside the match radius are ignored", () => {
    const o = order({ pickup: at(0, 0), drop: at(2, 0) });
    const result = plan([o], [driver("remote", at(20, 0))]);
    expect(result.assignments).toHaveLength(0);
    expect(result.unassignedOrderIds).toEqual([o.id]);
  });

  it("drivers with manually-assigned active orders are left alone", () => {
    const o = order({ pickup: at(0, 0), drop: at(2, 0) });
    const result = plan([o], [driver("manual", at(0, 0), { hasUntrackedActiveOrders: true })]);
    expect(result.assignments).toHaveLength(0);
  });

  it("regret: with one driver each able to reach only one job, both jobs are served", () => {
    const west = order({ pickup: at(0, -6), drop: at(1, -6) });
    const east = order({ pickup: at(0, 6), drop: at(1, 6) });
    // dMid is closest to west; dEast can only reach east within radius... both can reach both,
    // but greedy-by-cost would give dMid the east job if it were cheaper there. Regret keeps both served.
    const result = plan([west, east], [driver("dMid", at(0, -1)), driver("dEast", at(0, 7))]);
    expect(result.assignments).toHaveLength(2);
    const byOrder = Object.fromEntries(result.assignments.map((a) => [a.addOrderIds[0], a.driverId]));
    expect(byOrder[west.id]).toBe("dMid");
    expect(byOrder[east.id]).toBe("dEast");
  });

  it("16. rush hour lengthens the SAVER hold", () => {
    const savers = [0, 1, 2].map((i) => order({ speed: "SAVER", pickup: at(i * 5, 0), drop: at(i * 5 + 2, 0), readyAgoMin: 9 }));
    const result = plan(savers, [driver("d1", at(0, 0))]);
    expect(result.rush).toBe(true);
    // 9 min < 8 + 3 → still waiting in rush.
    expect(result.holds.length).toBe(3);
  });
});

describe("money", () => {
  const fare = { base: 20, perKm: 8, extraStop: 10, min: 20, max: 150 };

  it("a single-order trip pays exactly the old per-order fare", () => {
    expect(tripFare(2.5, 2, [40], fare)).toBe(40);
    expect(tripFare(30, 2, [150], fare)).toBe(150);
  });

  it("a basket trip pays less than two separate fares but more than the dearest one", () => {
    const value = tripFare(3.1, 3, [40, 38], fare);
    expect(value).toBeCloseTo(20 + 8 * 3.1 + 10);
    expect(value).toBeLessThan(78);
    expect(value).toBeGreaterThanOrEqual(40);
  });

  it("allocation sums exactly and follows the weights", () => {
    const split = allocateFare(54.8, [
      { id: "a", weight: 40 },
      { id: "b", weight: 38 },
    ]);
    expect(split.a! + split.b!).toBeCloseTo(54.8, 10);
    expect(split.a!).toBeGreaterThan(split.b!);
  });

  it("vehicle capacity from free-text vehicle type", () => {
    expect(vehicleCapacity("Bicycle")).toBe(2);
    expect(vehicleCapacity("Motorcycle")).toBe(3);
    expect(vehicleCapacity("scooter")).toBe(3);
    expect(vehicleCapacity("Auto rickshaw")).toBe(4);
    expect(vehicleCapacity(null)).toBe(3);
  });
});
