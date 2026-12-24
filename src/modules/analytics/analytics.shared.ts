import { SalesOrderStatus } from "@prisma/client";

// Orders that actually represent a completed/in-flight sale — PENDING/DRAFT haven't had stock
// deducted yet (see sales-orders.service.ts confirmSalesOrder) and REJECTED/CANCELLED/RETURNED
// never will, so none of those should count toward revenue.
export const REVENUE_STATUSES: SalesOrderStatus[] = [
  SalesOrderStatus.CONFIRMED,
  SalesOrderStatus.READY,
  SalesOrderStatus.OUT_FOR_DELIVERY,
  SalesOrderStatus.DELIVERED,
];

/** One branch, the branches this person may see, or undefined for all (utils/branchAccess.ts resolveBranchFilter). */
export type BranchFilter = string | string[] | undefined;

export function branchWhere(branch: BranchFilter) {
  if (branch === undefined) return {};
  return { branchId: Array.isArray(branch) ? { in: branch } : branch };
}

export function startOfDay(date: Date): Date {
  const copy = new Date(date);
  copy.setHours(0, 0, 0, 0);
  return copy;
}

// Deliberately NOT `startOfDay(date).toISOString().slice(0, 10)` — toISOString() always renders
// in UTC, while startOfDay()'s setHours(0,0,0,0) zeroes out the *local* clock, so for any
// positive-UTC-offset timezone (Asia/Kolkata — this app's own default org timezone — included)
// local midnight is still the *previous* UTC calendar day, silently shifting every trend/report
// date label back by one day (confirmed 2026-08-05: an order created at 21:13 IST today was
// labelled "yesterday"). Building the key from the local getFullYear/getMonth/getDate instead
// keeps label generation and order-classification in the same (local) calendar, matching what a
// shop owner actually means by "today".
export function dayKey(date: Date): string {
  const local = startOfDay(date);
  const year = local.getFullYear();
  const month = String(local.getMonth() + 1).padStart(2, "0");
  const day = String(local.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * 86_400_000);
}
