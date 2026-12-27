/** The photo reader is down: the driver's photo is kept, and an admin is asked to look at it. */
import request from "supertest";
import { beforeEach, expect, it, vi } from "vitest";

const outside = vi.hoisted(() => ({ configured: true, uploads: 0, push: vi.fn(async (..._args: unknown[]) => undefined) }));
vi.mock("../../src/services/replicate.service", async (original) => {
  const { ApiError } = await import("../../src/utils/ApiError");
  const down = async () => Promise.reject(ApiError.serviceUnavailable("down"));
  return { ...(await original<object>()), isReplicateConfigured: () => outside.configured, assessVehiclePhoto: down, extractLicenseFields: down };
});
vi.mock("../../src/modules/uploads/uploads.service", async (original) => ({
  ...(await original<object>()),
  uploadImageToCloudinary: async () => ({ url: `https://example.com/photo-${++outside.uploads}.jpg` }),
}));
vi.mock("../../src/services/push-notification.service", async (original) => ({ ...(await original<object>()), sendPushToAdmins: outside.push }));

import { app } from "../../src/app";
import { prisma } from "../../src/config/prisma";
import { getSuperAdminToken } from "../helpers/auth";
import { setupVerifiedDriver, type TestDriver } from "../helpers/driver";

let driver: TestDriver;
beforeEach(async () => {
  driver = await setupVerifiedDriver(await getSuperAdminToken(), { latitude: 8.0883, longitude: 77.5385 });
  outside.push.mockClear();
});

const send = (kind: "vehicle-photo" | "license") =>
  request(app)
    .post(`/api/driver/verification/${kind}`)
    .set("Authorization", `Bearer ${driver.token}`)
    .attach("photo", Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70]), { filename: "p.jpg", contentType: "image/jpeg" });
const onFile = () => prisma.driver.findUniqueOrThrow({ where: { id: driver.driverId } });
const asked = () => outside.push.mock.calls.map(([push]) => (push as { body: string }).body);

it.each([true, false])("keeps both photos and tells the admins once (reader configured: %s)", async (configured) => {
  outside.configured = configured;
  await prisma.driver.update({ where: { id: driver.driverId }, data: { licenseVerified: true, vehiclePlateVerified: true, onboardingVerificationStatus: "VERIFIED" } });

  const vehicle = await send("vehicle-photo");
  expect([vehicle.status, vehicle.body]).toEqual([503, { error: "verification_unavailable" }]);
  expect(await onFile()).toMatchObject({ vehiclePhotoUrl: `https://example.com/photo-${outside.uploads}.jpg`, vehiclePlateVerified: false, onboardingVerificationStatus: "PENDING_VERIFICATION", status: "VERIFIED" });
  await send("vehicle-photo");
  await vi.waitFor(() => expect(asked()).toHaveLength(1));
  expect(asked()[0]).toContain("vehicle photo");

  expect((await send("license")).status).toBe(503);
  expect(await onFile()).toMatchObject({ licensePhotoUrl: `https://example.com/photo-${outside.uploads}.jpg`, licenseVerified: false });
  await send("license");
  await vi.waitFor(() => expect(asked()).toHaveLength(2));
  expect(asked()[1]).toContain("type until when it is valid");
});
