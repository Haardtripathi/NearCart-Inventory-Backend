/** A driver signs up, the admins hear about it, and the driver hears what they decided. */
import request from "supertest";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const mail = vi.hoisted(() => ({ send: vi.fn(async (_mail: { to: string; subject: string; text: string }) => undefined) }));
vi.mock("../../src/utils/mailer", async (original) => ({
  ...(await original<typeof import("../../src/utils/mailer")>()),
  sendMail: mail.send,
}));

import { app } from "../../src/app";
import { prisma } from "../../src/config/prisma";
import { getSuperAdminToken } from "../helpers/auth";
import { uniqueSuffix } from "../helpers/ids";

const pushes: Array<{ to: string; title: string }> = [];
const realFetch = globalThis.fetch;
vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
  if (!String(input).startsWith("https://exp.host/")) return realFetch(input, init);
  const sent = JSON.parse(String(init?.body)) as Array<{ to: string; title: string }>;
  pushes.push(...sent);
  return new Response(JSON.stringify({ data: sent.map(() => ({ status: "ok" })) }), { status: 200 });
});
afterAll(() => { vi.unstubAllGlobals(); });
beforeEach(() => { mail.send.mockClear(); pushes.length = 0; });

const settled = () => new Promise((resolve) => setTimeout(resolve, 150));
const subjectsTo = (email: string) => mail.send.mock.calls.map(([sent]) => sent).filter((sent) => sent.to === email).map((sent) => sent.subject);

async function signUp() {
  const suffix = uniqueSuffix();
  const email = `waiting-${suffix}@nearcart-inventory.test`;
  const phone = `9${String(Date.now()).slice(-6)}${String(Math.floor(Math.random() * 1000)).padStart(3, "0")}`;
  const response = await request(app).post("/api/driver-auth/register").send({
    fullName: "Ravi Waiting", phone, email, password: "DriverPass123!", vehicleType: "Bike", vehicleNumber: "GJ01AB1234",
  });
  expect(response.status).toBe(201);
  return { id: response.body.driver.id as string, email, waitingToken: response.body.verificationToken as string };
}

const decide = async (id: string, what: "verify" | "suspend") =>
  expect((await request(app).patch(`/api/platform/drivers/${id}/${what}`).set("Authorization", `Bearer ${await getSuperAdminToken()}`)).status).toBe(200);

describe("a new driver and the admin's decision", () => {
  it("emails the admins, then tells the driver each decision once", async () => {
    await getSuperAdminToken(); // there is an admin to tell
    const driver = await signUp();
    await settled();
    const admin = await prisma.user.findFirstOrThrow({ where: { platformRole: "SUPER_ADMIN", isActive: true } });
    expect(subjectsTo(admin.email)).toEqual(["New driver waiting: Ravi Waiting"]);

    // The phone that signed up can be told, though the driver can't log in yet.
    const token = `ExponentPushToken[${driver.id}]`;
    const register = (bearer?: string) => {
      const call = request(app).post("/api/driver-auth/device-token").send({ expoPushToken: token, platform: "android" });
      return bearer ? call.set("Authorization", `Bearer ${bearer}`) : call;
    };
    expect((await register()).status).toBe(401);
    expect((await register(driver.waitingToken)).status).toBeLessThan(300);

    await decide(driver.id, "verify");
    await decide(driver.id, "verify");
    await decide(driver.id, "suspend");
    await decide(driver.id, "verify");
    await settled();
    const expected = ["You're approved", "Your driver account is suspended", "Your driver account works again"];
    expect(subjectsTo(driver.email)).toEqual(expected);
    expect(pushes.filter((push) => push.to === token).map((push) => push.title)).toEqual(expected);
  });

  it("shows the admin waiting drivers first", async () => {
    const approved = await signUp();
    const waiting = await signUp();
    await decide(approved.id, "verify");
    const list = await request(app).get("/api/platform/drivers?page=1&limit=100").set("Authorization", `Bearer ${await getSuperAdminToken()}`);
    const statuses = list.body.data.items.map((item: { status: string }) => item.status);
    expect(statuses[0]).toBe("PENDING_VERIFICATION");
    expect(statuses.indexOf("VERIFIED")).toBeGreaterThan(statuses.lastIndexOf("PENDING_VERIFICATION"));
    expect(list.body.data.items.map((item: { id: string }) => item.id)).toContain(waiting.id);
  });
});
