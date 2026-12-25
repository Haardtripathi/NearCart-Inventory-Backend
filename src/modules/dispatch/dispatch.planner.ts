/**
 * DELIVERY BATCHING PLANNER — pure functions only: no database, no clock, no I/O.
 *
 * Decides, for every READY order that has no driver, whether to dispatch it now, to whom, and
 * together with which other orders — or to hold it briefly so it can be batched. dispatch.service
 * loads the state, calls `planDispatch`, and applies the result atomically.
 *
 * Vocabulary
 *   stop  = one place the driver visits: a PICKUP at a branch (every order of that branch on the
 *           trip is collected at once) or a DROP at a customer (every order of that customer at
 *           that address is handed over at once).
 *   trip  = one driver + an ordered list of stops. A pickup always precedes its order's drop.
 *   job   = orders that must travel together: one checkout's shops priced as one combined trip
 *           (`groupId`), or one customer's orders at one address, or stacked SAVER orders.
 *
 * The rules (owner decisions, 2026-09-26)
 *   1. A basket NearCart priced as one trip (combinedDelivery) rides with ONE driver. It waits
 *      until every sibling shop is READY, at most HOLD minutes after the first one was; after
 *      that the ready part goes and a late shop gets its own trip.
 *   2. Different customers only ever share a driver when the newcomer opted into SAVER, and no
 *      order already on the trip is delayed beyond its budget: SAVER budget is
 *      `saverMaxExtraMin` of extra ride, STANDARD budget is `standardMaxExtraMin` (≈ none), and a
 *      customer is never "delayed" by their own other orders.
 *   3. A SAVER order waits up to HOLD minutes for a partner; if none turns up it goes alone.
 *   4. Batching must pay: a merged trip is at least `minSavingRatio` shorter than the parts, and
 *      adding a job to a busy driver must cost at most (1 - minSavingRatio) of its own route.
 *   5. Busy periods (more ready jobs than 1.5 x idle drivers) hold longer and carry one more order.
 *
 * Distances are straight-line haversine x `roadFactor`, same as everything else in this codebase
 * (no routing API). Times are minutes from "now".
 */

export interface Point {
  latitude: number;
  longitude: number;
}

export type DeliverySpeed = "STANDARD" | "SAVER";

export interface PlannerOrder {
  id: string;
  branchId: string;
  pickup: Point;
  drop: Point;
  /** Same person at the same address. Orders sharing it never "delay" each other. */
  customerKey: string;
  /** Set when NearCart priced this order as one combined trip with its checkout siblings. */
  groupId: string | null;
  speed: DeliverySpeed;
  /** Minutes before now the order became READY (>= 0). */
  readyAgoMin: number;
  declinedBy: string[];
  /** Estimated weight of the goods. Missing = not considered. */
  weightKg?: number;
  /** Only for orders already on a trip: goods are in the driver's hands, so no pickup stop. */
  pickedUp?: boolean;
}

export interface PlannerStop {
  kind: "PICKUP" | "DROP";
  orderIds: string[];
  branchId?: string;
  latitude: number;
  longitude: number;
}

/** DeliveryTrip.stops may come back as a JSON string through the libSQL adapter (see
 *  parseDeclinedDriverIds) — tolerate both, and anything malformed as "no plan". */
export function parseTripStops(value: unknown): PlannerStop[] {
  let parsed = value;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(
    (stop): stop is PlannerStop =>
      typeof stop === "object" &&
      stop !== null &&
      (stop.kind === "PICKUP" || stop.kind === "DROP") &&
      Array.isArray(stop.orderIds) &&
      Number.isFinite(stop.latitude) && Number.isFinite(stop.longitude),
  );
}

/** Keep the planned stop order while removing work already completed or reassigned. */
export function remainingTripStops(value: unknown, orders: Array<{ id: string; pickedUp?: boolean }>): PlannerStop[] | null {
  const drops = new Set(orders.map((order) => order.id));
  const pickups = new Set(orders.filter((order) => !order.pickedUp).map((order) => order.id));
  const remaining: PlannerStop[] = [];
  for (const stop of parseTripStops(value)) {
    // A drop ahead of its required pickup stays unresolved, so the caller discards that plan.
    const orderIds = stop.orderIds.filter((id) =>
      stop.kind === "PICKUP" ? pickups.delete(id) : !pickups.has(id) && drops.delete(id));
    if (orderIds.length > 0) remaining.push({ ...stop, orderIds });
  }
  return pickups.size === 0 && drops.size === 0 ? remaining : null;
}

