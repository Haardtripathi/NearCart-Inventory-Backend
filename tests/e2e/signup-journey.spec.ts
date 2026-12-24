import { randomInt } from "node:crypto";

import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const outside = vi.hoisted(() => ({ code: "482913", issued: vi.fn(), upload: vi.fn() }));

// The test environment has no Redis, Cloudinary or photo check.
vi.mock("../../src/utils/otp", () => ({
  sendOtp: async (_purpose: string, subject: string, send: (code: string) => Promise<unknown>) => {
    outside.issued(subject);
    await send(outside.code);
  },
  verifyOtp: async (_purpose: string, _subject: string, code: string) => {
    const { ApiError } = await import("../../src/utils/ApiError");
    if (code !== outside.code) throw ApiError.badRequest("Incorrect code");
  },
}));
vi.mock("../../src/utils/mailer", async (original) => ({ ...(await original<object>()), sendMail: async () => undefined }));
vi.mock("../../src/modules/uploads/uploads.service", async (original) => ({
  ...(await original<object>()),
  uploadImageToCloudinary: outside.upload,
}));
vi.mock("../../src/services/replicate.service", async (original) => ({
  ...(await original<object>()),
  isReplicateConfigured: () => true,
  assessShopPhoto: async () => ({ clarityOk: true, nameDetectedInPhoto: null, reasons: [] }),
  assessVehiclePhoto: async () => ({ clarityOk: true, plateDetected: true, plateText: "GJ01AB1234", reasons: [] }),
  extractLicenseFields: async () => ({
    clarityOk: true,
    extracted: { name: "New Driver", licenseNumber: "GJ0120200012345", dob: "1995-01-01", expiry: "2035-01-01" },
    reasons: [],
  }),
}));

import { app } from "../../src/app";
import { getOrCreateIndustryId, getSuperAdminToken } from "../helpers/auth";
import { uniqueSuffix } from "../helpers/ids";

const PHOTO_URL = "https://res.cloudinary.com/demo/image/upload/v1/shop.jpg";
const PASSWORD = "OwnerPass123!";
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9]);
/** What some phone cameras produce: more than the 5 MB allowed for other pictures. */
const CAMERA_PHOTO = Buffer.concat([JPEG, Buffer.alloc(6 * 1024 * 1024)]);

beforeEach(() => {
  outside.issued.mockClear();
  outside.upload.mockReset().mockResolvedValue({ url: PHOTO_URL, publicId: "shop" });
});

/** Signs up a shop owner exactly as the Partner app does, up to the first login. */
async function signUpOwner() {
  const primaryIndustryId = await getOrCreateIndustryId(await getSuperAdminToken());
  const suffix = uniqueSuffix();
  const email = `owner-${suffix}@nearcart-inventory.test`;
  const login = () => request(app).post("/api/auth/login").send({ email, password: PASSWORD });

  const registered = await request(app).post("/api/auth/register-organization-owner").send({
    fullName: "New Owner",
    email,
    password: PASSWORD,
    name: `Signup Shop ${suffix}`,
    primaryIndustryId,
    firstBranch: { name: "Main", type: "STORE", city: "Ahmedabad", latitude: 23.14, longitude: 72.51 },
  });
  expect(registered.status).toBe(201);
  expect(registered.body.data.token).toBeUndefined();
  expect(outside.issued).toHaveBeenCalledTimes(1);

  expect((await login()).status).toBe(403);
  const verify = (code: string) => request(app).post("/api/auth/verify-otp").send({ email, code });
  expect((await verify("000000")).status).toBe(400);
  expect((await verify(outside.code)).status).toBe(200);

  const session = await login();
  expect(session.status).toBe(200);
  const { token, activeOrganizationId } = session.body.data as { token: string; activeOrganizationId: string };
  expect(activeOrganizationId).toBe(registered.body.data.organizationId);

  const headers = { Authorization: `Bearer ${token}`, "x-organization-id": activeOrganizationId };
  const branches = await request(app).get("/api/branches").set(headers);
  expect(branches.status).toBe(200);
  expect(branches.body.data.items).toHaveLength(1);
  return { headers, branch: branches.body.data.items[0] as { id: string; shopPhotoUrl: string | null } };
}

