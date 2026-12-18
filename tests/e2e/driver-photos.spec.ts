/**
 * Photos at pickup and delivery (owner's decision 2026-12-19): required once switched on, safe to
 * send again after a lost reply, and deleted after 90 days.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";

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
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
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
});

describe("driver photos", () => {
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

  it("leaves the order where it was when the upload fails", async () => {
    env.DRIVER_PHOTOS_REQUIRED = true;
    const { step, row } = await assignedOrder();
    cloud.upload.mockRejectedValueOnce(ApiError.badRequest("Image upload failed"));
    expect((await step("pickup", JPEG)).status).toBe(400);
    expect(await row()).toMatchObject({ status: "READY", pickupPhotoUrl: null });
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
});
