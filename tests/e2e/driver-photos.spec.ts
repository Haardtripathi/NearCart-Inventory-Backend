/**
 * Photos at pickup and delivery (owner's decision 2026-12-19): required once switched on, safe to
 * send again after a lost reply, and deleted after 90 days.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import sharp from "sharp";

const cloud = vi.hoisted(() => ({ upload: vi.fn(), remove: vi.fn() }));
vi.mock("../../src/modules/uploads/uploads.service", async (original) => ({
  ...(await original<typeof import("../../src/modules/uploads/uploads.service")>()),
  uploadImageToCloudinary: cloud.upload,
  deleteCloudinaryImage: cloud.remove,
}));

import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/config/prisma";
import { deleteOldDriverPhotos } from "../../src/jobs/driver-photo-cleanup";
import { ApiError } from "../../src/utils/ApiError";
import { getSuperAdminToken } from "../helpers/auth";
import { confirmSalesOrder, createOrgWithGeoBranch, createSalesOrder, createTestVariant, markSalesOrderReady } from "../helpers/catalog";
import { setupVerifiedDriver } from "../helpers/driver";

// Lucknow — dedicated to this file; each order gets its own area 40+ km from the last.
let area = 0;
let JPEG: Buffer;
beforeAll(async () => {
  JPEG = await sharp({ create: { width: 24, height: 24, channels: 3, background: "white" } }).jpeg().toBuffer();
});
const DAY = 24 * 60 * 60_000;

async function assignedOrder() {
  area += 1;
  const at = { latitude: 26.8467, longitude: 80.9462 + area * 0.5 };
  const token = await getSuperAdminToken();
  const { organizationId, branchId } = await createOrgWithGeoBranch(token, at);
  const variant = await createTestVariant(token, organizationId);
  const driver = await setupVerifiedDriver(token, at);
  const id = await createSalesOrder(token, organizationId, branchId, variant);
  await confirmSalesOrder(token, organizationId, id);
  await markSalesOrderReady(token, organizationId, id);
  const step = (name: string, photo?: Buffer, type = "image/jpeg") => {
    const call = request(app).post(`/api/driver/orders/${id}/${name}`).set("Authorization", `Bearer ${driver.token}`);
    return photo ? call.attach("photo", photo, { filename: "p.jpg", contentType: type }) : call;
  };
  const row = () => prisma.salesOrder.findUniqueOrThrow({ where: { id } });
  const orders = async () =>
    (await request(app).get("/api/driver/orders").set("Authorization", `Bearer ${driver.token}`)).body.data;
  return { id, step, row, orders };
}

beforeEach(() => {
  let n = 0;
  cloud.upload.mockReset().mockImplementation(async () => ({ url: `https://photos.test/${area}-${(n += 1)}.jpg` }));
  cloud.remove.mockReset().mockResolvedValue(true);
});
afterEach(() => {
  env.DRIVER_PHOTOS_REQUIRED = false;
  env.DRIVER_PICKUP_PACKAGE_PROOF_REQUIRED = false;
});

describe("driver photos", () => {
  it("requires coverage of every package and saves grouped photos for the current assignment", async () => {
    env.DRIVER_PICKUP_PACKAGE_PROOF_REQUIRED = true;
    env.DRIVER_PHOTOS_REQUIRED = true;
    const { step, row, orders } = await assignedOrder();
    const { assignedAt } = await row();
    env.DRIVER_PICKUP_PACKAGE_PROOF_REQUIRED = false;
    env.DRIVER_PHOTOS_REQUIRED = false;
    expect((await orders())[0].pickupPackageProofRequired).toBe(true);
    const packages = [{ number: 1, photoIndexes: [0] }, { number: 2, photoIndexes: [0] }];
    const proof = { expectedAssignedAt: assignedAt!.toISOString(), packageCount: 2, packages };
    const submit = (value: object) => step("pickup", JPEG).field("packageProof", JSON.stringify(value));

    const missing = await step("pickup", JPEG);
    expect(missing.status).toBe(400);
    expect(missing.body.errors.code).toBe("PICKUP_PROOF_REQUIRED");
    for (const bad of [packages.slice(0, 1), [packages[0], packages[0]], [{ ...packages[0], photoIndexes: [1] }, packages[1]]]) {
      const result = await submit({ ...proof, packages: bad });
      expect(result.status).toBe(400);
      expect(result.body.errors.code).toBe("PICKUP_PROOF_INCOMPLETE");
    }
    expect((await submit({ ...proof, expectedAssignedAt: "2000-01-01T00:00:00.000Z" })).status).toBe(409);
    expect((await row()).status).toBe("READY");
    expect(cloud.upload).not.toHaveBeenCalled();
    expect((await submit(proof)).status).toBe(200);
    expect(await row()).toMatchObject({ status: "OUT_FOR_DELIVERY", pickupPackageProof: { packageCount: 2, packages } });
    expect((await submit(proof)).status).toBe(200);
    expect(cloud.upload).toHaveBeenCalledTimes(1);
    expect((await step("deliver")).status).toBe(400);
    expect((await step("deliver", JPEG)).status).toBe(200);
  });

  it("decodes the bytes, strips camera metadata, and bounds the resulting image", async () => {
    const { step, row } = await assignedOrder();
    expect((await step("pickup", Buffer.from([0xff, 0xd8, 0xff, 0xd9]))).status).toBe(400);
    expect((await step("pickup", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).status).toBe(400);
    expect(cloud.upload).not.toHaveBeenCalled();
    expect((await row()).status).toBe("READY");

    const oriented = await sharp({ create: { width: 800, height: 2000, channels: 3, background: "white" } })
      .withMetadata({ orientation: 6 }).jpeg().toBuffer();
    expect((await step("pickup", oriented)).status).toBe(200);
    const decoded = await sharp(cloud.upload.mock.calls[0]![0].fileBuffer).metadata();
    expect(decoded).toMatchObject({ format: "jpeg", width: 1600, height: 640 });
    expect(decoded.exif).toBeUndefined();
    expect(decoded.orientation).toBeUndefined();
  });

  it("refuses pickup and delivery without a photo, and keeps each photo on the order", async () => {
    env.DRIVER_PHOTOS_REQUIRED = true;
    const { step, row, orders } = await assignedOrder();
    expect((await orders())[0].photosRequired).toBe(true);

    const bare = await step("pickup");
    expect(bare.status).toBe(400);
    expect(bare.body.message).toMatch(/photo of the packed order/);
    expect((await step("pickup", Buffer.from("not a picture"), "text/plain")).status).toBe(400);
    expect((await row()).status).toBe("READY");

    expect((await step("pickup", JPEG)).status).toBe(200);
    expect(await row()).toMatchObject({ status: "OUT_FOR_DELIVERY", pickupPhotoUrl: expect.stringContaining("https://"), deliveryProofPhotoUrl: null });

    expect((await step("deliver")).status).toBe(400);
    expect((await row()).status).toBe("OUT_FOR_DELIVERY");
    expect((await step("deliver", JPEG)).status).toBe(200);
    const done = await row();
    expect(done.status).toBe("DELIVERED");
    expect(done.deliveryProofPhotoUrl).not.toBe(done.pickupPhotoUrl);
  });

  it("keeps several photos of one step, shows them to the shop and driver, and refuses a sixth", async () => {
    const { id, step, row } = await assignedOrder();
    const send = (name: string, count: number) => {
      let call = step(name);
      for (let i = 0; i < count; i += 1) call = call.attach("photo", JPEG, { filename: `p${i}.jpg`, contentType: "image/jpeg" });
      return call;
    };

    const six = await send("pickup", 6);
    expect(six.status).toBe(400);
    expect(six.body.message).toBe("You can send up to 5 photos");
    expect((await row()).status).toBe("READY");

    // One of three fails: nothing is saved, and the two that got through are removed again.
    cloud.upload.mockRejectedValueOnce(ApiError.badRequest("Image upload failed"));
    expect((await send("pickup", 3)).status).toBe(400);
    expect(await row()).toMatchObject({ status: "READY", pickupPhotoUrl: null, pickupPhotoUrls: null });
    expect(cloud.remove).toHaveBeenCalledTimes(2);

    const picked = await send("pickup", 3);
    expect(picked.status).toBe(200);
    const urls = picked.body.data.pickupPhotoUrls;
    expect(new Set(urls).size).toBe(3);
    expect(picked.body.data.pickupPhotoUrl).toBe(urls[0]);
    expect((await send("deliver", 2)).status).toBe(200);

    const { organizationId } = await row();
    const shop = await request(app)
      .get(`/api/sales-orders/${id}`)
      .set("Authorization", `Bearer ${await getSuperAdminToken()}`)
      .set("X-Organization-Id", organizationId);
    expect(shop.body.data.pickupPhotoUrls).toEqual(urls);
    expect(shop.body.data.deliveryProofPhotoUrls).toHaveLength(2);

    await prisma.salesOrder.update({ where: { id }, data: { pickupPhotoAt: new Date(Date.now() - 91 * DAY) } });
    cloud.remove.mockClear();
    await deleteOldDriverPhotos();
    expect(cloud.remove.mock.calls.map(([url]) => url).sort()).toEqual([...urls].sort());
    expect(await row()).toMatchObject({ pickupPhotoUrl: null, pickupPhotoUrls: null });
    expect((await row()).deliveryProofPhotoUrls).toHaveLength(2);
  });

  it("leaves the order where it was when the upload fails", async () => {
    env.DRIVER_PHOTOS_REQUIRED = true;
    const { step, row } = await assignedOrder();
    cloud.upload.mockRejectedValueOnce(ApiError.badRequest("Image upload failed"));
    expect((await step("pickup", JPEG)).status).toBe(400);
    expect(await row()).toMatchObject({ status: "READY", pickupPhotoUrl: null });
    expect((await step("pickup", JPEG)).status).toBe(200);
  });

  it("answers both calls when the phone sends again while the first one is still storing", async () => {
    const { step, row } = await assignedOrder();
    for (const [name, status] of [["pickup", "OUT_FOR_DELIVERY"], ["deliver", "DELIVERED"]] as const) {
      cloud.remove.mockClear();
      let release = () => {};
      const held = new Promise<void>((resolve) => { release = resolve; });
      const started = new Promise<void>((resolve) => {
        cloud.upload.mockImplementationOnce(async () => { resolve(); await held; return { url: `https://photos.test/slow-${name}.jpg` }; });
      });
      const slow = step(name, JPEG).then((answer) => answer);
      await started;
      expect((await step(name, JPEG)).status).toBe(200);
      release();
      const late = await slow;
      expect([late.status, late.body.data?.status]).toEqual([200, status]);
      expect((await row()).status).toBe(status);
      expect(cloud.remove).toHaveBeenCalledExactlyOnceWith(`https://photos.test/slow-${name}.jpg`);
    }
  });

  it("discards an upload from an older assignment even if the same driver is assigned again", async () => {
    const { id, step, row } = await assignedOrder();
    const original = await row();
    const url = "https://photos.test/stale-pickup.jpg";
    cloud.upload.mockImplementationOnce(async () => {
      await prisma.salesOrder.update({
        where: { id },
        data: { assignedAt: new Date(original.assignedAt!.getTime() + 1_000) },
      });
      return { url };
    });

    expect((await step("pickup", JPEG)).status).toBe(409);
    expect(await row()).toMatchObject({ status: "READY", pickupPhotoUrl: null, pickedUpAt: null });
    expect(cloud.remove).toHaveBeenCalledExactlyOnceWith(url);
    expect((await step("pickup", JPEG)).status).toBe(200);
  });

  it("answers a repeated pickup or delivery with the finished order, uploading nothing more", async () => {
    const { step, row } = await assignedOrder();
    for (const [name, status] of [["pickup", "OUT_FOR_DELIVERY"], ["deliver", "DELIVERED"]] as const) {
      expect((await step(name, JPEG)).status).toBe(200);
      const before = await row();
      const again = await step(name, JPEG);
      expect(again.status).toBe(200);
      expect(again.body.data.status).toBe(status);
      expect(await row()).toEqual(before);
    }
    expect(cloud.upload).toHaveBeenCalledTimes(2);
  });

  it("works without photos while the switch is off, so older apps keep going", async () => {
    const { step, row } = await assignedOrder();
    env.DRIVER_PHOTOS_REQUIRED = true;
    env.DRIVER_PICKUP_PACKAGE_PROOF_REQUIRED = true;
    expect((await step("pickup")).status).toBe(200);
    expect((await step("deliver")).status).toBe(200);
    expect(await row()).toMatchObject({ status: "DELIVERED", pickupPhotoUrl: null });
  });

  it("deletes photos after 90 days, keeps newer ones, and tries again when deleting fails", async () => {
    const { id, step, row } = await assignedOrder();
    await step("pickup", JPEG);
    await step("deliver", JPEG);
    const { pickupPhotoUrl, deliveryProofPhotoUrl } = await row();
    const age = (pickup: number, delivery: number) =>
      prisma.salesOrder.update({
        where: { id },
        data: { pickupPhotoAt: new Date(Date.now() - pickup * DAY), deliveryProofPhotoAt: new Date(Date.now() - delivery * DAY) },
      });

    await age(91, 89);
    cloud.remove.mockResolvedValue(false);
    await deleteOldDriverPhotos();
    expect(await row()).toMatchObject({ pickupPhotoUrl, deliveryProofPhotoUrl });

    cloud.remove.mockResolvedValue(true);
    await deleteOldDriverPhotos();
    expect(cloud.remove).toHaveBeenLastCalledWith(pickupPhotoUrl);
    expect(await row()).toMatchObject({ pickupPhotoUrl: null, deliveryProofPhotoUrl });

    await age(91, 91);
    await deleteOldDriverPhotos();
    const after = await row();
    expect(after.deliveryProofPhotoUrl).toBeNull();
    expect(after.deliveryProofPhotoAt).not.toBeNull();
  });

  it("holds expired proof for active custody and support cases, then audits deletion", async () => {
    const { id, step, row } = await assignedOrder();
    expect((await step("pickup", JPEG)).status).toBe(200);
    const now = new Date();
    const old = new Date(now.getTime() - 91 * DAY);
    const { branchId, organizationId, pickupPhotoUrl } = await row();
    await prisma.salesOrder.update({ where: { id }, data: { pickupPhotoAt: old } });
    await deleteOldDriverPhotos(now);
    expect((await row()).pickupPhotoUrl).toBe(pickupPhotoUrl);
    expect(cloud.remove).not.toHaveBeenCalled();

    expect((await step("deliver", JPEG)).status).toBe(200);
    await prisma.salesOrder.update({ where: { id }, data: { deliveryProofPhotoAt: old } });
    const incident = await prisma.orderCase.create({ data: {
      salesOrderId: id, branchId, organizationId, kind: "NOT_RECEIVED", status: "WAITING_ADMIN",
      shopCanSee: false, clientRequestId: "retention-regression",
    } });
    await deleteOldDriverPhotos(now);
    expect(cloud.remove).not.toHaveBeenCalled();
    await prisma.orderCase.update({ where: { id: incident.id }, data: { status: "CLOSED", closedAt: now } });
    await deleteOldDriverPhotos(now);
    expect(cloud.remove).not.toHaveBeenCalled();

    const later = new Date(now.getTime() + 8 * DAY);
    await prisma.salesOrder.update({ where: { id }, data: { evidenceHoldReason: "Records request" } });
    expect(await deleteOldDriverPhotos(later)).toBe(0);
    expect(cloud.remove).not.toHaveBeenCalled();
    await prisma.salesOrder.update({ where: { id }, data: { evidenceHoldReason: null } });
    expect(await deleteOldDriverPhotos(later)).toBe(2);
    expect(await row()).toMatchObject({ pickupPhotoUrl: null, deliveryProofPhotoUrl: null });
    expect(await deleteOldDriverPhotos(later)).toBe(0);
    const log = await prisma.auditLog.findMany({ where: { entityId: id, entityType: "DriverPhoto" } });
    expect(log.map(({ action, meta }) => ({ action, meta }))).toEqual(expect.arrayContaining([
      { action: "DELETE", meta: { purpose: "PICKUP", count: 1 } },
      { action: "DELETE", meta: { purpose: "DELIVERY", count: 1 } },
    ]));
    expect(log).toHaveLength(2);
  });
});
