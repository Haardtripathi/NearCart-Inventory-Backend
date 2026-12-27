/** "App problem or idea": who may send and read what, that nothing is doubled, and that photos go when they should. */
import request from "supertest";
import sharp from "sharp";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const push = vi.hoisted(() => ({ fcm: vi.fn(async (_sent: { tokens: string[]; title: string; body: string; data?: Record<string, string>; channelId?: string }) => undefined) }));
vi.mock("../../src/services/fcm-push.service", () => ({ sendFcmPush: push.fcm }));
const cloud = vi.hoisted(() => ({ upload: vi.fn(), remove: vi.fn() }));
vi.mock("../../src/modules/uploads/uploads.service", async (original) => ({
  ...(await original<object>()),
  uploadImageToCloudinary: cloud.upload,
  deleteCloudinaryImage: cloud.remove,
}));

import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/config/prisma";
import { deleteOldFeedbackPhotos } from "../../src/modules/app-feedback/app-feedback.service";
import { feedbackPhotoViewUrl } from "../../src/modules/uploads/uploads.service";
import { getSuperAdminToken } from "../helpers/auth";
import { addMember, areaMaker, createShop, INTERNAL_TOKEN, newDriver, phone, type Shop } from "../helpers/goods-payment";
import { uniqueSuffix } from "../helpers/ids";

const nextArea = areaMaker({ lat: 1.5, lng: 60.5 });
const DAY = 24 * 60 * 60_000;
const later = (days: number) => new Date(Date.now() + days * DAY);
const realUrl = env.NEARCART_SERVICE_URL;
const realFetch = globalThis.fetch;
const nearcart = { calls: [] as Array<{ path: string; body: unknown }>, down: false };

let jpeg: Buffer;
let admin: string;
let shop: Shop;
beforeAll(async () => {
  jpeg = await sharp({ create: { width: 8, height: 8, channels: 3, background: "red" } }).jpeg().toBuffer();
  admin = await getSuperAdminToken();
  shop = await createShop(nextArea());
  env.NEARCART_SERVICE_URL = "http://nearcart.test";
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.host !== "nearcart.test") return realFetch(input, init);
    if (nearcart.down) throw new TypeError("fetch failed");
    nearcart.calls.push({ path: url.pathname, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return new Response("{}", { status: 200 });
  });
});
afterAll(() => {
  env.NEARCART_SERVICE_URL = realUrl;
  vi.unstubAllGlobals();
});
beforeEach(async () => {
  Object.assign(nearcart, { calls: [], down: false });
  await prisma.adminAlert.updateMany({ where: { readAt: null }, data: { readAt: new Date() } });
  push.fcm.mockClear();
  cloud.upload.mockReset().mockImplementation(async () => ({ url: `https://photos.test/${uniqueSuffix()}.jpg` }));
  cloud.remove.mockReset().mockResolvedValue(true);
});
// The admin is shared with the other files, which count the phones an alert reaches.
const tokens: string[] = [];
afterEach(async () => {
  await prisma.deviceToken.deleteMany({ where: { expoPushToken: { in: tokens.splice(0) } } });
});

const report = (extra: object = {}) => ({ clientRequestId: `req-${uniqueSuffix()}`, kind: "BUG", text: "The button does nothing at all", ...extra });

