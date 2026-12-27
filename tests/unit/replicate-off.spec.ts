/** The owner switched Replicate off (2026-12-27): nothing is sent, even with a token. */
import { expect, it, vi } from "vitest";

import { env } from "../../src/config/env";
import { assessShopPhoto, extractLicenseFields, isReplicateConfigured } from "../../src/services/replicate.service";

it("sends nothing, also with a token", async () => {
  Object.assign(env, { REPLICATE_API_TOKEN: "token" });
  const asked = vi.spyOn(globalThis, "fetch");
  expect(isReplicateConfigured()).toBe(false);
  await expect(extractLicenseFields("https://photos.test/a.jpg")).rejects.toMatchObject({ statusCode: 503 });
  await expect(assessShopPhoto("https://photos.test/a.jpg")).rejects.toMatchObject({ statusCode: 503 });
  expect(asked).not.toHaveBeenCalled();
});