export interface PlannerTrip {
  id: string;
  stops?: PlannerStop[] | null;
  /** Every not-yet-delivered order on the trip. */
  orders: PlannerOrder[];
}

export interface PlannerDriver {
  id: string;
  location: Point;
  /** Shop-owned driver: only ever carries this branch's orders. */
  shopBranchId: string | null;
  capacity: number;
  /** What the vehicle carries at once, see vehicleLoadKg. Missing = no limit. */
  maxLoadKg?: number;
  /** Driver has active orders that were assigned outside the trip system (manual/own-driver):
   *  treated as busy and never inserted into. */
  hasUntrackedActiveOrders: boolean;
  trip: PlannerTrip | null;
}

export interface PlannerConfig {
  speedKmh: number;
  roadFactor: number;
  pickupDwellMin: number;
  dropDwellMin: number;
  holdMin: number;
  rushExtraHoldMin: number;
  saverMaxExtraMin: number;
  standardMaxExtraMin: number;
  /** Basket (same-customer) detours are allowed, but not absurd ones. */
  sameCustomerMaxExtraMin: number;
  minSavingRatio: number;
  matchRadiusKm: number;
  /** Tie-break weight: km of cost per minute of summed drop-arrival time, so among equally long
   *  routes the one that reaches customers sooner wins. */
  lambdaKmPerMin: number;
}

export interface PlannerInput {
  orders: PlannerOrder[];
  /** groupId -> number of that group's orders not READY yet but still alive (PENDING/CONFIRMED). */
  pendingGroupSiblings: Record<string, number>;
  drivers: PlannerDriver[];
  config: PlannerConfig;
}

export interface PlannedAssignment {
  driverId: string;
  /** Existing trip being extended, or null for a new trip. */
  tripId: string | null;
  /** READY orders newly given to this driver. */
  addOrderIds: string[];
  /** The full remaining plan for the driver (existing + new stops). */
  stops: PlannerStop[];
  /** First pickup -> last drop, km (what the fare is paid on). For an extended trip this is the
   *  marginal km the insertion adds. */
  routeKm: number;
  approachKm: number;
  kind: "SINGLE" | "BASKET" | "STACKED" | "INSERTED";
}

export interface PlannerHold {
  orderIds: string[];
  reason: "WAITING_FOR_BASKET_SHOPS" | "WAITING_FOR_SAVER_PARTNER";
  /** Minutes from now after which the hold stops applying. */
  releaseInMin: number;
}

export interface PlannerResult {
  assignments: PlannedAssignment[];
  holds: PlannerHold[];
  /** Ready to go but no eligible driver right now. */
  unassignedOrderIds: string[];
  rush: boolean;
}

// ───────────────────────────── geometry & time ─────────────────────────────

const EARTH_RADIUS_KM = 6371;