/** One sender, whichever door they come in through. */
function as(prefix: string, headers: Record<string, string>, extra: Record<string, string> = {}) {
  const at = `/api${prefix}`;
  return {
    photo: () =>
      extra.reporterId
        ? request(app).post(`${at}/photos`).set(headers).send({ ...extra, photo: jpeg.toString("base64") })
        : request(app).post(`${at}/photos`).set(headers).attach("photo", jpeg, { filename: "p.jpg", contentType: "image/jpeg" }),
    send: (body: object) => request(app).post(at).set(headers).send({ ...extra, ...body }),
    mine: async () => (await request(app).get(`${at}/mine`).query(extra.reporterId ? { reporterId: extra.reporterId } : {}).set(headers)).body.data.items as Array<Record<string, any>>,
    seen: () => request(app).post(`${at}/mine/seen`).set(headers).send(extra),
  };
}
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const internal = { "x-internal-service-token": INTERNAL_TOKEN };
const asCustomer = (id = `cust-${uniqueSuffix()}`) => ({ id, ...as("/internal/marketplace/feedback", internal, { reporterId: id, reporterName: "Diya Patel", reporterPhone: "9812345678" }) });
async function asStaff(named = true) {
  const { token } = await addMember(shop, "STAFF");
  const { body } = await request(app).get("/api/auth/me").set(bearer(token));
  return { token, id: body.data.id as string, ...as("/feedback/shop", { ...bearer(token), ...(named ? { "x-organization-id": shop.organizationId } : {}) }) };
}
async function asWaitingDriver() {
  const number = phone();
  const registered = await request(app).post("/api/driver-auth/register").send({
    fullName: "Ravi Waits", phone: number, email: `waits-${uniqueSuffix()}@nearcart-inventory.test`, password: "DriverPass123!", vehicleType: "Bike", vehicleNumber: "GJ01AB1234",
  });
  const login = await request(app).post("/api/driver-auth/login").send({ phone: number, password: "DriverPass123!" });
  const pass = [registered.body, login.body, login.body.errors, login.body.details].map((body) => body?.verificationToken ?? body?.verificationPendingToken).find(Boolean) as string;
  expect(pass).toBeTruthy();
  return { id: registered.body.driver.id as string, pass, ...as("/feedback/driver", bearer(pass)) };
}
const byAdmin = (method: "get" | "patch" | "delete", path: string, body?: object) => request(app)[method](`/api/admin${path}`).set(bearer(admin)).send(body);
const addToken = async (ownerType: "USER" | "DRIVER", ownerId: string) => {
  const expoPushToken = `fcm:${uniqueSuffix()}`;
  tokens.push(expoPushToken);
  await prisma.deviceToken.create({ data: { ownerType, ownerId, expoPushToken } });
  return expoPushToken;
};
const alerts = () => prisma.adminAlert.findMany({ where: { type: "APP_FEEDBACK", readAt: null } });
const answers = () => push.fcm.mock.calls.map(([sent]) => sent).filter((sent) => sent.data?.type === "APP_FEEDBACK_ANSWER");
const photoRow = (id: string) => prisma.appFeedbackPhoto.findUnique({ where: { id } });

