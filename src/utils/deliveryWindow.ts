import { env } from "../config/env";

/** "Order for later": the hour the customer chose, and what has to happen when before it. */

const MINUTE = 60_000;
/** The shop is reminded to pack, and once more if the order still isn't ready. */
const PACK_CALLS_BEFORE_MS = [45 * MINUTE, 15 * MINUTE];
const TIME_ZONE = "Asia/Kolkata";

interface DeliveryWindow {
  deliverFrom: Date | null;
  deliverUntil: Date | null;
}

export function nextPackCall(deliverFrom: Date, now = Date.now()): Date | null {
  const at = PACK_CALLS_BEFORE_MS.map((before) => deliverFrom.getTime() - before).find((time) => time > now);
  return at === undefined ? null : new Date(at);
}

export function isPackTime(deliverFrom: Date, now = Date.now()): boolean {
  return deliverFrom.getTime() - PACK_CALLS_BEFORE_MS[0]! <= now;
}

/** From when a driver may collect a packed order: now, or shortly before the chosen hour. */
export function collectableFrom(deliverFrom: Date | null, now = Date.now()): Date {
  return new Date(Math.max(now, deliverFrom ? deliverFrom.getTime() - env.SCHEDULED_DRIVER_LEAD_MINUTES * MINUTE : 0));
}

/** For the shop's screens: when the driver of an order for later is called, while that is still ahead. */
export function driverCalledAt(order: { deliverFrom: Date | null; readyAt: Date | null }): Date | null {
  if (!order.deliverFrom) return null;
  const now = Date.now();
  const at = order.readyAt ?? collectableFrom(order.deliverFrom, now);
  return at.getTime() > now ? at : null;
}

/** The order came in while the shop was closed, and the shop hasn't been told yet. */
export function shopNotToldYet(order: { deliverFrom: Date | null; shopCallAt: Date | null }, now = Date.now()): boolean {
  const { deliverFrom, shopCallAt } = order;
  return Boolean(deliverFrom && shopCallAt && shopCallAt.getTime() > now && !isPackTime(deliverFrom, shopCallAt.getTime()));
}

/** "2026-12-26" in India. */
export const indiaDay = (time: number) => new Date(time).toLocaleDateString("en-CA", { timeZone: TIME_ZONE });

function hourText(date: Date): [string, string] {
  const [time, half] = date
    .toLocaleTimeString("en-US", { timeZone: TIME_ZONE, hour: "numeric", minute: "2-digit" })
    .split(/\s/) as [string, string];
  return [time.replace(":00", ""), half];
}

/** "today, 6–7 PM", "tomorrow, 11 AM–12 PM", "Mon 28 Dec, 8–9 AM". Null = as soon as possible. */
export function windowText({ deliverFrom, deliverUntil }: DeliveryWindow, now = Date.now()): string | null {
  if (!deliverFrom || !deliverUntil) return null;
  const day = indiaDay(deliverFrom.getTime());
  const name =
    day === indiaDay(now)
      ? "today"
      : day === indiaDay(now + 24 * 60 * MINUTE)
        ? "tomorrow"
        : deliverFrom.toLocaleDateString("en-GB", { timeZone: TIME_ZONE, weekday: "short", day: "numeric", month: "short" }).replace(",", "");
  const [from, fromHalf] = hourText(deliverFrom);
  const [until, untilHalf] = hourText(deliverUntil);
  return `${name}, ${from}${fromHalf === untilHalf ? "" : ` ${fromHalf}`}–${until} ${untilHalf}`;
}
