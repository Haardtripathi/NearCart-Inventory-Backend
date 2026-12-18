import { describe, expect, it } from "vitest";

import { shouldRenewAuthToken } from "../../src/utils/jwt";

const DAY = 24 * 60 * 60;
const now = Date.parse("2026-12-19T06:00:00Z");
const issued = (daysAgo: number) => ({ jti: "t", iat: now / 1000 - daysAgo * DAY });

describe("login renewal", () => {
  it("leaves a fresh login alone and renews one older than a day", () => {
    expect(shouldRenewAuthToken(issued(0.5), null, now)).toBe(false);
    expect(shouldRenewAuthToken(issued(2), null, now)).toBe(true);
  });

  it("never renews a login from before the last password change", () => {
    expect(shouldRenewAuthToken(issued(3), new Date(now - 2 * DAY * 1000), now)).toBe(false);
    expect(shouldRenewAuthToken(issued(2), new Date(now - 3 * DAY * 1000), now)).toBe(true);
  });

  it("does not renew a token that cannot be revoked", () => {
    expect(shouldRenewAuthToken({ jti: "", iat: now / 1000 - 2 * DAY }, null, now)).toBe(false);
  });
});
