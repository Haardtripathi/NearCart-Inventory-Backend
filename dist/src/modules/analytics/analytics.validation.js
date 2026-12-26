"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.salesReportQuerySchema = exports.analyticsOverviewQuerySchema = void 0;
const zod_1 = require("zod");
const validation_1 = require("../../utils/validation");
exports.analyticsOverviewQuerySchema = zod_1.z.object({
    branchId: validation_1.optionalTrimmedString,
});
const day = zod_1.z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 2026-12-24.").optional();
/** Both days are included; without them the last 30 days. */
exports.salesReportQuerySchema = exports.analyticsOverviewQuerySchema.extend({ from: day, to: day });