export function haversineKm(from: Point, to: Point): number {
  const toRad = (degrees: number) => (degrees * Math.PI) / 180;
  const dLat = toRad(to.latitude - from.latitude);
  const dLon = toRad(to.longitude - from.longitude);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.sin(dLon / 2) ** 2 * Math.cos(toRad(from.latitude)) * Math.cos(toRad(to.latitude));
  return EARTH_RADIUS_KM * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function roadKm(from: Point, to: Point, config: PlannerConfig): number {
  return haversineKm(from, to) * config.roadFactor;
}

function travelMin(km: number, config: PlannerConfig): number {
  return (km / config.speedKmh) * 60;
}

/** Orders a vehicle can carry at once. `vehicleType` is free text typed at signup. */
export function vehicleCapacity(vehicleType: string | null | undefined): number {
  const type = (vehicleType ?? "").toLowerCase();
  if (/cycle|bicycle|walk|foot/.test(type) && !/motor/.test(type)) return 2;
  if (/car|auto|rickshaw|van|tempo|truck|three|3/.test(type)) return 4;
  return 3; // bike / scooter / motorcycle / unknown
}

/** Above this an order is not for a bicycle or somebody on foot. */
const LIGHT_LOAD_KG = 10;

/** Kilos a vehicle carries at once. */
export function vehicleLoadKg(vehicleType: string | null | undefined): number {
  const orders = vehicleCapacity(vehicleType);
  return orders === 2 ? LIGHT_LOAD_KG : orders === 4 ? 150 : 30;
}

/**
 * One heavy order alone still goes on a scooter (a sack of rice does every day); it only isn't
 * combined with others. A bicycle never gets more than it can carry.
 */
function canLift(driver: PlannerDriver, orders: PlannerOrder[]): boolean {
  if (driver.maxLoadKg === undefined) return true;
  const load = [...(driver.trip?.orders ?? []), ...orders];
  const kg = load.reduce((sum, order) => sum + (order.weightKg ?? 0), 0);
  return kg <= driver.maxLoadKg || (load.length === 1 && driver.maxLoadKg > LIGHT_LOAD_KG);
}

// ───────────────────────────── stops ─────────────────────────────

/** Collapses orders into stops: one pickup per branch (skipped once picked up), one drop per customer. */
export function buildStops(orders: PlannerOrder[]): PlannerStop[] {
  const pickups = new Map<string, PlannerStop>();
  const drops = new Map<string, PlannerStop>();

  for (const order of orders) {
    if (!order.pickedUp) {
      const existing = pickups.get(order.branchId);
      if (existing) existing.orderIds.push(order.id);
      else
        pickups.set(order.branchId, {
          kind: "PICKUP",
          orderIds: [order.id],
          branchId: order.branchId,
          latitude: order.pickup.latitude,
          longitude: order.pickup.longitude,
        });
    }
    const existingDrop = drops.get(order.customerKey);
    if (existingDrop) existingDrop.orderIds.push(order.id);
    else
      drops.set(order.customerKey, {
        kind: "DROP",
        orderIds: [order.id],
        latitude: order.drop.latitude,
        longitude: order.drop.longitude,
      });
  }

  return [...pickups.values(), ...drops.values()];
}

// ───────────────────────────── route search ─────────────────────────────

/** Per-order limits a route must respect. Times in minutes from the route's time zero. */
export interface OrderLimit {
  /** Max minutes between leaving the pickup and reaching the drop. */
  maxRideMin?: number;
  /** Max absolute drop arrival time. */
  maxDropAtMin?: number;
}

export interface RouteResult {
  stops: PlannerStop[];
  /** Everything driven, including the approach from `start` when given. */
  totalKm: number;
  approachKm: number;
  /** First stop -> last stop. */
  routeKm: number;
  dropAtMin: Record<string, number>;
  rideMin: Record<string, number>;
  cost: number;
}

const MAX_EXACT_STOPS = 10;

/**
 * Cheapest feasible ordering of `stops` starting at `start` (or at the first stop when null).
 * Exact depth-first search with precedence + limit pruning up to MAX_EXACT_STOPS, cheapest
 * insertion beyond. Returns null when no ordering satisfies the limits.
 */
export function bestRoute(
  start: Point | null,
  stops: PlannerStop[],
  limits: Record<string, OrderLimit>,
  config: PlannerConfig,
): RouteResult | null {
  if (stops.length === 0) return null;
  if (stops.length > MAX_EXACT_STOPS) return insertionRoute(start, stops, limits, config);

  const pickupStopOf = new Map<string, number>();
  stops.forEach((stop, index) => {
    if (stop.kind === "PICKUP") stop.orderIds.forEach((id) => pickupStopOf.set(id, index));
  });

  let best: RouteResult | null = null;
  const visited = new Array<boolean>(stops.length).fill(false);
  const sequence: number[] = [];
  const pickupDepart: Record<string, number> = {};

  const dfs = (position: Point | null, timeMin: number, km: number, extraSum: number) => {
    if (best && km >= best.cost) return; // km is a lower bound on cost
    if (sequence.length === stops.length) {
      const cost = km + config.lambdaKmPerMin * extraSum;
      if (!best || cost < best.cost) {
        const ordered = sequence.map((index) => stops[index]!);
        best = evaluateRoute(start, ordered, limits, config);
      }
      return;
    }

    for (let index = 0; index < stops.length; index += 1) {
      if (visited[index]) continue;
      const stop = stops[index]!;
      if (position === null && stop.kind !== "PICKUP") continue;
      if (stop.kind === "DROP") {
        const blocked = stop.orderIds.some((id) => {
          const pickupIndex = pickupStopOf.get(id);
          return pickupIndex !== undefined && !visited[pickupIndex];
        });
        if (blocked) continue;
      }

      const legKm = position ? roadKm(position, stop, config) : 0;
      const arrive = timeMin + travelMin(legKm, config);
      let feasible = true;
      let addedExtra = 0;

      if (stop.kind === "DROP") {
        for (const id of stop.orderIds) {
          const limit = limits[id];
          if (limit?.maxDropAtMin !== undefined && arrive > limit.maxDropAtMin + 1e-9) feasible = false;
          const departed = pickupDepart[id];
          if (departed !== undefined && limit?.maxRideMin !== undefined && arrive - departed > limit.maxRideMin + 1e-9) {
            feasible = false;
          }
          addedExtra += arrive;
        }
      }
      if (!feasible) continue;

      const leave = arrive + (stop.kind === "PICKUP" ? config.pickupDwellMin : config.dropDwellMin);
      visited[index] = true;
      sequence.push(index);
      if (stop.kind === "PICKUP") stop.orderIds.forEach((id) => (pickupDepart[id] = leave));
      dfs(stop, leave, km + legKm, extraSum + addedExtra);
      if (stop.kind === "PICKUP") stop.orderIds.forEach((id) => delete pickupDepart[id]);
      sequence.pop();
      visited[index] = false;
    }
  };

  dfs(start, 0, 0, 0);
  return best;
}

/** Timings and km for a fixed stop order. Returns null if it breaks precedence or a limit. */
export function evaluateRoute(
  start: Point | null,
  ordered: PlannerStop[],
  limits: Record<string, OrderLimit>,
  config: PlannerConfig,
): RouteResult | null {
  let position: Point | null = start;
  let timeMin = 0;
  let totalKm = 0;
  let approachKm = 0;
  let extraSum = 0;
  const pickupDepart: Record<string, number> = {};
  const pickedIds = new Set<string>();
  const pickupIds = new Set(ordered.filter((stop) => stop.kind === "PICKUP").flatMap((stop) => stop.orderIds));
  const dropAtMin: Record<string, number> = {};
  const rideMin: Record<string, number> = {};

  for (let index = 0; index < ordered.length; index += 1) {
    const stop = ordered[index]!;
    const legKm = position ? roadKm(position, stop, config) : 0;
    if (index === 0 && start) approachKm = legKm;
    totalKm += legKm;
    const arrive = timeMin + travelMin(legKm, config);

    if (stop.kind === "DROP") {
      for (const id of stop.orderIds) {
        if (pickupIds.has(id) && !pickedIds.has(id)) return null;
        const limit = limits[id];
        if (limit?.maxDropAtMin !== undefined && arrive > limit.maxDropAtMin + 1e-9) return null;
        const departed = pickupDepart[id];
        if (departed !== undefined) {
          rideMin[id] = arrive - departed;
          if (limit?.maxRideMin !== undefined && rideMin[id] > limit.maxRideMin + 1e-9) return null;
        }
        dropAtMin[id] = arrive;
        extraSum += arrive;
      }
    }

    timeMin = arrive + (stop.kind === "PICKUP" ? config.pickupDwellMin : config.dropDwellMin);
    if (stop.kind === "PICKUP") {
      stop.orderIds.forEach((id) => {
        pickupDepart[id] = timeMin;
        pickedIds.add(id);
      });
    }
    position = stop;
  }

  return {
    stops: ordered,
    totalKm,
    approachKm,
    routeKm: totalKm - approachKm,
    dropAtMin,
    rideMin,
    cost: totalKm + config.lambdaKmPerMin * extraSum,
  };
}

/** Fallback for very large trips: insert stops one by one at their cheapest feasible position. */
function insertionRoute(
  start: Point | null,
  stops: PlannerStop[],
  limits: Record<string, OrderLimit>,
  config: PlannerConfig,
): RouteResult | null {
  // Pickups first (each before its drop is guaranteed by inserting a drop only after its pickups).
  const pickups = stops.filter((stop) => stop.kind === "PICKUP");
  const drops = stops.filter((stop) => stop.kind === "DROP");
  let route: PlannerStop[] = [];

  for (const stop of [...pickups, ...drops]) {
    let bestCandidate: RouteResult | null = null;
    for (let position = 0; position <= route.length; position += 1) {
      const candidate = [...route.slice(0, position), stop, ...route.slice(position)];
      const evaluated = evaluateRoute(start, candidate, stop.kind === "DROP" ? limits : {}, config);
      if (evaluated && (!bestCandidate || evaluated.cost < bestCandidate.cost)) bestCandidate = evaluated;
    }
    if (!bestCandidate) return null;
    route = bestCandidate.stops;
  }
  return evaluateRoute(start, route, limits, config);
}

// ───────────────────────────── jobs ─────────────────────────────

interface Job {
  orders: PlannerOrder[];
  /** Ride minutes each order needs on its own customer's best route — the "no other customer"
   *  baseline that delay budgets are measured against. */
  baselineRideMin: Record<string, number>;
  /** Own route km (first pickup -> last drop), for the savings tests. */
  ownRouteKm: number;
  customers: Set<string>;
  allSaver: boolean;
  oldestReadyAgoMin: number;
}

function sameCustomerLimits(orders: PlannerOrder[], config: PlannerConfig): Record<string, OrderLimit> {
  const limits: Record<string, OrderLimit> = {};
  for (const order of orders) {
    const direct = travelMin(roadKm(order.pickup, order.drop, config), config);
    limits[order.id] = { maxRideMin: direct + config.sameCustomerMaxExtraMin };
  }
  return limits;
}

/** Builds a job for orders of ONE customer (a basket, or several orders to one address). */
function makeCustomerJob(orders: PlannerOrder[], config: PlannerConfig): Job | null {
  const route = bestRoute(null, buildStops(orders), sameCustomerLimits(orders, config), config);
  if (!route) return null;
  return {
    orders,
    baselineRideMin: { ...route.rideMin },
    ownRouteKm: route.routeKm,
    customers: new Set(orders.map((order) => order.customerKey)),
    allSaver: orders.every((order) => order.speed === "SAVER"),
    oldestReadyAgoMin: Math.max(...orders.map((order) => order.readyAgoMin)),
  };
}

/** Limits that let other customers' orders delay each order by at most its budget. */
function mixedLimits(job: Job, config: PlannerConfig): Record<string, OrderLimit> {
  const limits: Record<string, OrderLimit> = {};
  for (const order of job.orders) {
    const budget = order.speed === "SAVER" ? config.saverMaxExtraMin : config.standardMaxExtraMin;
    limits[order.id] = { maxRideMin: (job.baselineRideMin[order.id] ?? 0) + budget };
  }
  return limits;
}

/** Same customer, not priced as one trip: start from one job per order and merge pairs only
 *  while the shared route is at least `minSavingRatio` shorter than separate ones. */
function mergeSameCustomer(orders: PlannerOrder[], config: PlannerConfig): Job[] {
  const jobs = orders.map((order) => makeCustomerJob([order], config)).filter((job): job is Job => job !== null);
  let merged = true;
  while (merged && jobs.length > 1) {
    merged = false;
    for (let i = 0; i < jobs.length && !merged; i += 1) {
      for (let j = i + 1; j < jobs.length && !merged; j += 1) {
        const combined = makeCustomerJob([...jobs[i]!.orders, ...jobs[j]!.orders], config);
        if (combined && combined.ownRouteKm <= (1 - config.minSavingRatio) * (jobs[i]!.ownRouteKm + jobs[j]!.ownRouteKm)) {
          jobs.splice(j, 1);
          jobs.splice(i, 1, combined);
          merged = true;
        }
      }
    }
  }
  return jobs;
}

function mergeJobs(a: Job, b: Job, maxOrders: number, config: PlannerConfig): Job | null {
  const orders = [...a.orders, ...b.orders];
  if (orders.length > maxOrders) return null;
  const merged: Job = {
    orders,
    baselineRideMin: { ...a.baselineRideMin, ...b.baselineRideMin },
    ownRouteKm: 0,
    customers: new Set([...a.customers, ...b.customers]),
    allSaver: a.allSaver && b.allSaver,
    oldestReadyAgoMin: Math.max(a.oldestReadyAgoMin, b.oldestReadyAgoMin),
  };
  const route = bestRoute(null, buildStops(orders), mixedLimits(merged, config), config);
  if (!route) return null;
  // Rule 4: only worth it when the shared trip is clearly shorter than two separate ones.
  if (route.routeKm > (1 - config.minSavingRatio) * (a.ownRouteKm + b.ownRouteKm)) return null;
  merged.ownRouteKm = route.routeKm;
  return merged;
}

// ───────────────────────────── eligibility ─────────────────────────────

function driverMayCarry(driver: PlannerDriver, orders: PlannerOrder[]): boolean {
  return canLift(driver, orders) && orders.every(
    (order) =>
      !order.declinedBy.includes(driver.id) &&
      (driver.shopBranchId === null || driver.shopBranchId === order.branchId),
  );
}

interface Option {
  driver: PlannerDriver;
  cost: number;
  assignment: PlannedAssignment;
}

function idleOption(driver: PlannerDriver, job: Job, config: PlannerConfig): Option | null {
  const limits = job.customers.size > 1 ? mixedLimits(job, config) : sameCustomerLimits(job.orders, config);
  const route = bestRoute(driver.location, buildStops(job.orders), limits, config);
  if (!route || route.approachKm / config.roadFactor > config.matchRadiusKm) return null;
  const kind: PlannedAssignment["kind"] =
    job.customers.size > 1 ? "STACKED" : job.orders.length > 1 ? "BASKET" : "SINGLE";
  return {
    driver,
    cost: route.cost,
    assignment: {
      driverId: driver.id,
      tripId: null,
      addOrderIds: job.orders.map((order) => order.id),
      stops: route.stops,
      routeKm: route.routeKm,
      approachKm: route.approachKm,
      kind,
    },
  };
}

/** Rule 2 applied to a driver already on a trip. */
function insertionOption(driver: PlannerDriver, job: Job, config: PlannerConfig): Option | null {
  const trip = driver.trip;
  if (!trip) return null;
  const tripCustomers = new Set(trip.orders.map((order) => order.customerKey));
  const sameCustomerOnly = [...job.customers].every((key) => tripCustomers.has(key)) && tripCustomers.size === job.customers.size;
  if (!sameCustomerOnly && !job.allSaver) return null;

  const current = (trip.stops && evaluateRoute(driver.location, trip.stops, {}, config))
    || bestRoute(driver.location, buildStops(trip.orders), {}, config);
  if (!current) return null;

  const limits: Record<string, OrderLimit> = {};
  for (const order of trip.orders) {
    if (sameCustomerOnly) continue;
    const budget = order.speed === "SAVER" ? config.saverMaxExtraMin / 2 : config.standardMaxExtraMin;
    limits[order.id] = { maxDropAtMin: (current.dropAtMin[order.id] ?? 0) + budget };
  }
  const newLimits = sameCustomerOnly ? sameCustomerLimits(job.orders, config) : mixedLimits(job, config);
  if (!sameCustomerOnly) {
    // A Saver newcomer must also not sit in the driver's box while the driver finishes everything
    // else: its drop may be at most `saverMaxExtraMin` later than a straight run from here.
    for (const order of job.orders) {
      const straight =
        travelMin(roadKm(driver.location, order.pickup, config), config) +
        config.pickupDwellMin +
        (job.baselineRideMin[order.id] ?? 0);
      newLimits[order.id] = { ...newLimits[order.id], maxDropAtMin: straight + config.saverMaxExtraMin };
    }
  }
  Object.assign(limits, newLimits);

  const route = bestRoute(driver.location, buildStops([...trip.orders, ...job.orders]), limits, config);
  if (!route) return null;
  const marginalKm = route.totalKm - current.totalKm;
  if (marginalKm > (1 - config.minSavingRatio) * job.ownRouteKm) return null;
  const firstNewPickup = route.stops.find((stop) => stop.kind === "PICKUP" && stop.orderIds.some((id) => job.orders.some((o) => o.id === id)));
  if (firstNewPickup && haversineKm(driver.location, firstNewPickup) > config.matchRadiusKm) return null;

  return {
    driver,
    // Compare incremental route cost with a fresh driver's full route cost. Both include
    // travel and drop timing, so a short detour with a long wait isn't treated as free.
    cost: route.cost - current.cost,
    assignment: {
      driverId: driver.id,
      tripId: trip.id,
      addOrderIds: job.orders.map((order) => order.id),
      stops: route.stops,
      routeKm: Math.max(0, marginalKm),
      approachKm: 0,
      kind: "INSERTED",
    },
  };
}

// ───────────────────────────── the planner ─────────────────────────────

export function planDispatch(input: PlannerInput): PlannerResult {
  const { config } = input;
  const result: PlannerResult = { assignments: [], holds: [], unassignedOrderIds: [], rush: false };

  const idleDrivers = input.drivers.filter((driver) => !driver.trip && !driver.hasUntrackedActiveOrders);
  const busyDrivers = input.drivers.filter((driver) => driver.trip && !driver.hasUntrackedActiveOrders);

  // 1. Group ready orders by combined basket, then by customer+address.
  const byKey = new Map<string, PlannerOrder[]>();
  for (const order of input.orders) {
    const key = order.groupId ? `g:${order.groupId}` : `c:${order.customerKey}`;
    const bucket = byKey.get(key);
    if (bucket) bucket.push(order);
    else byKey.set(key, [order]);
  }

  // Rush is judged on customer groups vs idle drivers, before any holding decision.
  result.rush = byKey.size >= 3 && byKey.size > 1.5 * Math.max(idleDrivers.length, 0);
  const holdMin = config.holdMin + (result.rush ? config.rushExtraHoldMin : 0);
  // Rush can change how long Saver orders wait, but cannot increase vehicle capacity.
  const maxOrders = Math.max(
    1,
    ...idleDrivers.map((driver) => driver.capacity),
    ...busyDrivers.map((driver) => driver.capacity - (driver.trip?.orders.length ?? 0)),
  );

  const usedDrivers = new Set<string>();
  const optionsFor = (job: Job) => {
    const options: Option[] = [];
    for (const driver of busyDrivers) {
      if (usedDrivers.has(driver.id) || !driverMayCarry(driver, job.orders)) continue;
      if ((driver.trip?.orders.length ?? 0) + job.orders.length > driver.capacity) continue;
      const option = insertionOption(driver, job, config);
      if (option) options.push(option);
    }
    const hasInsertion = options.length > 0;
    for (const driver of idleDrivers) {
      if (usedDrivers.has(driver.id) || !driverMayCarry(driver, job.orders)) continue;
      if (job.orders.length > driver.capacity) continue;
      const option = idleOption(driver, job, config);
      if (option) options.push(option);
    }
    options.sort((a, b) => a.cost - b.cost || a.driver.id.localeCompare(b.driver.id));
    return { job, options, hasInsertion };
  };

  const jobs: Job[] = [];
  for (const [key, orders] of byKey) {
    // Rule 1: a combined basket waits for its other shops, within the hold window.
    if (key.startsWith("g:")) {
      const groupId = key.slice(2);
      const waiting = input.pendingGroupSiblings[groupId] ?? 0;
      const oldest = Math.max(...orders.map((order) => order.readyAgoMin));
      if (waiting > 0 && oldest < holdMin) {
        result.holds.push({ orderIds: orders.map((o) => o.id), reason: "WAITING_FOR_BASKET_SHOPS", releaseInMin: holdMin - oldest });
        continue;
      }
    }
    // A combined basket was PRICED as one trip, so it rides as one. Anything else from the same
    // customer (shops too far apart to be combined — e.g. opposite directions — or a repeat
    // order) was charged separately, so it only shares a driver when that genuinely saves
    // distance (rule 4); otherwise each shop gets its own driver and nobody waits on a detour.
    if (key.startsWith("g:")) {
      const job = makeCustomerJob(orders, config);
      if (job) jobs.push(job);
      else orders.forEach((order) => jobs.push(makeCustomerJob([order], config) as Job));
    } else {
      jobs.push(...mergeSameCustomer(orders, config));
    }
  }

  // 2. Clarke–Wright: merge SAVER jobs of different customers, biggest saving first.
  let merged = true;
  while (merged) {
    merged = false;
    let bestPair: { i: number; j: number; job: Job; saving: number } | null = null;
    for (let i = 0; i < jobs.length; i += 1) {
      const left = jobs[i]!;
      if (!left.allSaver) continue;
      for (let j = i + 1; j < jobs.length; j += 1) {
        const right = jobs[j]!;
        if (!right.allSaver) continue;
        const candidate = mergeJobs(left, right, maxOrders, config);
        if (!candidate) continue;
        const saving = left.ownRouteKm + right.ownRouteKm - candidate.ownRouteKm;
        if ((!bestPair || saving > bestPair.saving) && optionsFor(candidate).options.length > 0) {
          bestPair = { i, j, job: candidate, saving };
        }
      }
    }
    if (bestPair) {
      jobs.splice(bestPair.j, 1);
      jobs.splice(bestPair.i, 1, bestPair.job);
      merged = true;
    }
  }

  // 3. Options per job; SAVER singles with no insertion option wait for a partner (rule 3).
  let pending: Array<ReturnType<typeof optionsFor>> = [];
  for (const job of jobs) {
    const entry = optionsFor(job);
    // Nobody can take the whole job (e.g. a 4-shop basket and only 2-order bicycles online):
    // send its orders separately rather than not at all. The customer keeps the lower price.
    if (entry.options.length === 0 && job.orders.length > 1) {
      for (const order of job.orders) {
        const single = makeCustomerJob([order], config);
        if (single) pending.push(optionsFor(single));
      }
      continue;
    }
    pending.push(entry);
  }

  pending = pending.filter(({ job, hasInsertion }) => {
    const waitForPartner =
      job.allSaver && job.orders.length === 1 && !job.orders[0]!.groupId &&
      !hasInsertion && job.oldestReadyAgoMin < holdMin;
    if (waitForPartner) {
      result.holds.push({
        orderIds: job.orders.map((o) => o.id),
        reason: "WAITING_FOR_SAVER_PARTNER",
        releaseInMin: holdMin - job.oldestReadyAgoMin,
      });
    }
    return !waitForPartner;
  });

  // 4. Regret-greedy assignment: serve first the job that loses most if it misses its best driver.
  const firstOrderId = (job: Job) => job.orders.reduce((first, order) => order.id < first ? order.id : first, job.orders[0]!.id);
  while (pending.length > 0) {
    let pickIndex = -1;
    let pickRegret = -Infinity;
    pending.forEach(({ options, job }, index) => {
      const usable = options.filter((option) => !usedDrivers.has(option.driver.id));
      if (usable.length === 0) return;
      const regret = usable.length > 1 ? usable[1]!.cost - usable[0]!.cost : Number.MAX_SAFE_INTEGER - usable[0]!.cost;
      const picked = pending[pickIndex]?.job;
      const earlier = picked && (job.oldestReadyAgoMin > picked.oldestReadyAgoMin ||
        (job.oldestReadyAgoMin === picked.oldestReadyAgoMin && firstOrderId(job) < firstOrderId(picked)));
      if (regret > pickRegret || (regret === pickRegret && earlier)) {
        pickRegret = regret;
        pickIndex = index;
      }
    });
    if (pickIndex === -1) {
      // A driver's capacity may have been available when options were built, then consumed
      // by another job. Retry remaining baskets separately with the still-unused drivers.
      // Otherwise a pile-up can strand a whole basket beside several idle smaller vehicles.
      if (!pending.some(({ job }) => job.orders.length > 1)) break;
      pending = pending.flatMap((entry) => {
        if (entry.job.orders.length === 1) return [entry];
        return entry.job.orders.flatMap((order) => {
          const single = makeCustomerJob([order], config);
          return single ? [optionsFor(single)] : [];
        });
      });
      continue;
    }
    const { options } = pending[pickIndex]!;
    const chosen = options.find((option) => !usedDrivers.has(option.driver.id)) as Option;
    usedDrivers.add(chosen.driver.id);
    result.assignments.push(chosen.assignment);
    pending.splice(pickIndex, 1);
  }

  // 5. Whatever is left has no driver right now; the next tick tries again.
  for (const { job } of pending) {
    job.orders.forEach((order) => result.unassignedOrderIds.push(order.id));
  }

  return result;
}

/** Driver pay for a trip (owner decision 2026-09-26): base + per km + per extra stop, never more
 *  than paying every order separately and never less than the dearest single order. */
export function tripFare(
  routeKm: number,
  stopCount: number,
  standaloneFares: number[],
  fare: { base: number; perKm: number; extraStop: number; min: number; max: number },
): number {
  const raw = fare.base + fare.perKm * routeKm + fare.extraStop * Math.max(0, stopCount - 2);
  const clampSingle = (value: number) => Math.min(Math.max(value, fare.min), fare.max);
  if (standaloneFares.length <= 1) return round2(clampSingle(raw));
  const floor = Math.max(...standaloneFares);
  const ceiling = standaloneFares.reduce((sum, value) => sum + value, 0);
  return round2(Math.min(Math.max(raw, floor), ceiling));
}

/** Splits `total` across orders proportionally to their standalone fares; sums exactly. */
export function allocateFare(total: number, weights: Array<{ id: string; weight: number }>): Record<string, number> {
  const allocation: Record<string, number> = {};
  if (weights.length === 0) return allocation;
  const weightSum = weights.reduce((sum, entry) => sum + Math.max(entry.weight, 0), 0);
  let assigned = 0;
  weights.forEach((entry, index) => {
    if (index === weights.length - 1) {
      allocation[entry.id] = round2(total - assigned);
      return;
    }
    const share = weightSum > 0 ? (total * Math.max(entry.weight, 0)) / weightSum : total / weights.length;
    allocation[entry.id] = round2(share);
    assigned += allocation[entry.id]!;
  });
  return allocation;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}
