/** "Find a driver" by the shop asks again the drivers who missed or declined the order. */
import { describe, expect, it } from "vitest";

import { areaMaker, asDriver, asShop, createShop, newDriver, readyOrder, row } from "../helpers/goods-payment";
import { offsetCoords } from "../helpers/geo";
import { uniqueSuffix } from "../helpers/ids";

// Coimbatore — dedicated to this file (every geo spec has its own far-apart city).
const nextArea = areaMaker({ lat: 11.0168, lng: 76.9558 });
const findDriver = (shop: Parameters<typeof asShop>[0], id: string) => asShop(shop).call("post", `/sales-orders/${id}/dispatch`, { dispatchMode: "NEARCART" });

describe("the shop asks for a driver again", () => {
  it("offers the order to the only driver around, who missed it once", async () => {
    const shop = await createShop(nextArea());
    const driver = await newDriver(shop);
    const id = await readyOrder(shop);
    expect((await row(id)).assignedDriverId).toBe(driver.driverId);

    expect((await asDriver(driver).call("post", `/orders/${id}/decline`, { reason: "TIMEOUT" })).status).toBe(200);
    // Not by itself: that would ring the same driver again and again.
    expect((await row(id)).assignedDriverId).toBeNull();

    const again = await findDriver(shop, id);
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(again.body.data.assignedDriverId).toBe(driver.driverId);
  });

  it("offers a two-shop basket whole again", async () => {
    const at = nextArea();
    const [first, second] = [await createShop(at), await createShop(offsetCoords(at, { north: 0.3, east: 0 }))];
    const driver = await newDriver(first);
    const groupId = `again-${uniqueSuffix()}`;
    const phone = "9876501234";
    const [a, b] = [await readyOrder(first, { groupId, phone }), await readyOrder(second, { groupId, phone })];
    const trip = (await row(b)).deliveryTripId;
    expect(trip).not.toBeNull();
    expect((await row(a)).deliveryTripId).toBe(trip);

    expect((await asDriver(driver).call("post", `/orders/${a}/decline`, { reason: "TIMEOUT" })).status).toBe(200);
    expect([(await row(a)).assignedDriverId, (await row(b)).assignedDriverId]).toEqual([null, null]);

    expect((await findDriver(second, b)).status).toBe(200);
    const [rowA, rowB] = [await row(a), await row(b)];
    expect([rowA.assignedDriverId, rowB.assignedDriverId]).toEqual([driver.driverId, driver.driverId]);
    expect(rowA.deliveryTripId).toBe(rowB.deliveryTripId);
  });
});
