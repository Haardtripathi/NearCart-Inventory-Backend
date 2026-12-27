/** A driver deletes the account: not with an order in hand or money open, and nothing personal stays. */
import bcrypt from "bcrypt";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const cloud = vi.hoisted(() => ({ remove: vi.fn(async () => true) }));
vi.mock("../../src/modules/uploads/uploads.service", async (original) => ({
  ...(await original<typeof import("../../src/modules/uploads/uploads.service")>()),
  deleteCloudinaryImage: cloud.remove,
}));

import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/config/prisma";
import { weekStartOf } from "../../src/modules/goods-payments/driver-weeks.service";
import type { TestDriver } from "../helpers/driver";
import { areaMaker, asDriver, asShop, createShop, newDriver, readyOrder, row } from "../helpers/goods-payment";

// In the sea south of India, this file only: areas run 40 km east each, and those of goods-payment.spec.ts reach Madurai.
const nextArea = areaMaker({ lat: 5.5, lng: 78.1198 });
// What setupVerifiedDriver registers with.
const PASSWORD = "DriverPass123!";

const remove = (driver: TestDriver, password = PASSWORD) =>
  request(app).post("/api/driver-auth/delete-account").set("Authorization", `Bearer ${driver.token}`).send({ password });
const outcome = (response: request.Response) => [response.status, response.body.errors?.code];

beforeAll(() => { env.DRIVER_GOODS_PAYMENT_ENABLED = true; });
afterAll(() => { env.DRIVER_GOODS_PAYMENT_ENABLED = false; });

describe("a driver deletes the account", () => {
  it("needs the driver's own password", async () => {
    const driver = await newDriver(await createShop(nextArea()));
    // 401 would sign the app out.
    expect((await remove(driver, "not it")).status).toBe(403);
    expect((await asDriver(driver).call("get", "/orders")).status).toBe(200);
    expect((await request(app).post("/api/driver-auth/delete-account").send({ password: PASSWORD })).status).toBe(401);
  });

  it("waits for the order in hand, the shop's money and the week with NearCart", async () => {
    const shop = await createShop(nextArea());
    const driver = await newDriver(shop);
    const [d, s] = [asDriver(driver), asShop(shop)];
    const id = await readyOrder(shop);
    expect((await row(id)).assignedDriverId).toBe(driver.driverId);
    expect(outcome(await remove(driver))).toEqual([409, "ORDER_IN_HAND"]);

    await d.accept(id);
    expect((await d.pay([id], 500)).status).toBe(200);
    expect((await d.step(id, "pickup")).status).toBe(200);
    expect((await d.step(id, "deliver")).status).toBe(200);
    expect(outcome(await remove(driver))).toEqual([409, "SHOP_PAYMENT_OPEN"]);

    expect((await s.answer(id, true)).status).toBe(200);
    // Whatever the fare of this test's route is, make the week uneven.
    await prisma.salesOrder.update({ where: { id }, data: { driverDeliveryFee: 45 } });
    const owed = await remove(driver);
    expect(outcome(owed)).toEqual([409, "WEEK_NOT_SETTLED"]);
    expect(owed.body.message).toContain("NearCart still owes you ₹15");

    await prisma.driverWeekSettlement.create({ data: { driverId: driver.driverId, weekStart: weekStartOf(new Date()), amount: 15, settledById: "admin" } });
    expect((await remove(driver)).status).toBe(200);
    // The delivery itself stays in the books.
    expect(await row(id)).toMatchObject({ status: "DELIVERED", assignedDriverId: driver.driverId });
  });

  it("removes everything personal, signs out, and frees the phone number", async () => {
    const shop = await createShop(nextArea());
    const driver = await newDriver(shop);
    const { driverId } = driver;
    const photos = { vehiclePhotoUrl: "https://photos.test/bike.jpg", licensePhotoUrl: "https://photos.test/licence.jpg" };
    const before = await prisma.driver.update({
      where: { id: driverId },
      data: { ...photos, licenseNumber: "GJ01 20200001234", licenseHolderName: "Ravi Shah", licenseDob: "1990-01-01", shopBranchId: shop.branchId, shopJoinedAt: new Date() },
    });
    await prisma.deviceToken.create({ data: { ownerType: "DRIVER", ownerId: driverId, expoPushToken: `ExponentPushToken[${driverId}]` } });
    cloud.remove.mockClear();

    expect((await remove(driver)).status).toBe(200);

    const after = await prisma.driver.findUniqueOrThrow({ where: { id: driverId } });
    expect(after).toMatchObject({
      fullName: "Deleted driver", email: null, status: "SUSPENDED", isAvailableForAssignment: false, lastKnownLatitude: null,
      vehiclePhotoUrl: null, licensePhotoUrl: null, licenseNumber: null, licenseHolderName: null, licenseDob: null, shopBranchId: null,
    });
    expect(JSON.stringify(after)).not.toContain(before.phone.slice(-10));
    expect(await bcrypt.compare(PASSWORD, after.passwordHash)).toBe(false);
    expect(await prisma.driverRefreshToken.count({ where: { driverId } })).toBe(0);
    expect(await prisma.deviceToken.count({ where: { ownerType: "DRIVER", ownerId: driverId } })).toBe(0);
    const logs = await prisma.auditLog.findMany({ where: { entityType: "Driver", entityId: driverId } });
    expect(logs.map((log) => log.action)).toEqual(expect.arrayContaining(["DRIVER_REGISTER", "DELETE"]));
    expect(JSON.stringify(logs)).not.toContain(before.phone.slice(-10));
    expect(cloud.remove.mock.calls.flat()).toEqual([photos.vehiclePhotoUrl, photos.licensePhotoUrl]);

    expect((await asDriver(driver).call("get", "/orders")).status).toBe(403);
    expect((await request(app).post("/api/driver-auth/login").send({ phone: before.phone, password: PASSWORD })).status).toBe(401);
    const list = await request(app).get("/api/platform/drivers?limit=100").set("Authorization", `Bearer ${shop.token}`);
    expect(list.status).toBe(200);
    expect(list.body.data.items.map((item: { id: string }) => item.id)).not.toContain(driverId);

    const again = await request(app).post("/api/driver-auth/register").send({
      fullName: "Ravi Shah", phone: before.phone, email: before.email, password: PASSWORD, vehicleType: "bike", vehicleNumber: "GJ01AB1234",
    });
    expect(again.status, JSON.stringify(again.body)).toBe(201);
  });
});
