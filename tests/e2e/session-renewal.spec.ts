import jwt from "jsonwebtoken";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/config/prisma";
import { getSuperAdminToken } from "../helpers/auth";
import { uniqueSuffix } from "../helpers/ids";

const DAY = 24 * 60 * 60;
const HEADER = "x-renewed-token";
const me = (token: string) => request(app).get("/api/auth/me").set("Authorization", `Bearer ${token}`);

/** The same login as it would look `daysAgo` days after signing in. */
async function agedToken(daysAgo: number) {
  const { userId, activeOrganizationId, role } = jwt.decode(await getSuperAdminToken()) as jwt.JwtPayload;
  const iat = Math.floor(Date.now() / 1000) - daysAgo * DAY;
  return {
    userId: userId as string,
    token: jwt.sign({ userId, activeOrganizationId, role, jti: uniqueSuffix(), iat }, env.JWT_SECRET, { expiresIn: "7d" }),
  };
}

describe("staying signed in", () => {
  // The shared admin's password is set when the test database is created, i.e. after these aged logins.
  const clearPasswordChange = async () => {
    const { userId } = await agedToken(0);
    await prisma.user.update({ where: { id: userId }, data: { passwordChangedAt: null } });
  };
  beforeAll(clearPasswordChange);
  afterAll(clearPasswordChange);

  it("gives a working new login during normal use, readable by the website", async () => {
    expect((await me((await agedToken(0)).token)).headers[HEADER]).toBeFalsy();

    const response = await me((await agedToken(6)).token);
    expect(response.status).toBe(200);
    expect(response.headers["access-control-expose-headers"]).toContain(HEADER);

    const renewed = response.headers[HEADER] as string;
    expect((jwt.decode(renewed) as jwt.JwtPayload).exp! - Date.now() / 1000).toBeGreaterThan(6.9 * DAY);
    const again = await me(renewed);
    expect(again.status).toBe(200);
    expect(again.headers[HEADER]).toBeFalsy();
  });

  it("gives nothing for an expired login or a sign-out", async () => {
    const expired = await me((await agedToken(8)).token);
    expect(expired.status).toBe(401);
    expect(expired.headers[HEADER]).toBeFalsy();

    const { token } = await agedToken(3);
    const signOut = await request(app).post("/api/auth/logout").set("Authorization", `Bearer ${token}`);
    expect(signOut.status).toBe(204);
    expect(signOut.headers[HEADER]).toBeFalsy();
  });

  // Phones and browsers keep a cached answer's old headers when the server says "304 not modified".
  // A renewed login cached by one account was then handed to the next account on the same phone.
  it("never leaves a renewed login in the device's cache for the next account", async () => {
    const first = await me((await agedToken(6)).token);
    expect(first.headers[HEADER]).toBeTruthy();
    expect(first.headers["cache-control"]).toBe("no-store");

    // The next account's unchanged answer names the header, so it replaces a cached one.
    const next = await me((await agedToken(0)).token).set("If-None-Match", first.headers.etag!);
    expect(next.status).toBe(304);
    expect(next.headers[HEADER]).toBe("");
  });

  it("stops renewing logins from before a password change", async () => {
    const { token, userId } = await agedToken(3);
    await prisma.user.update({ where: { id: userId }, data: { passwordChangedAt: new Date() } });
    const response = await me(token);
    expect(response.status).toBe(200);
    expect(response.headers[HEADER]).toBeFalsy();
  });
});
