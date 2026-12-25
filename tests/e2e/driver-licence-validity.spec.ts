/** A driving licence ends: reminders before, no orders after, and a way back. */
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const outside = vi.hoisted(() => ({ read: { name: "", licenseNumber: "GJ0120200012345", dob: "1995-01-01", expiry: "" as string | null }, push: vi.fn(async (..._args: unknown[]) => undefined) }));
vi.mock("../../src/services/replicate.service", async (original) => ({
  ...(await original<object>()),
  isReplicateConfigured: () => true,
  extractLicenseFields: async () => ({ clarityOk: true, extracted: { ...outside.read }, reasons: [] }),
}));
vi.mock("../../src/services/push-notification.service", async (original) => ({ ...(await original<object>()), sendPushToDriver: outside.push }));

import { app } from "../../src/app";
import { prisma } from "../../src/config/prisma";
import { isoDate, licenceState } from "../../src/modules/driver-verification/licence-validity";
import { sweepLicences } from "../../src/modules/driver-verification/licence-validity.service";
import { getSuperAdminToken } from "../helpers/auth";
import { setupVerifiedDriver, type TestDriver } from "../helpers/driver";

const DAY = 86_400_000;
const day = (offset: number) => new Date(Date.now() + offset * DAY).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
const as = (token: string, method: "get" | "patch" | "post", path: string, body?: object) => request(app)[method](`/api${path}`).set("Authorization", `Bearer ${token}`).send(body);
const online = (driver: TestDriver, value = true) => as(driver.token, "patch", "/driver/availability", { isAvailableForAssignment: value });
const ends = (driver: TestDriver, licenseExpiry: string | null) => prisma.driver.update({ where: { id: driver.driverId }, data: { licenseExpiry } });
/** Today at this hour in India. */
const at = (hour: number) => new Date(`${day(0)}T${String(hour).padStart(2, "0")}:07:00+05:30`);
const pushesTo = (driver: TestDriver) => outside.push.mock.calls.filter(([id]) => id === driver.driverId).map(([, push]) => (push as { title: string }).title);

// Tuticorin: far from the drivers of every other file.
const SPOT = { latitude: 8.7642, longitude: 78.1348 };
let driver: TestDriver;
beforeEach(async () => {
  driver = await setupVerifiedDriver(await getSuperAdminToken(), SPOT);
  outside.push.mockClear();
});

describe("the end of a driving licence", () => {
  it("reads the ways a day is written, and stops nobody over a text it can't read", () => {
    for (const text of ["2031-05-20", "20/05/2031", "20-5-2031", "20.05.2031", "20 May 2031", " 20 MAY, 2031 "]) expect(isoDate(text)).toBe("2031-05-20");
    for (const text of ["", null, "soon", "31/02/2031", "2031-13-01", "20/05/31"]) expect(isoDate(text)).toBeNull();
    expect(licenceState({ vehicleType: "Bike", licenseExpiry: "unreadable" })).toBeNull();
    expect(licenceState({ vehicleType: "Bicycle", licenseExpiry: "2001-01-01" })).toBeNull();
    expect(licenceState({ vehicleType: "Motorcycle", licenseExpiry: "2001-01-01" })?.ended).toBe(true);
    expect(licenceState({ vehicleType: "Bike", licenseExpiry: day(0) })).toMatchObject({ daysLeft: 0, ended: false });
  });

  it("asks for the new one a month before, and stops the driver only after the last day", async () => {
    const seen = async () => (await as(driver.token, "get", "/driver/verification/status")).body.data.licence;
    expect(await seen()).toBeNull();
    await ends(driver, day(0));
    expect((await online(driver)).status).toBe(200);
    expect(await seen()).toEqual({ endsOn: day(0), daysLeft: 0, ended: false });
    await online(driver, false);

    await ends(driver, day(-1));
    const refused = await online(driver);
    expect([refused.status, refused.body.errors?.code]).toEqual([409, "LICENCE_ENDED"]);
    expect(refused.body.message).toContain("Your driving licence ended on");
    // Going offline always works.
    expect((await online(driver, false)).status).toBe(200);
  });

  it("reminds at 10 in the morning, and takes an online driver off the road", async () => {
    await ends(driver, day(7));
    await sweepLicences(at(9));
    expect(pushesTo(driver)).toEqual([]);
    await sweepLicences(at(10));
    expect(pushesTo(driver)).toEqual([expect.stringMatching(/^Your driving licence ends on /)]);

    outside.push.mockClear();
    await online(driver);
    await ends(driver, day(-1));
    await sweepLicences(at(3));
    expect((await as(driver.token, "get", "/driver/availability")).body.data.isAvailableForAssignment).toBe(false);
  });

  it("a new licence opens the way again; the old photo with another day typed in doesn't", async () => {
    const { fullName } = await prisma.driver.findUniqueOrThrow({ where: { id: driver.driverId } });
    await ends(driver, day(-10));
    const confirm = (expiry: string) =>
      as(driver.token, "post", "/driver/verification/license/confirm", { name: fullName, licenseNumber: "GJ0120200012345", dob: "01/01/1995", expiry, photoUrl: "https://res.cloudinary.com/demo/image/upload/v1/licence.jpg" });

    outside.read = { ...outside.read, name: fullName, expiry: day(-10) };
    expect((await confirm(day(-10))).body.data).toMatchObject({ verified: false, mismatches: [], endedOn: day(-10) });
    expect((await confirm(day(900))).body.data).toMatchObject({ verified: false, mismatches: ["expiry"], endedOn: day(-10) });
    expect((await online(driver)).status).toBe(409);

    outside.read.expiry = day(900);
    const [year, month, date] = day(900).split("-");
    expect((await confirm(`${date}/${month}/${year}`)).body.data).toMatchObject({ verified: true, matchScore: 1, endedOn: null });
    expect((await prisma.driver.findUniqueOrThrow({ where: { id: driver.driverId } })).licenseExpiry).toBe(day(900));
    expect((await online(driver)).status).toBe(200);
  });

  it("an admin finds these drivers and can put a misread day right", async () => {
    const admin = await getSuperAdminToken();
    const listed = async () => ((await as(admin, "get", "/platform/drivers?licence=ENDED&limit=100")).body.data.items as Array<{ id: string }>).map((item) => item.id);
    expect(await listed()).not.toContain(driver.driverId);
    await ends(driver, "05/01/2021");
    expect(await listed()).toContain(driver.driverId);

    const save = (validUntil: string, token = admin) => as(token, "patch", `/platform/drivers/${driver.driverId}/licence`, { validUntil });
    expect((await save("next year")).status).toBe(400);
    expect((await save("05/01/2041", driver.token)).status).toBe(401);
    expect((await save("05/01/2041")).body.data).toMatchObject({ licenseExpiry: "2041-01-05", licenseVerified: true, licence: { ended: false } });
    expect(pushesTo(driver)).toEqual(["Your driving licence is fine"]);
    expect(await listed()).not.toContain(driver.driverId);
    expect((await online(driver)).status).toBe(200);
  });
});