describe("sending", () => {
  it("shop staff send with a photo, and the admin sees who and which shop", async () => {
    const staff = await asStaff();
    const photo = await staff.photo();
    expect(photo.status).toBe(201);
    expect(Object.keys(photo.body.data)).toEqual(["id"]);
    const sent = await staff.send(report({ photoIds: [photo.body.data.id], appVersion: "1.0.0", device: "android 14", screen: "Catalog" }));
    expect(sent.status).toBe(201);
    expect(sent.body.data).toMatchObject({ kind: "BUG", status: "NEW", answer: null, answeredAt: null, answerSeen: false });
    expect(sent.body.data.photos).toHaveLength(1);
    expect(cloud.upload.mock.calls[0]![0]).toMatchObject({ feedbackPhoto: true });

    const { body } = await byAdmin("get", `/feedback/${sent.body.data.id}`);
    expect(body.data).toMatchObject({ source: "SHOP", reporterId: staff.id, organizationId: shop.organizationId, photoCount: 1, answered: false, device: "android 14", screen: "Catalog", appVersion: "1.0.0", privateNote: null });
    expect(body.data.organizationName).toBeTruthy();
  });

  it("works without a shop, but not with somebody else's shop", async () => {
    const alone = await asStaff(false);
    expect((await alone.send(report())).status).toBe(201);
    const other = await createShop(nextArea());
    const refused = await request(app).post("/api/feedback/shop").set({ ...bearer(alone.token), "x-organization-id": other.organizationId }).send(report());
    expect(refused.status).toBe(403);
  });

  it("a driver who still waits can send with a photo, and so can an approved one", async () => {
    const waiting = await asWaitingDriver();
    const photo = await waiting.photo();
    expect((await waiting.send(report({ kind: "IDEA", photoIds: [photo.body.data.id] }))).status).toBe(201);
    expect(await waiting.mine()).toHaveLength(1);
    expect((await request(app).get("/api/driver/orders").set(bearer(waiting.pass))).status).toBeGreaterThanOrEqual(401);
    const driver = await newDriver(shop);
    expect((await as("/feedback/driver", bearer(driver.token)).send(report())).status).toBe(201);
  });

  it("a customer comes in over the bridge", async () => {
    const customer = asCustomer();
    const photo = await customer.photo();
    expect(photo.status).toBe(201);
    const sent = await customer.send(report({ photoIds: [photo.body.data.id] }));
    expect(sent.status).toBe(201);
    expect((await byAdmin("get", `/feedback/${sent.body.data.id}`)).body.data).toMatchObject({ source: "CUSTOMER", reporterId: customer.id, reporterName: "Diya Patel", reporterPhone: "9812345678", organizationName: null });
    expect((await request(app).post("/api/internal/marketplace/feedback").set(internal).send(report())).status).toBe(400);
  });

  it("the same report again, or twice at once, is one report and one alert", async () => {
    const staff = await asStaff();
    const photo = (await staff.photo()).body.data.id;
    const body = report({ photoIds: [photo] });
    const both = await Promise.all([staff.send(body), staff.send(body)]);
    expect(both.map((answer) => answer.status)).toEqual([201, 201]);
    const again = await staff.send(body);
    expect(new Set([...both, again].map((answer) => answer.body.data.id)).size).toBe(1);
    expect(again.body.data.photos).toHaveLength(1);
    expect(await staff.mine()).toHaveLength(1);
    await vi.waitFor(async () => expect(await alerts()).toHaveLength(1));
  });

  it("refuses photos of others, used ones and unknown ones, and keeps no half report", async () => {
    const [one, two] = [await asStaff(), await asStaff()];
    const photo = (await one.photo()).body.data.id as string;
    // The same person id, but another app.
    for (const thief of [two, asCustomer(one.id)]) {
      const refused = await thief.send(report({ photoIds: [photo] }));
      expect([refused.status, refused.body.message]).toEqual([400, "Add the photo again"]);
    }
    expect(await two.mine()).toEqual([]);
    expect((await one.send(report({ photoIds: [photo] }))).status).toBe(201);
    expect((await one.send(report({ photoIds: [photo] }))).status).toBe(400);
    expect((await one.send(report({ photoIds: ["nope"] }))).status).toBe(400);

    // Two reports at once can't share one photo.
    const shared = (await two.photo()).body.data.id;
    const race = await Promise.all([two.send(report({ photoIds: [shared] })), two.send(report({ photoIds: [shared] }))]);
    expect(race.map((answer) => answer.status).sort()).toEqual([201, 400]);
  });

  it("checks the words, the number of photos, and that a photo is one", async () => {
    const staff = await asStaff();
    for (const wrong of [{ text: "  short   " }, { text: "x".repeat(1001) }, { kind: "OTHER" }, { clientRequestId: "short" }, { photoIds: ["1", "2", "3", "4", "5", "6"] }]) {
      expect((await staff.send(report(wrong))).status, JSON.stringify(wrong).slice(0, 40)).toBe(400);
    }
    const noPhoto = await request(app).post("/api/feedback/shop/photos").set(bearer(staff.token)).attach("photo", Buffer.from("words"), { filename: "p.jpg", contentType: "image/jpeg" });
    expect(noPhoto.status).toBe(400);
    expect((await request(app).post("/api/feedback/shop/photos").set(bearer(staff.token)).send({ photo: jpeg.toString("base64") })).status).toBe(400);
    expect(cloud.upload).not.toHaveBeenCalled();
  });

  it("stops at 10 reports and 40 photos a day, also when they come together", async () => {
    const customer = asCustomer();
    const mine = { source: "CUSTOMER" as const, reporterId: customer.id };
    await prisma.appFeedback.createMany({ data: Array.from({ length: 9 }, (_, n) => ({ ...mine, reporterName: "D", kind: "BUG" as const, text: "earlier today", clientRequestId: `earlier-${n}` })) });
    const last = await Promise.all([customer.send(report()), customer.send(report())]);
    expect(last.map((answer) => answer.status).sort()).toEqual([201, 429]);
    const full = await customer.send(report());
    expect([full.status, full.body.message, full.body.errors.code]).toEqual([429, "You can send 10 a day. Please try again tomorrow.", "TOO_MANY_REPORTS"]);
    // A retry of one that did arrive still gets its answer.
    expect((await customer.send(report({ clientRequestId: "earlier-1" }))).status).toBe(201);

    await prisma.appFeedbackPhoto.createMany({ data: Array.from({ length: 39 }, () => ({ ...mine, photoUrl: "https://photos.test/x.jpg" })) });
    const photos = await Promise.all([customer.photo(), customer.photo()]);
    expect(photos.map((answer) => answer.status).sort()).toEqual([201, 429]);
    expect((await customer.photo()).status).toBe(429);
    expect(await prisma.appFeedbackPhoto.count({ where: mine })).toBe(40);
    // A limit from yesterday is over.
    await prisma.appFeedback.updateMany({ where: mine, data: { createdAt: later(-2) } });
    expect((await customer.send(report())).status).toBe(201);
  });

  it("deletes the stored photo when it can't be saved", async () => {
    const staff = await asStaff();
    const failing = vi.spyOn(prisma, "$transaction").mockRejectedValueOnce(new Error("database away"));
    expect((await staff.photo()).status).toBe(500);
    failing.mockRestore();
    const { url } = await cloud.upload.mock.results[0]!.value;
    expect(cloud.remove).toHaveBeenCalledWith(url);
  });
});

