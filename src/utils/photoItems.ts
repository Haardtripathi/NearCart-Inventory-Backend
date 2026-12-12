/**
 * Photo items: things the customer added to their cart by photographing them, because they are not
 * in the shop's catalog (or the customer can't find them). They travel with the order as
 * `SalesOrder.photoItems` — never as SalesOrderItem rows, since there is no product or stock
 * behind them. The shop prices each one (or marks it unavailable), the customer accepts or removes
 * it, and only accepted lines are added to the order's total.
 */
export type PhotoItemsState = "AWAITING_SHOP" | "AWAITING_CUSTOMER" | "ANSWERED";
export type PhotoLineStatus = "WAITING" | "PRICED" | "UNAVAILABLE" | "ACCEPTED" | "DECLINED";

export interface PhotoLine {
  lineId: string;
  note: string | null;
  quantity: number;
  photos: string[];
  /** Whole rupees per unit, set by the shop. */
  unitPrice: number | null;
  status: PhotoLineStatus;
}

export interface PhotoItems {
  state: PhotoItemsState;
  lines: PhotoLine[];
  /** What was left on the shop's clock when it sent prices; it is paused until the customer answers. */
  shopTimeLeftMs?: number;
}

export function parsePhotoItems(value: unknown): PhotoItems | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }

  const candidate = value as Partial<PhotoItems>;

  if (!Array.isArray(candidate.lines) || candidate.lines.length === 0 || !candidate.state) {
    return null;
  }

  return candidate as PhotoItems;
}

// A shop that priced with seconds to spare still needs time to tap Confirm.
const MIN_SHOP_RESUME_MS = 3 * 60_000;

/** The shop's deadline once its paused clock starts again. */
export function resumedShopDeadline(shopTimeLeftMs: number, now = Date.now()): Date {
  return new Date(now + Math.max(shopTimeLeftMs, MIN_SHOP_RESUME_MS));
}

/** True while the shop or the customer still owes an answer — the order must not be confirmed. */
export function hasOpenPhotoItems(value: unknown): boolean {
  const photoItems = parsePhotoItems(value);
  return photoItems !== null && photoItems.state !== "ANSWERED";
}

/** What the accepted photo lines add to the goods total. */
export function acceptedPhotoTotal(value: unknown): number {
  return (parsePhotoItems(value)?.lines ?? [])
    .filter((line) => line.status === "ACCEPTED")
    .reduce((sum, line) => sum + (line.unitPrice ?? 0) * line.quantity, 0);
}
