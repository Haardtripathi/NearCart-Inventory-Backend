import { randomUUID } from "node:crypto";

import { env } from "../config/env";
import type { PartialFulfilmentInfo } from "../utils/partialFulfilment";
import type { TakenOffInfo } from "../utils/takenOff";
import type { PhotoItems } from "../utils/photoItems";

type OrderEventType =
  | "CONFIRMED"
  | "REJECTED"
  | "READY"
  | "DRIVER_ASSIGNED"
  | "DRIVER_UNASSIGNED"
  // The assigned driver accepted the offer (POST /driver/orders/:id/accept). Until then a
  // DRIVER_ASSIGNED driver is only being asked — NearCart shows "Finding a driver…" for that, and
  // "X is on the way" once this lands. No status change (the order stays READY).
  | "DRIVER_ACCEPTED"
  | "OUT_FOR_DELIVERY"
  | "DELIVERED"
  // The driver was at the door but couldn't hand it over — the goods go back to the shop.
  | "DELIVERY_FAILED"
  | "AUTO_CANCELLED"
  | "CANCELLED"
  // Shop-side partial fulfilment (see utils/partialFulfilment.ts). Added as explicit event types
  // rather than folded into the status-based ones above because PARTIAL_PROPOSED carries NO
  // status change at all (the order deliberately stays PENDING while the customer decides), and
  // because the customer-facing copy for "you declined the revised order" is nothing like the
  // generic "the shop rejected your order". Every existing event above is untouched.
  | "PARTIAL_PROPOSED"
  | "PARTIAL_ACCEPTED"
  | "PARTIAL_DECLINED"
  | "PARTIAL_EXPIRED"
  // The shop accepted, then found something missing while packing. No status change.
  | "ITEMS_TAKEN_OFF"
  // The shop priced the photo items; the customer must accept or remove them. No status change.
  | "PHOTO_ITEMS_PRICED"
  // The customer never answered those prices and the order was cancelled.
  | "PHOTO_PRICES_EXPIRED"
  // From the road (driver-road.service.ts), none with a status change: the driver stands at the
  // customer's door; is running late; found the shop closed and left without the order.
  | "DRIVER_AT_DOOR"
  | "DRIVER_DELAYED"
  | "PICKUP_FAILED"
  // The shop or the driver wrote to the customer. No status change.
  | "CHAT_MESSAGE"
  // The shop or NearCart answered the customer's report. No status change.
  | "CASE_UPDATE";

interface NotifyOrderEventInput {
  externalOrderId: string;
  status: string;
  eventType: OrderEventType;
  assignedDriver?: { fullName: string; phone: string; vehicleType: string } | null;
  // Delivery-proof photo URL captured by the driver app right before calling
  // POST /driver/orders/:id/deliver (see driver-orders.service.ts's deliverDriverOrder /
  // SalesOrder.deliveryProofPhotoUrl) — only meaningful on a DELIVERED event, and only present
  // when the driver actually attached a photo (optional on that call). Added 2026-08-07 so
  // NearCart's customer-facing delivery confirmation can show the same proof photo the shop staff
  // see, matching the existing pattern of carrying synced fields like driver name/phone on this
  // same webhook.
  deliveryProofPhotoUrl?: string | null;
  /** All of them; the first is also sent as deliveryProofPhotoUrl for older NearCart versions. */
  deliveryProofPhotoUrls?: unknown;
  deliveredAt?: string;
  /** DRIVER_ACCEPTED only: when the driver accepted (ISO). */
  driverAcceptedAt?: string | null;
  /** REJECTED: the reason the shop gave. DELIVERY_FAILED: the driver's. Shown to the customer. */
  rejectionReason?: string | null;
  /** DELIVERY_FAILED only: the same reason as a code, so NearCart can tell whose fault it was. */
  failureCode?: string;
  // The full partial-fulfilment proposal, sent on every PARTIAL_* event so NearCart can render
  // the review screen (and word its customer push) without an extra bridge round trip. Absent on
  // every other event type.
  partialFulfilment?: PartialFulfilmentInfo | null;
  /** ITEMS_TAKEN_OFF only: everything missing so far, and the names of what went this time. */
  takenOff?: TakenOffInfo | null;
  takenOffNow?: string[];
  /** PHOTO_ITEMS_PRICED only. */
  photoItems?: PhotoItems | null;
  /** DRIVER_AT_DOOR and DRIVER_DELAYED only. */
  road?: { driverName: string; amountToCollect?: number; minutes?: number; reason?: string };
  /** CHAT_MESSAGE only. `senderName` null = the shop (NearCart knows its name). */
  chat?: { room: string; senderName: string | null };
  /** CASE_UPDATE only. `fromShop` false = NearCart answered. */
  orderCase?: { id: string; fromShop: boolean };
}