describe("who may come in", () => {
  it("needs the right login for each door", async () => {
    const staff = await asStaff();
    const driver = await newDriver(shop);
    for (const [path, headers] of [
      ["/feedback/shop", {}], ["/feedback/shop", bearer(driver.token)], ["/feedback/shop", internal],
      ["/feedback/driver", {}], ["/feedback/driver", bearer(staff.token)], ["/feedback/driver", bearer("nonsense")],
    ] as Array<[string, Record<string, string>]>) {
      expect((await request(app).get(`/api${path}/mine`).set(headers)).status, path).toBe(401);
      expect((await request(app).post(`/api${path}`).set(headers).send(report())).status, path).toBe(401);
    }
    const bridge = "/api/internal/marketplace/feedback";
    for (const headers of [{}, { "x-internal-service-token": "wrong" }, bearer(admin)] as Array<Record<string, string>>) {
      expect([401, 403]).toContain((await request(app).get(`${bridge}/mine?reporterId=x`).set(headers)).status);
      expect([401, 403]).toContain((await request(app).delete(bridge).set(headers).send({ reporterId: "x" })).status);
    }
    for (const [method, path] of [["get", "/feedback"], ["get", "/feedback/x"], ["patch", "/feedback/x"], ["delete", "/feedback/x"]] as const) {
      expect((await request(app)[method](`/api/admin${path}`)).status).toBe(401);
      expect((await request(app)[method](`/api/admin${path}`).set(bearer(staff.token))).status).toBe(403);
      expect((await request(app)[method](`/api/admin${path}`).set(bearer(driver.token))).status).toBe(401);
    }
  });

  it("nobody sees or touches the reports of others, not even in the same shop", async () => {
    const [one, two] = [await asStaff(), await asStaff()];
    const { id } = (await one.send(report())).body.data;
    await byAdmin("patch", `/feedback/${id}`, { answer: "Thank you, fixed." });
    expect(await two.mine()).toEqual([]);
    expect(await asCustomer(one.id).mine()).toEqual([]);
    await two.seen();
    expect((await one.mine())[0]!.answerSeen).toBe(false);
  });
});

