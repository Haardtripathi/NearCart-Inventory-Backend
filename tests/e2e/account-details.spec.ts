/** People change: a new SIM, a new scooter, an email typed wrong. And what the admin sees about a driver. */
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const outside = vi.hoisted(() => ({ mails: [] as Array<{ to: string; subject: string; text: string }>, admins: vi.fn(async (..._args: unknown[]) => undefined) }));
vi.mock("../../src/utils/mailer", async (original) => ({
  ...(await original<object>()),
  sendMail: async (mail: { to: string; subject: string; text: string }) => void outside.mails.push(mail),
}));
vi.mock("../../src/services/push-notification.service", async (original) => ({ ...(await original<object>()), sendPushToAdmins: outside.admins }));

import { app } from "../../src/app";
import { prisma } from "../../src/config/prisma";
import * as redis from "../../src/config/redis";
import { getSuperAdminToken } from "../helpers/auth";
import { setupVerifiedDriver, type TestDriver } from "../helpers/driver";
import { addMember, areaMaker, createShop } from "../helpers/goods-payment";
import { fakeRedis } from "../helpers/redis";

const as = (token: string, method: "get" | "patch" | "post", path: string, body?: object) => request(app)[method](`/api${path}`).set("Authorization", `Bearer ${token}`).send(body);
const codeFor = (email: string) => /\d{6}/.exec(outside.mails.filter((mail) => mail.to === email).at(-1)?.text ?? "")?.[0];
const newVehicles = () => outside.admins.mock.calls.filter(([push]) => (push as { title: string }).title.endsWith("has a new vehicle")).length;
const row = (id: string) => prisma.driver.findUniqueOrThrow({ where: { id } });
const phone = () => `+919${String(Math.floor(Math.random() * 1e9)).padStart(9, "0")}`;
// Kanyakumari: far from the drivers of every other file.
const SPOT = { latitude: 8.0883, longitude: 77.5385 };
const nextArea = areaMaker({ lat: 8.0883, lng: 77.5385 });
const DRIVER_PASSWORD = "DriverPass123!";
const MEMBER_PASSWORD = "MemberPass123!";

let driver: TestDriver;
let admin: string;
beforeEach(async () => {
  admin = await getSuperAdminToken();
  driver = await setupVerifiedDriver(admin, SPOT);
  outside.mails.length = 0;
  outside.admins.mockClear();
  vi.spyOn(redis, "getRedisClient").mockReturnValue(fakeRedis().client);
});
afterEach(() => vi.restoreAllMocks());

describe("a new email", () => {
  it("counts only after the code from the new address", async () => {
    const before = await row(driver.driverId);
    const typo = `typo-${driver.driverId}@test.local`;
    const right = `Right-${driver.driverId}@Test.local`;
    const start = (email: string, password = DRIVER_PASSWORD) => as(driver.token, "post", "/driver/change-email", { email, password });
    const finish = (email: string, code: string) => as(driver.token, "post", "/driver/change-email/confirm", { email, code });

    expect((await start(right, "wrong-password")).status).toBe(403);
    expect((await start(typo)).status).toBe(200);
    // Nothing arrives there: the right one can follow at once, and the old email still works.
    expect((await start(right)).status).toBe(200);
    expect((await row(driver.driverId)).email).toBe(before.email);
    // A code belongs to the address it was sent to.
    expect((await finish(right, codeFor(typo)!)).status).toBe(400);
    const done = await finish(right, codeFor(right.toLowerCase())!);
    expect([done.status, done.body.data]).toEqual([200, { email: right.toLowerCase() }]);
    expect(await row(driver.driverId)).toMatchObject({ email: right.toLowerCase(), emailVerified: true });
    // Once only.
    expect((await finish(right, codeFor(right.toLowerCase())!)).status).toBe(400);
  });

  it("can't be somebody else's, and works for people at a shop too", async () => {
    const other = await setupVerifiedDriver(admin, SPOT);
    const taken = `taken-${other.driverId}@test.local`;
    await prisma.driver.update({ where: { id: other.driverId }, data: { email: taken } });
    expect((await as(driver.token, "post", "/driver/change-email", { email: taken, password: DRIVER_PASSWORD })).status).toBe(409);

    const owner = await addMember(await createShop(nextArea()), "MANAGER");
    const old = (await as(owner.token, "get", "/auth/me")).body.data as { id: string; email: string };
    const email = `new-${old.id}@test.local`;
    expect((await as(owner.token, "post", "/auth/change-email", { email, password: MEMBER_PASSWORD })).status).toBe(200);
    expect((await as(owner.token, "post", "/auth/change-email/confirm", { email, code: codeFor(email)! })).status).toBe(200);
    expect((await request(app).post("/api/auth/login").send({ email, password: MEMBER_PASSWORD })).status).toBe(200);
    // The old address hears about it.
    expect(outside.mails.some((mail) => mail.to === old.email && mail.subject === "Your NearCart email was changed")).toBe(true);
  });
});

