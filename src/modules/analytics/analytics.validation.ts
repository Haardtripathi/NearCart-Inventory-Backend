import { z } from "zod";

import { optionalTrimmedString } from "../../utils/validation";

export const analyticsOverviewQuerySchema = z.object({
  branchId: optionalTrimmedString,
});

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 2026-12-24.").optional();

/** Both days are included; without them the last 30 days. */
export const salesReportQuerySchema = analyticsOverviewQuerySchema.extend({ from: day, to: day });