describe("the admin", () => {
  it("lists, filters, searches and pages", async () => {
    const word = `word${uniqueSuffix()}`;
    const [staff, customer] = [await asStaff(), asCustomer()];
    const first = (await staff.send(report({ text: `Scanner fails ${word}` }))).body.data.id;
    const second = (await customer.send(report({ kind: "IDEA", text: `Add dark mode ${word}` }))).body.data.id;
    const third = (await customer.send(report({ text: `Map is slow ${word}` }))).body.data.id;
    await byAdmin("patch", `/feedback/${third}`, { status: "PLANNED" });
    const ids = async (query: string) => (await byAdmin("get", `/feedback?search=${word}${query}`)).body.data.items.map((item: { id: string }) => item.id);
    expect(await ids("")).toEqual([third, second, first]);
    expect(await ids("&kind=IDEA")).toEqual([second]);
    expect(await ids("&source=SHOP")).toEqual([first]);
    expect(await ids("&status=PLANNED")).toEqual([third]);
    expect(await ids("&source=CUSTOMER&status=NEW")).toEqual([second]);
    const page = (await byAdmin("get", `/feedback?search=${word}&limit=2&page=2`)).body.data;
    expect(page.items.map((item: { id: string }) => item.id)).toEqual([first]);
    expect(page.pagination).toMatchObject({ page: 2, limit: 2, totalItems: 3, totalPages: 2 });
    expect((await byAdmin("get", "/feedback?search=9812345678&limit=100")).body.data.items.map((item: { id: string }) => item.id)).toContain(second);
    expect((await byAdmin("get", "/feedback?status=OPEN")).status).toBe(400);
    expect((await byAdmin("get", "/feedback/unknown")).status).toBe(404);
  });

  it("counts new reports on the overview", async () => {
    const count = async () => (await byAdmin("get", "/overview")).body.data.feedbackNew as number;
    const before = await count();
    const { id } = (await asCustomer().send(report())).body.data;
    expect(await count()).toBe(before + 1);
    await byAdmin("patch", `/feedback/${id}`, { status: "LOOKING" });
    expect(await count()).toBe(before);
  });

  it("answers shop staff: only that person's phone rings, quietly and without the text", async () => {
    const [staff, colleague] = [await asStaff(), await asStaff()];
    const own = await addToken("USER", staff.id);
    await addToken("USER", colleague.id);
    const { id } = (await staff.send(report())).body.data;
    const logs = await prisma.notificationLog.count();
    const note = "Call them back";

    const saved = await byAdmin("patch", `/feedback/${id}`, { status: "DONE", answer: "It works again now.", privateNote: note });
    expect(saved.body.data).toMatchObject({ status: "DONE", answer: "It works again now.", answered: true, answerSeen: false, privateNote: note });
    await vi.waitFor(() => expect(answers()).toHaveLength(1));
    expect(answers()[0]).toMatchObject({ tokens: [own], title: "NearCart answered you", body: "Open the app to read the answer.", data: { type: "APP_FEEDBACK_ANSWER", feedbackId: id, organizationId: shop.organizationId } });
    expect(answers()[0]!.channelId ?? "default").toBe("default");
    expect(await prisma.notificationLog.count()).toBe(logs);

    const [mine] = await staff.mine();
    expect(mine).toMatchObject({ status: "DONE", answer: "It works again now.", answerSeen: false });
    expect(JSON.stringify(mine)).not.toContain(note);
    expect((await staff.seen()).body.data).toEqual({ ok: true });
    expect((await staff.mine())[0]!.answerSeen).toBe(true);

    // The same answer, a note or a status tells nobody; a changed answer does, and is unseen again.
    await byAdmin("patch", `/feedback/${id}`, { answer: "It works again now.", status: "PLANNED", privateNote: "" });
    expect((await staff.mine())[0]!.answerSeen).toBe(true);
    const changed = await byAdmin("patch", `/feedback/${id}`, { answer: "Please update the app." });
    expect(changed.body.data).toMatchObject({ answerSeen: false, privateNote: null });
    await vi.waitFor(() => expect(answers()).toHaveLength(2));
    for (const wrong of [{ answer: " " }, { answer: "x".repeat(1001) }, { status: "OPEN" }, { text: "other words" }]) {
      expect((await byAdmin("patch", `/feedback/${id}`, wrong)).status).toBe(400);
    }

    const activity = (await byAdmin("get", "/activity?limit=100")).body.data.items.filter((item: { entityId: string }) => item.entityId === id);
    expect(activity).toHaveLength(3);
    expect(activity[2].meta.summary).toBe(`Set to "Done", Answered, Changed the private note: a shop's app problem`);
    expect(JSON.stringify(activity)).not.toMatch(/works again|Call them|Member /);
  });

  it("answers a driver and a customer, also while NearCart is away", async () => {
    const driver = await asWaitingDriver();
    const token = await addToken("DRIVER", driver.id);
    const fromDriver = (await driver.send(report())).body.data.id;
    // Save pressed twice.
    await Promise.all([1, 2].map(() => byAdmin("patch", `/feedback/${fromDriver}`, { answer: "Thank you!" })));
    await vi.waitFor(() => expect(answers()).toHaveLength(1));
    expect(answers()[0]).toMatchObject({ tokens: [token], data: { type: "APP_FEEDBACK_ANSWER", feedbackId: fromDriver } });

    const customer = asCustomer();
    const { id } = (await customer.send(report())).body.data;
    expect((await byAdmin("patch", `/feedback/${id}`, { status: "LOOKING" })).body.data.senderTold).toBeNull();
    expect((await byAdmin("patch", `/feedback/${id}`, { answer: "Thank you!" })).body.data.senderTold).toBe(true);
    await vi.waitFor(() => expect(nearcart.calls).toEqual([{ path: "/api/internal/admin/feedback-answered", body: { customerId: customer.id, feedbackId: id } }]));
    nearcart.down = true;
    // The admin is told that the phone did not ring.
    expect(await byAdmin("patch", `/feedback/${id}`, { answer: "Fixed today." })).toMatchObject({ status: 200, body: { data: { senderTold: false } } });
    expect((await customer.mine())[0]!.answer).toBe("Fixed today.");
    expect(answers()).toHaveLength(1);
  });

  it("gets one quiet alert until it is read, and reading the reports reads it", async () => {
    const { id: userId } = (await request(app).get("/api/auth/me").set(bearer(admin))).body.data;
    const phoneToken = await addToken("USER", userId);
    const customer = asCustomer();
    const [first] = await Promise.all([customer.send(report()), customer.send(report())]);
    await vi.waitFor(() => expect(push.fcm).toHaveBeenCalled());
    await new Promise((done) => setTimeout(done, 200));
    expect(await alerts()).toHaveLength(1);
    expect(push.fcm).toHaveBeenCalledTimes(1);
    const [sent] = push.fcm.mock.calls[0]!;
    expect(sent).toMatchObject({ channelId: "default", data: { type: "APP_FEEDBACK" } });
    expect(sent.tokens).toContain(phoneToken);
    expect(JSON.stringify(sent)).not.toMatch(/Diya|button/);

    for (const read of ["/feedback", `/feedback/${first.body.data.id}`]) {
      expect((await byAdmin("get", read)).status).toBe(200);
      expect(await alerts()).toHaveLength(0);
      await customer.send(report());
      await vi.waitFor(async () => expect(await alerts()).toHaveLength(1));
    }
    const failing = vi.spyOn(prisma.adminAlert, "updateMany").mockRejectedValue(new Error("database away"));
    expect((await byAdmin("get", "/feedback")).status).toBe(200);
    expect((await byAdmin("get", `/feedback/${first.body.data.id}`)).status).toBe(200);
    failing.mockRestore();
  });

  it("a report still arrives when the alert fails", async () => {
    const failing = vi.spyOn(prisma.adminAlert, "count").mockRejectedValue(new Error("database away"));
    expect((await asCustomer().send(report())).status).toBe(201);
    failing.mockRestore();
  });

  it("deletes a report with its photos", async () => {
    const customer = asCustomer();
    const photo = (await customer.photo()).body.data.id;
    const { id, photos } = (await customer.send(report({ photoIds: [photo] }))).body.data;
    expect((await byAdmin("delete", `/feedback/${id}`)).status).toBe(200);
    expect(await customer.mine()).toEqual([]);
    await vi.waitFor(async () => expect(await photoRow(photo)).toBeNull());
    expect(cloud.remove).toHaveBeenCalledWith(photos[0]);
    expect((await byAdmin("delete", `/feedback/${id}`)).status).toBe(404);
  });
});

