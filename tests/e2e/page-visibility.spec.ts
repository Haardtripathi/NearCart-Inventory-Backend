// Sidebar page visibility: an owner hides a page for the organization, so managers and staff
// must be able to READ the setting (their sidebar applies it) — but only admins may change it.
import bcrypt from "bcrypt";
import request from "supertest";
import { describe, expect, it } from "vitest";

import { app } from "../../src/app";
import { prisma } from "../../src/config/prisma";
import { getSuperAdminToken } from "../helpers/auth";
import { createOrgWithGeoBranch } from "../helpers/catalog";
import { uniqueSuffix } from "../helpers/ids";

// Dedicated to this file. Aizawl.
const ORIGIN = { latitude: 23.7271, longitude: 92.7176 };

async function memberToken(organizationId: string, role: "ORG_ADMIN" | "MANAGER" | "STAFF") {
  const suffix = uniqueSuffix();
  const password = "MemberPass123!";
  const user = await prisma.user.create({
    data: {
      fullName: `Member ${suffix}`,
      email: `pages-${suffix}@nearcart-inventory.test`,
      passwordHash: await bcrypt.hash(password, 4),
      emailVerified: true,
      isActive: true,
    },
  });
  await prisma.organizationMembership.create({
    data: { userId: user.id, organizationId, role, status: "ACTIVE", isDefault: true, acceptedAt: new Date() },
  });
  const response = await request(app).post("/api/auth/login").send({ email: user.email, password });
  expect(response.status).toBe(200);
  return response.body.data.token as string;
}

describe("organization page visibility", () => {
  it("lets managers and staff read what the owner hid, and keeps changing it admin-only", async () => {
    const superAdmin = await getSuperAdminToken();
    const { organizationId } = await createOrgWithGeoBranch(superAdmin, ORIGIN);
    const owner = await memberToken(organizationId, "ORG_ADMIN");
    const manager = await memberToken(organizationId, "MANAGER");
    const staff = await memberToken(organizationId, "STAFF");

    const hide = await request(app)
      .patch("/api/organizations/page-visibility")
      .set("Authorization", `Bearer ${owner}`)
      .set("x-organization-id", organizationId)
      .send({ enabledPages: { suppliers: false } });
    expect(hide.status).toBe(200);

    for (const token of [manager, staff]) {
      const read = await request(app)
        .get("/api/organizations/page-visibility")
        .set("Authorization", `Bearer ${token}`)
        .set("x-organization-id", organizationId);
      expect(read.status).toBe(200);
      expect(read.body.data.enabledPages.suppliers).toBe(false);
    }

    const managerChange = await request(app)
      .patch("/api/organizations/page-visibility")
      .set("Authorization", `Bearer ${manager}`)
      .set("x-organization-id", organizationId)
      .send({ enabledPages: { suppliers: true } });
    expect(managerChange.status).toBe(403);
  });
});
