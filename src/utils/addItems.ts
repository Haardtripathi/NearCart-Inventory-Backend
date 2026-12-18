/**
 * "Add more items": right after checkout the customer may reopen their order once to add what they
 * forgot. While they do (`SalesOrder.addItemsUntil` in the future) the shop must wait: the order
 * can't be confirmed, edited or priced. It ends when the customer places the additions, changes
 * their mind, or the time runs out, and can't be started again.
 *
 * `addItemsUntil` is the lock itself (a plain column so status changes can test it in one atomic
 * write); `addItems` is the record: NearCart reads the added lines back from it, so a reply lost on
 * the way never leaves the two apps with different orders.
 */
export type AddItemsState = "OPEN" | "ADDED" | "CLOSED";

/** One added line, as NearCart sent it. `itemId` is NearCart's own OrderItem id. */
export interface AddedLine {
  itemId: string;
  inventoryProductId: string;
  inventoryVariantId: string | null;
  quantity: number;
  unitPrice: number;
  /** What NearCart needs to show the line (name, image…). Never read here. */
  display?: Record<string, unknown>;
}

export interface AddItemsInfo {
  state: AddItemsState;
  startedAt: string;
  until: string;
  /** What was left of the shop's time to confirm; it is paused while the customer adds items. */
  shopTimeLeftMs: number;
  requestId?: string;
  lines?: AddedLine[];
  addedTotal?: number;
}

export function parseAddItems(value: unknown): AddItemsInfo | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const candidate = value as Partial<AddItemsInfo>;
  return candidate.state && candidate.until ? (candidate as AddItemsInfo) : null;
}

export function isAddingItems(order: { addItemsUntil: Date | null }, now = Date.now()): boolean {
  return order.addItemsUntil !== null && order.addItemsUntil.getTime() > now;
}

/** Prisma filter for "the customer is not adding items right now"; spread into an atomic claim. */
export function notAddingItemsWhere(now = new Date()) {
  return { OR: [{ addItemsUntil: null }, { addItemsUntil: { lte: now } }] };
}

/** What the Partner apps show: a countdown while waiting, and what was added afterwards. */
export function buildAddItemsView(order: { status: string; addItemsUntil: Date | null; addItems: unknown }) {
  const info = parseAddItems(order.addItems);
  const waiting = order.status === "PENDING" && isAddingItems(order);

  return {
    addingItems: waiting
      ? { until: order.addItemsUntil!.toISOString(), secondsLeft: Math.ceil((order.addItemsUntil!.getTime() - Date.now()) / 1000) }
      : null,
    addedItems:
      info?.state === "ADDED" && info.lines
        ? info.lines.map((line) => ({
            productId: line.inventoryProductId,
            variantId: line.inventoryVariantId,
            name: typeof line.display?.name === "string" ? line.display.name : null,
            quantity: line.quantity,
          }))
        : null,
  };
}