describe("photos that are no longer needed", () => {
  it("go a day after they were not sent, and 90 days after the report was closed", async () => {
    const customer = asCustomer();
    const add = async () => (await customer.photo()).body.data.id as string;
    const [unsent, done, open, reopened] = [await add(), await add(), await add(), await add()];
    const send = async (photo: string) => (await customer.send(report({ photoIds: [photo] }))).body.data.id as string;
    const [doneId, , reopenedId] = [await send(done), await send(open), await send(reopened)];
    for (const [id, status] of [[doneId, "DONE"], [doneId, "NOT_NOW"], [reopenedId, "NOT_NOW"], [reopenedId, "LOOKING"]]) await byAdmin("patch", `/feedback/${id}`, { status });

    await deleteOldFeedbackPhotos(later(0.9));
    expect(await photoRow(unsent)).toBeTruthy();
    // One that can't be deleted now stays on the list, but can't be sent any more.
    cloud.remove.mockResolvedValue(false);
    await deleteOldFeedbackPhotos(later(1.1));
    expect(await photoRow(unsent)).toMatchObject({ discardedAt: expect.any(Date), reporterId: "" });
    expect((await customer.send(report({ photoIds: [unsent] }))).status).toBe(400);
    cloud.remove.mockResolvedValue(true);
    await deleteOldFeedbackPhotos(later(89));
    expect(await photoRow(unsent)).toBeNull();
    expect(await photoRow(done)).toBeTruthy();

    await deleteOldFeedbackPhotos(later(91));
    expect(await photoRow(done)).toBeNull();
    expect(await photoRow(open)).toBeTruthy();
    expect(await photoRow(reopened)).toBeTruthy();
    expect((await customer.mine()).find((item) => item.id === doneId)!.photos).toEqual([]);
  });
});

