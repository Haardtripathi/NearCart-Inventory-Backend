/** Storing a photo: a stalled or broken connection is tried again, a refused photo is not, and no secret reaches the log. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const cloud = vi.hoisted(() => ({ answers: [] as Array<{ error?: object; result?: object }>, options: [] as Array<{ timeout?: number }> }));
vi.mock("cloudinary", () => ({
  v2: {
    config: vi.fn(),
    uploader: {
      upload_stream: (options: { timeout?: number }, done: (error?: object, result?: object) => void) => {
        cloud.options.push(options);
        const answer = cloud.answers.shift();
        // No answer in the list: the connection hangs.
        return { on: vi.fn(), end: () => answer && done(answer.error, answer.result) };
      },
    },
  },
}));

import { env } from "../../src/config/env";
import { uploadImageToCloudinary } from "../../src/modules/uploads/uploads.service";

const stored = { result: { secure_url: "https://photos.test/a.jpg", public_id: "a" } };
const upload = () => uploadImageToCloudinary({ fileBuffer: Buffer.alloc(2048), originalFilename: "a.jpg", scope: "general", ownerId: "o" });
let log: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  Object.assign(env, { CLOUDINARY_CLOUD_NAME: "c", CLOUDINARY_API_KEY: "k", CLOUDINARY_API_SECRET: "s" });
  cloud.answers = [];
  cloud.options = [];
  log = vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("sends again after a timeout or a broken connection", async () => {
  cloud.answers = [{ error: { message: "Request Timeout", http_code: 499 } }, { error: Object.assign(new Error("socket hang up"), { headers: "Bearer top-secret" }) }, stored];
  expect((await upload()).url).toBe("https://photos.test/a.jpg");
  expect(cloud.options).toHaveLength(3);
  expect(cloud.options[0]!.timeout).toBeLessThanOrEqual(10_000);
  expect(JSON.stringify(log.mock.calls)).not.toContain("top-secret");
});

it("gives up a connection that never answers and sends again", async () => {
  vi.useFakeTimers();
  const first = upload();
  cloud.answers = [stored];
  await vi.advanceTimersByTimeAsync(20_000);
  expect((await first).publicId).toBe("a");
  expect(cloud.options).toHaveLength(2);
});

it("doesn't repeat a photo that is refused, and stops after three tries", async () => {
  cloud.answers = [{ error: { message: "Invalid image file", http_code: 400 } }, stored];
  await expect(upload()).rejects.toMatchObject({ statusCode: 400, message: "Image upload failed" });
  expect(cloud.options).toHaveLength(1);
  cloud.answers = Array.from({ length: 4 }, () => ({ error: { message: "Request Timeout", http_code: 499 } }));
  await expect(upload()).rejects.toMatchObject({ statusCode: 400 });
  expect(cloud.options).toHaveLength(4);
});
