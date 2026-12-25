import { SalesOrderStatus } from "@prisma/client";

import { parseDeliveryAddressObject } from "./partialFulfilment";

/**
 * "Something is missing" after the shop accepted: packing shows that an item is broken, out of date
 * or simply not on the shelf. The order gets smaller at once, because a driver may already be
 * waiting, and the customer is told instead of asked. In return they may still cancel until pickup,
 * unless they said at checkout "send the rest" and at least half is left.
 *
 * Kept in `SalesOrder.deliveryAddress` next to `partialFulfilment`, for the same reasons.
 */
export interface TakenOffItem {
  itemId: string;
  productId: string | null;
  variantId: string | null;
  name: string;
  variantName: string | null;
  /** What the shop accepted. */
  fromQuantity: number;
  /** 0 = not in the order any more. */
  toQuantity: number;
}

export interface TakenOffInfo {
  at: string;
  items: TakenOffItem[];
  /** Goods value when the shop accepted, and now. */
  originalTotal: number;
  total: number;
  /** The customer's bill now. Null for an order without one (counter sales). */
  amountPayable: number | null;
  customerMayCancel: boolean;
}

const BEFORE_PICKUP: SalesOrderStatus[] = [SalesOrderStatus.CONFIRMED, SalesOrderStatus.READY];

export function parseTakenOff(deliveryAddress: unknown): TakenOffInfo | null {
  const raw = parseDeliveryAddressObject(deliveryAddress)?.takenOff as Partial<TakenOffInfo> | null | undefined;
  if (!raw || typeof raw !== "object" || typeof raw.at !== "string" || !Array.isArray(raw.items)) return null;
  return {
    at: raw.at,
    items: raw.items,
    originalTotal: Number(raw.originalTotal) || 0,
    total: Number(raw.total) || 0,
    amountPayable: typeof raw.amountPayable === "number" ? raw.amountPayable : null,
    customerMayCancel: raw.customerMayCancel === true,
  };
}

type Order = { status: string; pickedUpAt?: Date | null; deliveryAddress?: unknown };

export const isBeforePickup = (order: Pick<Order, "status" | "pickedUpAt">) =>
  BEFORE_PICKUP.includes(order.status as SalesOrderStatus) && !order.pickedUpAt;

/** For every order view: whether the customer may cancel is true only while that is still possible. */
export function takenOffView(order: Order): TakenOffInfo | null {
  const info = parseTakenOff(order.deliveryAddress);
  return info && { ...info, customerMayCancel: info.customerMayCancel && isBeforePickup(order) };
}