describe("signing up", () => {
  it("a new shop owner can verify, log in, add the shop-front photo and save the location", async () => {
    const { headers, branch } = await signUpOwner();
    expect(branch.shopPhotoUrl).toBeNull();

    const photo = await request(app)
      .post(`/api/branches/${branch.id}/verification/photo`)
      .set(headers)
      .attach("photo", JPEG, { filename: "shop.jpg", contentType: "image/jpeg" });
    expect(photo.status).toBe(200);
    expect(photo.body.data.photoUrl).toBe(PHOTO_URL);

    const saved = await request(app).patch(`/api/branches/${branch.id}`).set(headers).send({ addressLine1: "12 Main Road" });
    expect(saved.status).toBe(200);
    expect(saved.body.data).toMatchObject({ addressLine1: "12 Main Road", shopPhotoUrl: PHOTO_URL });
  });

  it("takes a big camera photo of the shop front, and refuses one over 10 MB", async () => {
    const { headers, branch } = await signUpOwner();
    const send = (photo: Buffer) =>
      request(app)
        .post(`/api/branches/${branch.id}/verification/photo`)
        .set(headers)
        .attach("photo", photo, { filename: "shop.jpg", contentType: "image/jpeg" });

    expect((await send(CAMERA_PHOTO)).status).toBe(200);
    const tooBig = await send(Buffer.alloc(10 * 1024 * 1024 + 1));
    expect(tooBig.status).toBe(400);
    expect(tooBig.body.message).toBe("Photo must be smaller than 10MB");
  });

  it("one shop's login can't add a photo to another shop", async () => {
    const first = await signUpOwner();
    outside.issued.mockClear();
    const second = await signUpOwner();

    // The old login with the new shop's id: what the phone sent when its cache mixed up two accounts.
    const mixed = await request(app)
      .post(`/api/branches/${second.branch.id}/verification/photo`)
      .set({ ...second.headers, Authorization: first.headers.Authorization })
      .attach("photo", JPEG, { filename: "shop.jpg", contentType: "image/jpeg" });
    expect(mixed.status).toBe(403);
    expect(outside.upload).not.toHaveBeenCalled();
  });

  it("a new driver can verify the email and logs in only after approval", async () => {
    const phone = `+919${String(randomInt(1_000_000_000)).padStart(9, "0")}`;
    const email = `driver-${uniqueSuffix()}@nearcart-inventory.test`;
    const registered = await request(app).post("/api/driver-auth/register").send({
      fullName: "New Driver", phone, email, password: PASSWORD, vehicleType: "bike", vehicleNumber: "GJ01AB1234",
    });
    expect(registered.status).toBe(201);
    // The driver app asks for the code itself, so signing up must not send one too.
    expect(outside.issued).not.toHaveBeenCalled();

    expect((await request(app).post("/api/driver-auth/otp/send").send({ email })).status).toBe(200);
    expect((await request(app).post("/api/driver-auth/otp/verify").send({ email, code: outside.code })).status).toBe(200);

    // Vehicle and licence photos are added while the driver still waits for approval.
    for (const step of ["vehicle-photo", "license"]) {
      const photo = await request(app)
        .post(`/api/driver/verification/${step}`)
        .set("Authorization", `Bearer ${registered.body.verificationToken}`)
        .attach("photo", CAMERA_PHOTO, { filename: "camera.jpg", contentType: "image/jpeg" });
      expect(photo.status, `${step}: ${photo.body.message}`).toBe(200);
    }

    const login = () => request(app).post("/api/driver-auth/login").send({ phone, password: PASSWORD });
    expect((await login()).status).toBe(403);
    const approved = await request(app)
      .patch(`/api/platform/drivers/${registered.body.driver.id}/verify`)
      .set("Authorization", `Bearer ${await getSuperAdminToken()}`);
    expect(approved.status).toBe(200);
    expect((await login()).status).toBe(200);
  });
});