describe("a driver's own details", () => {
  const save = (body: object) => as(driver.token, "patch", "/driver/details", body);

  it("changes the phone number, unless another driver has it", async () => {
    const number = phone();
    const saved = await save({ phone: number.slice(3) });
    expect([saved.status, saved.body.data.phone]).toEqual([200, number]);
    const other = await setupVerifiedDriver(admin, SPOT);
    expect((await save({ phone: (await row(other.driverId)).phone })).status).toBe(409);
    expect((await save({ phone: "12345" })).status).toBe(400);
    expect(newVehicles()).toBe(0);
  });

  it("asks for a new photo of a new vehicle and tells the admins", async () => {
    await prisma.driver.update({ where: { id: driver.driverId }, data: { vehicleNumber: "GJ01AB1234", vehiclePhotoUrl: "https://example.com/old.jpg", vehiclePlateVerified: true } });
    // The same plate, only written another way.
    await save({ vehicleNumber: "GJ 01 AB 1234" });
    expect((await row(driver.driverId)).vehiclePhotoUrl).not.toBeNull();

    expect((await save({ vehicleType: "Scooter", vehicleNumber: "GJ05XY9999" })).status).toBe(200);
    expect(await row(driver.driverId)).toMatchObject({ vehicleType: "Scooter", vehicleNumber: "GJ05XY9999", vehiclePhotoUrl: null, vehiclePlateVerified: false, status: "VERIFIED" });
    expect(newVehicles()).toBe(1);
    expect((await save({ vehicleNumber: " " })).status).toBe(400);
  });

  it("needs a licence to go from a bicycle to a scooter", async () => {
    await prisma.driver.update({ where: { id: driver.driverId }, data: { vehicleType: "Bicycle", vehicleNumber: "No number plate", licensePhotoUrl: null } });
    const refused = await save({ vehicleType: "Scooter", vehicleNumber: "GJ05XY9999" });
    expect([refused.status, refused.body.errors?.code]).toEqual([409, "LICENCE_NEEDED"]);
    await prisma.driver.update({ where: { id: driver.driverId }, data: { licensePhotoUrl: "https://example.com/licence.jpg" } });
    expect((await save({ vehicleType: "Scooter" })).status).toBe(400);
    expect((await save({ vehicleType: "Scooter", vehicleNumber: "GJ05XY9999" })).status).toBe(200);
    expect((await save({ vehicleType: "Bicycle" })).body.data.vehicleNumber).toBe("No number plate");
  });
});

describe("a bicycle", () => {
  const signUp = (vehicleType: string, vehicleNumber?: string) =>
    request(app).post("/api/driver-auth/register").send({ fullName: "Cycle Rider", phone: phone(), password: DRIVER_PASSWORD, vehicleType, vehicleNumber });

  it("needs no number plate and no licence", async () => {
    expect((await signUp("Scooter")).status).toBe(400);
    const signedUp = await signUp("Bicycle");
    expect([signedUp.status, signedUp.body.driver.vehicleNumber]).toEqual([201, "No number plate"]);
    const id = signedUp.body.driver.id as string;
    const status = async () => (await as(signedUp.body.verificationToken, "get", "/driver/verification/status")).body.data;
    expect(await status()).toMatchObject({ needsLicence: false, documentsOnFile: false });
    await prisma.driver.update({ where: { id }, data: { vehiclePhotoUrl: "https://example.com/cycle.jpg" } });
    expect(await status()).toMatchObject({ documentsOnFile: true });
    // Two bicycles are not "the same vehicle".
    await signUp("Bicycle");
    const list = await as(admin, "get", "/platform/drivers?limit=100&status=PENDING_VERIFICATION");
    expect(list.body.data.items.find((item: { id: string }) => item.id === id).warnings).toEqual([]);
  });
});

describe("what the admin sees", () => {
  it("warns about a suspended driver who signed up again, and about somebody too young", async () => {
    const licenseNumber = `GJ01${Date.now()}`;
    const other = await setupVerifiedDriver(admin, SPOT);
    await prisma.driver.update({ where: { id: other.driverId }, data: { licenseNumber, status: "SUSPENDED", fullName: "Old Account" } });
    await prisma.driver.update({ where: { id: driver.driverId }, data: { licenseNumber: `${licenseNumber.slice(0, 4)} ${licenseNumber.slice(4)}`, licenseDob: `${new Date().getFullYear() - 16}-06-01`, vehicleNumber: `W${Date.now()}` } });
    const list = await as(admin, "get", "/platform/drivers?limit=100&status=VERIFIED");
    const mine = list.body.data.items.find((item: { id: string }) => item.id === driver.driverId);
    expect(mine.warnings).toEqual(["Same licence number as Old Account, who is suspended", "Under 18, by the licence"]);
  });
});
