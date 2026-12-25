import { env } from "../config/env";
import { haversineKm } from "../modules/dispatch/dispatch.planner";

/** What a driver reports between the shop and the customer, as stored on SalesOrder. */

export const DELAY_REASONS = {
  TRAFFIC: "heavy traffic",
  RAIN: "rain",
  VEHICLE: "a vehicle problem",
  SHOP: "a long wait at a shop",
  OTHER: "a delay on the way",
  /** Said by the shop, before a driver has it: "I need more time to pack". */
  PACKING: "more time to pack",
} as const;
export type DelayReason = keyof typeof DELAY_REASONS;

export interface DeliveryDelay {
  reason: DelayReason;
  minutes: number;
  at: Date;
  until: Date;
  /** PACKING: how often the shop asked. */
  times?: number;
}

export const PICKUP_PROBLEMS = ["NOT_READY", "CLOSED"] as const;
export interface PickupProblem {
  reason: (typeof PICKUP_PROBLEMS)[number];
  at: Date;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function asDate(value: unknown): Date | null {
  const date = typeof value === "string" ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime()) ? date : null;
}

export function parseDelay(value: unknown): DeliveryDelay | null {
  const row = asRecord(value);
  const at = asDate(row?.at);
  const until = asDate(row?.until);
  if (!row || !at || !until || typeof row.minutes !== "number") return null;
  const reason = typeof row.reason === "string" && row.reason in DELAY_REASONS ? (row.reason as DelayReason) : "OTHER";
  return { reason, minutes: row.minutes, at, until, ...(typeof row.times === "number" ? { times: row.times } : {}) };
}

export function parsePickupProblem(value: unknown): PickupProblem | null {
  const row = asRecord(value);
  const at = asDate(row?.at);
  const reason = PICKUP_PROBLEMS.find((known) => known === row?.reason);
  return at && reason ? { reason, at } : null;
}

/** From when "customer not reachable" is accepted, after the driver said "I'm at the door". */
export function unreachableFrom(arrivedForDropAt: Date): Date {
  return new Date(arrivedForDropAt.getTime() + env.DROP_WAIT_MINUTES * 60_000);
}

/** Metres between the driver's phone and the customer's pin; null when the order has no pin. */
export function distanceToDropM(deliveryAddress: unknown, at: { latitude: number; longitude: number }): number | null {
  const address = asRecord(deliveryAddress);
  const { latitude, longitude } = address ?? {};
  if (typeof latitude !== "number" || typeof longitude !== "number") return null;
  return Math.round(haversineKm(at, { latitude, longitude }) * 1000);
}

/** "10:05 PM", in the shop's time. */
export function formatClock(date: Date): string {
  return date.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" });
}
