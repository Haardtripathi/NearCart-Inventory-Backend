import { parseDeliveryAddressObject } from "./partialFulfilment";

/**
 * What the customer chose at checkout besides the items. Kept in `SalesOrder.deliveryAddress` next
 * to `payment`, for the same reason (see orderPayment.ts).
 */
export interface OrderWishes {
  /** SEND_REST = when something is missing, send what there is without asking first. */
  ifMissing: "ASK" | "SEND_REST";
  /** The notes the customer pays with (₹100, ₹500…), so the driver brings change. Null = has it exact. */
  paysWith: number | null;
}

/** What a driver must give back when the customer pays `amount` in notes of `paysWith`. */
export function changeToBring(amount: number, paysWith: number | null | undefined): number | null {
  if (!paysWith || !(amount > 0)) return null;
  const change = Math.ceil(amount / paysWith) * paysWith - amount;
  return change > 0 ? Math.round(change * 100) / 100 : null;
}

export function parseOrderWishes(deliveryAddress: unknown): OrderWishes | null {
  const raw = parseDeliveryAddressObject(deliveryAddress)?.wishes as Partial<OrderWishes> | null | undefined;
  if (!raw || typeof raw !== "object") return null;
  const paysWith = typeof raw.paysWith === "number" && raw.paysWith > 0 ? raw.paysWith : null;
  const ifMissing = raw.ifMissing === "SEND_REST" ? "SEND_REST" : "ASK";
  return ifMissing === "ASK" && !paysWith ? null : { ifMissing, paysWith };
}
