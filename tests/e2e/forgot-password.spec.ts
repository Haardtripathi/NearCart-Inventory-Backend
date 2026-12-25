// "Forgot password?" for shop staff and drivers: an emailed code sets a new password.
import bcrypt from "bcrypt";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { app } from "../../src/app";
import { prisma } from "../../src/config/prisma";
import * as redis from "../../src/config/redis";
import * as mailer from "../../src/utils/mailer";
import { fakeRedis } from "../helpers/redis";

const post = (path: string, body: object) => request(app).post(`/api${path}`).send(body);
const unique = () => `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

describe("forgot password", () => {
  let mails: { to: string; code: string }[];
  let store: ReturnType<typeof fakeRedis>;

  beforeEach(() => {
    mails = [];
    store = fakeRedis();
    vi.spyOn(redis, "getRedisClient").mockReturnValue(store.client);
    vi.spyOn(mailer, "sendMail").mockImplementation(async (mail) => {
      mails.push({ to: mail.to, code: mail.text!.match(/\d{6}/)![0] });
      return { delivered: true };
    });
  });
  afterEach(() => vi.restoreAllMocks());

  const nextMinute = () => [...store.rows.keys()].filter((key) => key.includes("cooldown")).forEach((key) => store.rows.delete(key));

  it("lets a shop owner back in with a new password, and ends the old login", async () => {
    const email = `forgot-${unique()}@example.test`;
    // Signed up, never confirmed the email, forgot the password.
    const user = await prisma.user.create({
      data: { fullName: "Forgetful Owner", email, passwordHash: await bcrypt.hash("OldPassword1", 4), emailVerified: false },
    });

    expect((await post("/auth/forgot-password", { email: email.toUpperCase() })).status).toBe(200);
    expect(mails).toHaveLength(1);
    // Tapping twice: same answer, no second email, and the first code still works.
    expect((await post("/auth/forgot-password", { email })).body.data).toEqual({ sent: true });
    expect(mails).toHaveLength(1);

    const wrong = mails[0]!.code === "000000" ? "111111" : "000000";
    expect((await post("/auth/reset-password-code", { email, code: wrong, password: "NewPassword1" })).status).toBe(400);
    expect((await post("/auth/reset-password-code", { email, code: mails[0]!.code, password: "short" })).status).toBe(400);
    expect((await post("/auth/reset-password-code", { email, code: mails[0]!.code, password: "NewPassword1" })).status).toBe(200);
    // A code works once.
    expect((await post("/auth/reset-password-code", { email, code: mails[0]!.code, password: "Another1234" })).status).toBe(400);

    expect((await post("/auth/login", { email, password: "OldPassword1" })).status).toBe(401);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).emailVerified).toBe(true);
  });

  it("answers a stranger's address the same way and sends nothing", async () => {
    const answer = await post("/auth/forgot-password", { email: `nobody-${unique()}@example.test` });
    expect(answer.status).toBe(200);
    expect(answer.body.data).toEqual({ sent: true });
    expect(mails).toHaveLength(0);
  });

  it("can be asked again at once when the email could not be sent, and only so often in a day", async () => {
    const email = `limit-${unique()}@example.test`;
    await prisma.user.create({ data: { fullName: "Busy", email, passwordHash: "x", emailVerified: true } });

    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.mocked(mailer.sendMail).mockRejectedValueOnce(new Error("mail is down"));
    expect((await post("/auth/forgot-password", { email })).status).toBeGreaterThanOrEqual(500);
    for (let index = 0; index < 10; index += 1) {
      expect((await post("/auth/forgot-password", { email })).status).toBe(200);
      nextMinute();
    }
    expect(mails).toHaveLength(10);
    expect((await post("/auth/forgot-password", { email })).status).toBe(429);
    expect(mails).toHaveLength(10);
  });

  it("works for a driver too, and signs them out elsewhere", async () => {
    const id = unique();
    const email = `driver-${id}@example.test`;
    const driver = await prisma.driver.create({
      data: {
        fullName: "Forgetful Driver",
        phone: `9${Math.floor(Math.random() * 1e9).toString().padStart(9, "0")}`,
        email,
        passwordHash: await bcrypt.hash("OldPassword1", 4),
        vehicleType: "BIKE",
        vehicleNumber: "GJ01AB1234",
        status: "VERIFIED",
        emailVerified: true,
      },
    });
    expect((await post("/driver-auth/login", { email, password: "OldPassword1" })).status).toBe(200);
    expect(await prisma.driverRefreshToken.count({ where: { driverId: driver.id } })).toBe(1);

    await post("/driver-auth/forgot-password", { email });
    // A driver's code is no use for a shop account with the same address.
    await prisma.user.create({ data: { fullName: "Same address", email, passwordHash: "x", emailVerified: true } });
    expect((await post("/auth/reset-password-code", { email, code: mails[0]!.code, password: "NewPassword1" })).status).toBe(400);

    expect((await post("/driver-auth/reset-password-code", { email, code: mails[0]!.code, password: "NewPassword1" })).status).toBe(200);
    expect(await prisma.driverRefreshToken.count({ where: { driverId: driver.id } })).toBe(0);
    expect((await post("/driver-auth/login", { email, password: "OldPassword1" })).status).toBe(401);
    expect((await post("/driver-auth/login", { email, password: "NewPassword1" })).status).toBe(200);
  });
});