/** Per-attempt cap. NearCart's handler does a couple of DB writes and one Expo push call. */
const WEBHOOK_ATTEMPT_TIMEOUT_MS = 5_000;
/** Total attempts per event (1 + 2 retries). Kept small and in-process on purpose: this is a
 *  best-effort nudge — NearCart's order-detail and order-list polls reconcile any event that
 *  still gets lost (see refreshOrderStatusFromInventory / the orders-list reconcile there). */
const WEBHOOK_MAX_ATTEMPTS = 3;
/** Wait before retry n (1-based): 500ms, then 1.5s. */
const WEBHOOK_RETRY_DELAYS_MS = [500, 1_500];

/** Overridable from tests so the retry path doesn't make a suite sleep for real. */
const webhookTiming = {
  attemptTimeoutMs: WEBHOOK_ATTEMPT_TIMEOUT_MS,
  retryDelaysMs: WEBHOOK_RETRY_DELAYS_MS,
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    // unref: a pending retry must never be what keeps a shutting-down process (or a test run) alive.
    setTimeout(resolve, ms).unref?.();
  });
}

/** 408/425/429 and every 5xx are worth another try; any other 4xx means NearCart understood the
 *  call and refused it, and sending the same body again cannot change that. */
function isRetryableStatus(status: number): boolean {
  return status >= 500 || status === 408 || status === 425 || status === 429;
}

/**
 * Reverse notification webhook caller — reports a bridged SalesOrder's status change back to
 * NearCart (which owns the customer/device-token relationship and sends the actual customer
 * push). Same shared secret as the inbound marketplace bridge (MARKETPLACE_INTERNAL_TOKEN ===
 * NearCart's INVENTORY_INTERNAL_TOKEN), sent the same way NearCart sends it to us
 * (x-internal-service-token). Fire-and-forget: a failed webhook call must never fail the
 * primary confirm/reject/assign/deliver action it's reporting on — log and move on, matching the
 * existing bridge's resilience posture.
 *
 * Audit 2026-12-09: this used to be a single `fetch` with no timeout and no retry, so a NearCart
 * that hung kept the call open forever and one dropped packet meant the customer never heard
 * about a confirm/reject. Each attempt now has an AbortSignal timeout and a network error,
 * timeout or retryable status is retried (3 attempts in total, short backoff). Every attempt of
 * one event carries the same `eventId`, which NearCart uses to drop duplicates — an attempt that
 * timed out on this side may still have been processed on that side, and the retry must not push
 * the customer a second time. Never throws (callers `void` it).
 */
async function notifyOrderEvent(input: NotifyOrderEventInput): Promise<void> {
  if (!input.externalOrderId) {
    return;
  }

  if (!env.NEARCART_SERVICE_URL || !env.MARKETPLACE_INTERNAL_TOKEN) {
    console.warn(
      `[order-event-webhook] NearCart service URL/token not configured — skipping ${input.eventType} event for ${input.externalOrderId}.`,
    );
    return;
  }

  let url: string;
  let body: string;

  try {
    url = new URL("/api/internal/order-events", env.NEARCART_SERVICE_URL).toString();
    body = JSON.stringify({ ...input, eventId: randomUUID() });
  } catch (error) {
    console.warn(`[order-event-webhook] Could not build the ${input.eventType} event request`, error);
    return;
  }

  for (let attempt = 1; attempt <= WEBHOOK_MAX_ATTEMPTS; attempt += 1) {
    let retryable = true;

    try {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-internal-service-token": env.MARKETPLACE_INTERNAL_TOKEN,
        },
        body,
        signal: AbortSignal.timeout(webhookTiming.attemptTimeoutMs),
      });

      if (response.ok) {
        return;
      }

      retryable = isRetryableStatus(response.status);
      console.warn(
        `[order-event-webhook] NearCart returned ${response.status} for ${input.eventType} event on ${input.externalOrderId} (attempt ${attempt}/${WEBHOOK_MAX_ATTEMPTS})`,
      );
    } catch (error) {
      console.warn(
        `[order-event-webhook] Failed to notify NearCart of ${input.eventType} event on ${input.externalOrderId} (attempt ${attempt}/${WEBHOOK_MAX_ATTEMPTS})`,
        error instanceof Error ? error.message : error,
      );
    }

    if (!retryable || attempt === WEBHOOK_MAX_ATTEMPTS) {
      return;
    }

    await sleep(webhookTiming.retryDelaysMs[attempt - 1] ?? webhookTiming.retryDelaysMs.at(-1) ?? 1_000);
  }
}

export { notifyOrderEvent, webhookTiming };
export type { OrderEventType };
