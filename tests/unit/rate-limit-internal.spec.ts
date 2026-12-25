/**
 * The global per-IP limiter must not count NearCart's authenticated bridge calls — found by the
 * cross-app E2E run 2026-12-10: every marketplace call (catalog, availability, checkout, status
 * lookups, cancels) comes from NearCart's one server IP, so outside development the 300-per-15-min
 * budget capped the whole marketplace at ~20 bridge calls a minute.
 */
import express from "express";
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";

import { env } from "../../src/config/env";
import { apiRateLimiter, PER_NETWORK } from "../../src/middlewares/rateLimit.middleware";

const TOKEN = "rate-limit-spec-internal-token";

function buildApp() {
  const app = express();
  app.use(apiRateLimiter);
  app.get("/ping", (_req, res) => {
    res.json({ ok: true });
  });
  return app;
}

beforeAll(() => {
  (env as { MARKETPLACE_INTERNAL_TOKEN?: string }).MARKETPLACE_INTERNAL_TOKEN = TOKEN;
});

describe("apiRateLimiter", () => {
  it("is a real limiter outside development", () => {
    expect(env.NODE_ENV).not.toBe("development");
  });

  it("lets marketplace bridge calls (valid internal token) past the per-IP budget", async () => {
    const app = buildApp();
    const statuses: number[] = [];
    for (let index = 0; index < PER_NETWORK + 10; index += 1) {
      statuses.push((await request(app).get("/ping").set("x-internal-service-token", TOKEN)).status);
    }
    expect(statuses).not.toContain(429);
  });

  it("still limits callers without the token, or with a wrong one", async () => {
    const app = buildApp();
    let firstThrottled = -1;
    for (let index = 0; index < PER_NETWORK + 10 && firstThrottled < 0; index += 1) {
      const response = await request(app).get("/ping").set("x-internal-service-token", "wrong-token");
      if (response.status === 429) firstThrottled = index;
    }
    expect(firstThrottled).toBe(PER_NETWORK);
  });
});
