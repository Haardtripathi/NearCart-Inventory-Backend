import { describe, expect, it } from "vitest";
import request from "supertest";

import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/config/prisma";
import { countMissedOffers, expireUnacceptedOffers } from "../../src/modules/driver-orders/driver-orders.service";
import { areaMaker, createShop, newDriver, readyOrder, row, type Shop } from "../helpers/goods-payment";
import type { TestDriver } from "../helpers/driver";

// An order the dispatcher adds to a trip the driver has already taken. Until 2026-12-26 saying no to
// it, or not hearing the phone while riding, also took away the order they were riding to.
const nextArea = areaMaker({ lat: 26.4499, lng: 80.3319 }); // Kanpur, this file only

const call = (driver: TestDriver, method: "get" | "post", path: string, body?: object) =>
  request(app)[method](`/api/driver/orders${path}`)
    .set("Authorization", `Bearer ${driver.token}`)
    .set("X-Driver-Client-Caps", "accept")
    .send(body);
const mine = async (driver: TestDriver) => (await call(driver, "get", "").expect(200)).body.data as Array<Record<string, any>>;
const age = (id: string, seconds: number) =>
  prisma.salesOrder.update({ where: { id }, data: { assignedAt: new Date(Date.now() - seconds * 1000) } });
const done = (...ids: string[]) => prisma.salesOrder.updateMany({ where: { id: { in: ids } }, data: { status: "CANCELLED" } });

describe("an order added to a running trip", () => {
  let shop: Shop;
  let driver: TestDriver;
  let first: string;

  /** The driver has taken `first`; `count` Saver orders to the same door join the trip. */
  async function added(count = 1) {
    shop = await createShop(nextArea());
    driver = await newDriver(shop);
    await mine(driver);
    first = await readyOrder(shop);
    expect((await row(first)).assignedDriverId).toBe(driver.driverId);
    await call(driver, "post", `/${first}/accept`).expect(200);
    const ids: string[] = [];
    for (let i = 0; i < count; i += 1) ids.push(await readyOrder(shop, { speed: "SAVER" }));
    for (const id of ids) {
      expect((await row(id)).deliveryTripId).toBe((await row(first)).deliveryTripId);
    }
    return ids;
  }

  it("is asked separately, and says what it adds to the pay", async () => {
    const [second] = await added();
    const list = await mine(driver);
    const of = (id: string) => list.find((order) => order.id === id)!;
    expect(of(first)).toMatchObject({ addedTripPay: null, offerExpiresAt: null });
    expect(of(second!).acceptedAt).toBeNull();
    expect(of(second!).offerExpiresAt).not.toBeNull();
    // One more door.
    expect(of(second!).addedTripPay).toBe(env.DRIVER_FARE_EXTRA_STOP);

    await call(driver, "post", `/${second}/accept`).expect(200);
    expect((await mine(driver)).map((order) => [order.addedTripPay, order.offerExpiresAt])).toEqual([[null, null], [null, null]]);
    await done(first, second!);
  });

  it("said no to: only that order goes, to the next driver", async () => {
    const [second] = await added();
    const other = await newDriver(shop);
    // Past the time a Saver order waits for a partner.
    await prisma.salesOrder.update({ where: { id: second! }, data: { readyAt: new Date(Date.now() - 30 * 60_000) } });
    await call(driver, "post", `/${second}/decline`, { reason: "NOT_ENOUGH_CASH" }).expect(200);
    expect((await row(first)).assignedDriverId).toBe(driver.driverId);
    expect((await mine(driver)).map((order) => order.id)).toEqual([first]);
    expect((await row(second!)).assignedDriverId).toBe(other.driverId);
    await done(first, second!);
  });

  it("not answered on the phone: the driver keeps their trip and gets no missed offer", async () => {
    const [second] = await added();
    await call(driver, "post", `/${second}/decline`, { reason: "TIMEOUT" }).expect(200);
    expect((await row(first)).assignedDriverId).toBe(driver.driverId);
    expect((await row(second!)).assignedDriverId).toBeNull();
    expect(await countMissedOffers(driver.driverId)).toBe(0);
    await done(first, second!);
  });

  it("no answer at all: taken back after 90 s, with everything that was added with it", async () => {
    const [second, third] = await added(2);
    await age(second!, 100);
    await age(third!, 100);
    await age(first, 100);
    await expireUnacceptedOffers();
    expect((await row(first)).assignedDriverId).toBe(driver.driverId);
    expect((await row(second!)).assignedDriverId).toBeNull();
    expect((await row(third!)).assignedDriverId).toBeNull();
    expect(await countMissedOffers(driver.driverId)).toBe(0);
    await done(first, second!, third!);
  });

  it("the driver gives up what they had accepted: the whole trip goes, as before", async () => {
    const [second] = await added();
    await call(driver, "post", `/${first}/decline`).expect(200);
    expect((await row(first)).assignedDriverId).toBeNull();
    expect((await row(second!)).assignedDriverId).toBeNull();
    await done(first, second!);
  });
});
