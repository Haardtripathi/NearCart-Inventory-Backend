/**
 * notifyOrderEvent: per-attempt timeout, bounded retry with backoff, one eventId per event (so
 * NearCart can drop duplicates), and never a throw to the caller.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { env } from "../../src/config/env";
import { notifyOrderEvent, webhookTiming } from "../../src/services/order-event-webhook.service";

const originalUrl = env.NEARCART_SERVICE_URL;
const originalTiming = { ...webhookTiming };

function event() {
  return { externalOrderId: "nc-order-1", status: "CONFIRMED", eventType: "CONFIRMED" as const };
}

function sentBodies(fetchMock: ReturnType<typeof vi.fn>) {
  return fetchMock.mock.calls.map((call) => JSON.parse(String((call[1] as RequestInit).body)));
}

beforeEach(() => {
  (env as { NEARCART_SERVICE_URL?: string }).NEARCART_SERVICE_URL = "http://nearcart.test";
  webhookTiming.attemptTimeoutMs = 50;
  webhookTiming.retryDelaysMs = [1, 1];
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  (env as { NEARCART_SERVICE_URL?: string }).NEARCART_SERVICE_URL = originalUrl;
  Object.assign(webhookTiming, originalTiming);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("notifyOrderEvent", () => {
  it("delivers on the first try with an eventId and an abort signal", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await notifyOrderEvent(event());

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const init = fetchMock.mock.calls[0]![1] as RequestInit;
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(sentBodies(fetchMock)[0]).toMatchObject({ externalOrderId: "nc-order-1", eventType: "CONFIRMED" });
    expect(typeof sentBodies(fetchMock)[0].eventId).toBe("string");
  });

  it("retries network errors and 5xx up to 3 attempts, reusing the same eventId", async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(new Response("{}", { status: 503 }))
      .mockResolvedValueOnce(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await notifyOrderEvent(event());

    expect(fetchMock).toHaveBeenCalledTimes(3);
    const ids = new Set(sentBodies(fetchMock).map((body) => body.eventId));
    expect(ids.size).toBe(1);
  });

  it("gives up after 3 attempts without throwing", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(notifyOrderEvent(event())).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("does not retry a 4xx refusal (other than 408/429)", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 400 }));
    vi.stubGlobal("fetch", fetchMock);

    await notifyOrderEvent(event());
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("times out a hanging attempt and retries it", async () => {
    const fetchMock = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(notifyOrderEvent(event())).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("does nothing when NearCart is not configured", async () => {
    (env as { NEARCART_SERVICE_URL?: string }).NEARCART_SERVICE_URL = undefined;
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await notifyOrderEvent(event());
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
