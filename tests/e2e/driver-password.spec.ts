/** A lost or stolen phone: a new password ends the login on it, and it shows no more alerts. */
import jwt from "jsonwebtoken";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const pushes = vi.hoisted(() => vi.fn(async (_push: { tokens: string[]; title: string }) => undefined));
vi.mock("../../src/services/push-notification.service", async (original) => ({ ...(await original<object>()), sendPushToTokens: pushes }));

import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/config/prisma";
import { getSuperAdminToken } from "../helpers/auth";
import { setupVerifiedDriver, type TestDriver } from "../helpers/driver";

// Kanyakumari: far from the drivers of every other file.
const SPOT = { latitude: 8.0883, longitude: 77.5385 };
const OLD = "DriverPass123!";
const NEW = "BrandNew456!";
const post = (path: string, body: object, token = "") => request(app).post(`/api${path}`).set("Authorization", `Bearer ${token}`).send(body);
const signedIn = (token: string) => request(app).get("/api/driver/upi").set("Authorization", `Bearer ${token}`);

let driver: TestDriver;
beforeEach(async () => {
  driver = await setupVerifiedDriver(await getSuperAdminToken(), SPOT);
});

describe("the driver's password", () => {
  it("logs every other phone out, and this one goes on", async () => {
    const { phone } = await prisma.driver.findUniqueOrThrow({ where: { id: driver.driverId } });
    const stolen = (await post("/driver-auth/login", { phone, password: OLD })).body;
    expect(stolen.refreshToken).toBeTruthy();
    const [here, there] = [`ExponentPushToken[here-${driver.driverId}]`, `ExponentPushToken[there-${driver.driverId}]`];
    await prisma.deviceToken.createMany({ data: [here, there].map((expoPushToken) => ({ ownerType: "DRIVER", ownerId: driver.driverId, expoPushToken })) });

    expect((await post("/driver/change-password", { currentPassword: "not-this-one", newPassword: NEW }, driver.token)).status).toBe(403);
    expect((await post("/driver/change-password", { currentPassword: OLD, newPassword: "short" }, driver.token)).status).toBe(400);
    expect((await post("/driver-auth/refresh", { refreshToken: stolen.refreshToken })).status).toBe(200);

    const changed = await post("/driver/change-password", { currentPassword: OLD, newPassword: NEW, expoPushToken: here }, driver.token);
    expect(changed.status).toBe(200);
    // The login on the stolen phone is hours old, and requests already on their way get a minute.
    const hoursOld = jwt.sign({ driverId: driver.driverId, type: "driver", iat: Math.floor(Date.now() / 1000) - 7200 }, env.JWT_SECRET, { expiresIn: "1d" });
    expect((await signedIn(hoursOld)).status).toBe(200);
    await prisma.driver.update({ where: { id: driver.driverId }, data: { loginsValidFrom: new Date(Date.now() - 90_000) } });
    expect((await signedIn(hoursOld)).status).toBe(401);

    expect((await signedIn(changed.body.data.token)).status).toBe(200);
    expect((await post("/driver-auth/refresh", { refreshToken: stolen.refreshToken })).status).toBe(401);
    expect((await post("/driver-auth/refresh", { refreshToken: changed.body.data.refreshToken })).status).toBe(200);
    expect((await prisma.deviceToken.findMany({ where: { ownerId: driver.driverId } })).map((row) => row.expoPushToken)).toEqual([here]);
    expect((await post("/driver-auth/login", { phone, password: OLD })).status).toBe(401);
    expect((await post("/driver-auth/login", { phone, password: NEW })).status).toBe(200);
  });

  it("is for one phone at a time: a new login ends the old one and says so there", async () => {
    const { phone } = await prisma.driver.findUniqueOrThrow({ where: { id: driver.driverId } });
    const oldPhone = `ExponentPushToken[old-${driver.driverId}]`;
    const login = async () => (await post("/driver-auth/login", { phone, password: OLD })).body as { token: string; refreshToken: string };
    const first = await login();
    await prisma.deviceToken.create({ data: { ownerType: "DRIVER", ownerId: driver.driverId, expoPushToken: oldPhone } });
    pushes.mockClear();

    const second = await login();
    expect(pushes.mock.calls.map(([push]) => [push.tokens, push.title])).toEqual([[[oldPhone], "Logged in on another phone"]]);
    expect(await prisma.deviceToken.count({ where: { ownerId: driver.driverId } })).toBe(0);
    expect((await post("/driver-auth/refresh", { refreshToken: first.refreshToken })).status).toBe(401);
    expect((await signedIn(second.token)).status).toBe(200);
    // Logged out before logging in elsewhere: nobody to tell.
    pushes.mockClear();
    await login();
    expect(pushes).not.toHaveBeenCalled();
  });
});