describe("photo links", () => {
  it("work for 15 minutes, and only for photos of this form", () => {
    const before = { ...env };
    Object.assign(env, { CLOUDINARY_CLOUD_NAME: "c", CLOUDINARY_API_KEY: "k", CLOUDINARY_API_SECRET: "s" });
    try {
      const stored = (folder: string) => `https://res.cloudinary.com/c/image/authenticated/nearcart/app-feedback/${folder}/abc.jpg`;
      const link = new URL(feedbackPhotoViewUrl(stored("feedback-photos"))!);
      expect(link.searchParams.get("signature")).toBeTruthy();
      const left = Number(link.searchParams.get("expires_at")) - Date.now() / 1000;
      expect(left).toBeGreaterThan(890);
      expect(left).toBeLessThanOrEqual(900);
      expect(feedbackPhotoViewUrl(stored("chat-photos"))).toBeNull();
    } finally {
      Object.assign(env, before);
    }
  });
});

describe("a deleted account", () => {
  const left = async (reporterId: string) => (await prisma.appFeedback.count({ where: { reporterId } })) + (await prisma.appFeedbackPhoto.count({ where: { reporterId } }));

  it("takes the reports and photos of shop staff along, and only theirs", async () => {
    const [staff, colleague] = [await asStaff(), await asStaff()];
    const photo = (await staff.photo()).body.data.id;
    const unsent = (await staff.photo()).body.data.id;
    await staff.send(report({ photoIds: [photo] }));
    await colleague.send(report());
    // The photo store is down: the hourly job does it later.
    cloud.remove.mockResolvedValue(false);
    expect((await request(app).post("/api/auth/delete-account").set(bearer(staff.token)).send({ password: "MemberPass123!" })).status).toBe(200);
    expect(await left(staff.id)).toBe(0);
    expect(await left(colleague.id)).toBe(1);
    await vi.waitFor(() => expect(cloud.remove).toHaveBeenCalledTimes(2));
    expect(await photoRow(photo)).toBeTruthy();
    cloud.remove.mockResolvedValue(true);
    await deleteOldFeedbackPhotos();
    expect([await photoRow(photo), await photoRow(unsent)]).toEqual([null, null]);
  });

  it("the same for a driver", async () => {
    const driver = await newDriver(shop);
    const door = as("/feedback/driver", bearer(driver.token));
    const photo = (await door.photo()).body.data.id;
    await door.send(report({ photoIds: [photo] }));
    expect((await request(app).post("/api/driver-auth/delete-account").set(bearer(driver.token)).send({ password: "DriverPass123!" })).status).toBe(200);
    expect(await left(driver.driverId)).toBe(0);
    await vi.waitFor(async () => expect(await photoRow(photo)).toBeNull());
  });

  it("the same for a customer, when NearCart says so", async () => {
    const [customer, other] = [asCustomer(), asCustomer()];
    const photo = (await customer.photo()).body.data.id;
    await customer.send(report({ photoIds: [photo] }));
    await other.send(report());
    const remove = () => request(app).delete("/api/internal/marketplace/feedback").set(internal).send({ reporterId: customer.id });
    expect((await remove()).body.data).toEqual({ ok: true });
    expect((await remove()).status).toBe(200);
    expect(await left(customer.id)).toBe(0);
    expect(await left(other.id)).toBe(1);
    await vi.waitFor(async () => expect(await photoRow(photo)).toBeNull());
    expect((await request(app).delete("/api/internal/marketplace/feedback").set(internal).send({})).status).toBe(400);
  });
});
