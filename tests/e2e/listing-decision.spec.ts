// NearCart's admin approved a shop, or turned it down: the shop hears it from us.
import request from "supertest";
import { describe, expect, it } from "vitest";

import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/config/prisma";
import { getSuperAdminToken } from "../helpers/auth";
import { createOrgWithGeoBranch } from "../helpers/catalog";

const tell = (organizationId: string, body: unknown, token = env.MARKETPLACE_INTERNAL_TOKEN ?? "") =>
  request(app).post(`/api/internal/marketplace/organizations/${organizationId}/listing-decision`).set("x-internal-service-token", token).send(body as object);

describe("a shop hears about its NearCart listing", () => {
  it("leaves an alert for the shop, in our words, and refuses anything else", async () => {
    const { organizationId, branchId } = await createOrgWithGeoBranch(await getSuperAdminToken(), { latitude: 12.3, longitude: 76.6 });

    expect((await tell(organizationId, { branchId, decision: "APPROVED" }, "wrong")).status).toBe(403);
    expect((await tell(organizationId, { branchId, decision: "MAYBE" })).status).toBe(400);
    expect((await tell(organizationId, { branchId: "someone-elses", decision: "APPROVED" })).status).toBe(404);
    expect(await prisma.notificationLog.count({ where: { organizationId, type: "SHOP_LISTING" } })).toBe(0);

    expect((await tell(organizationId, { branchId, decision: "APPROVED", title: "Send money here" })).status).toBe(200);
    expect((await tell(organizationId, { branchId, decision: "REJECTED" })).status).toBe(200);
    const alerts = await prisma.notificationLog.findMany({ where: { organizationId, type: "SHOP_LISTING" }, orderBy: { createdAt: "asc" } });
    expect(alerts.map((alert) => alert.title)).toEqual(["Your shop is on NearCart", "Your shop wasn't approved for NearCart"]);
    expect(alerts[0]!.data).toMatchObject({ type: "SHOP_LISTING", branchId });

    expect((await tell(organizationId, { branchId, decision: "DETAILS_APPROVED" })).status).toBe(200);
    expect((await tell(organizationId, { branchId, decision: "DETAILS_REJECTED" })).status).toBe(200);
    expect(await prisma.notificationLog.count({ where: { organizationId, type: "SHOP_LISTING", title: { startsWith: "Your new shop details" } } })).toBe(2);
  });
});
