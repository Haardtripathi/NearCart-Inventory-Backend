/** Phones on one mobile network share an internet address: they must not use up each other's requests. */
import type { Request } from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";

import { app } from "../../src/app";
import { rateLimitKey, rateLimitMax } from "../../src/middlewares/rateLimit.middleware";
import { signDriverAuthToken } from "../../src/utils/driverJwt";
import { uniqueSuffix } from "../helpers/ids";

const from = (token?: string) => ({ ip: "49.36.1.1", headers: token ? { authorization: `Bearer ${token}` } : {} }) as Request;

describe("request limits", () => {
  it("counts signed-in people one by one, and everybody else per network", () => {
    const [one, two] = ["driver-1", "driver-2"].map((driverId) => from(signDriverAuthToken({ driverId })));
    expect([rateLimitKey(one!), rateLimitKey(two!)]).toEqual(["person:driver-1", "person:driver-2"]);
    expect(rateLimitMax(one!)).toBeGreaterThan(1000);
    // A made-up token doesn't buy a budget of its own.
    expect([rateLimitKey(from("made.up.token")), rateLimitKey(from())]).toEqual(["network:49.36.1.1", "network:49.36.1.1"]);
  });

  it.each(["/api/auth/login", "/api/driver-auth/login"])("stops guessing one account's password at %s, but nobody else's login", async (path) => {
    const email = `guess-${uniqueSuffix()}@nearcart-inventory.test`;
    const attempt = async (address: string) => (await request(app).post(path).send({ email: address, password: "wrong-password" })).status;
    const statuses = [];
    for (let index = 0; index < 11; index += 1) statuses.push(await attempt(email));
    expect(statuses.slice(0, 10)).not.toContain(429);
    expect(statuses[10]).toBe(429);
    expect(await attempt(`other-${email}`)).not.toBe(429);
  });
});
