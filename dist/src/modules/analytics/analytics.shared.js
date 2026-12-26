"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.REVENUE_STATUSES = void 0;
exports.branchWhere = branchWhere;
exports.startOfDay = startOfDay;
exports.dayKey = dayKey;
exports.addDays = addDays;
const client_1 = require("@prisma/client");
// Orders that actually represent a completed/in-flight sale — PENDING/DRAFT haven't had stock
// deducted yet (see sales-orders.service.ts confirmSalesOrder) and REJECTED/CANCELLED/RETURNED
// never will, so none of those should count toward revenue.
exports.REVENUE_STATUSES = [
    client_1.SalesOrderStatus.CONFIRMED,
    client_1.SalesOrderStatus.READY,
    client_1.SalesOrderStatus.OUT_FOR_DELIVERY,
    client_1.SalesOrderStatus.DELIVERED,
];
function branchWhere(branch) {
    if (branch === undefined)
        return {};
    return { branchId: Array.isArray(branch) ? { in: branch } : branch };
}
function startOfDay(date) {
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
function dayKey(date) {
    const local = startOfDay(date);
    const year = local.getFullYear();
    const month = String(local.getMonth() + 1).padStart(2, "0");
    const day = String(local.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
}
function addDays(date, days) {
    return new Date(date.getTime() + days * 86_400_000);
}
