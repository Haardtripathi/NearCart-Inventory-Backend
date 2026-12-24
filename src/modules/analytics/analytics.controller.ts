import type { Request, Response } from "express";

import { sendSuccess } from "../../utils/ApiResponse";
import { resolveBranchFilter } from "../../utils/branchAccess";
import { getAnalyticsOverview, getReorderSuggestions } from "./analytics.service";
import { getSalesReport } from "./sales-report.service";

/** Only the branches this person may see: someone limited to one branch gets that branch's numbers. */
function readBranch(req: Request) {
  return resolveBranchFilter(req.membership?.branchAccess, (req.query as { branchId?: string }).branchId);
}

export async function getAnalyticsOverviewController(req: Request, res: Response) {
  const data = await getAnalyticsOverview(req.auth!.activeOrganizationId!, readBranch(req));
  return sendSuccess(res, 200, "Analytics overview fetched successfully", data);
}

export async function getReorderSuggestionsController(req: Request, res: Response) {
  const data = await getReorderSuggestions(req.auth!.activeOrganizationId!, readBranch(req));
  return sendSuccess(res, 200, "Reorder suggestions fetched successfully", data);
}

export async function getSalesReportController(req: Request, res: Response) {
  const { from, to } = req.query as { from?: string; to?: string };
  const data = await getSalesReport(req.auth!.activeOrganizationId!, readBranch(req), { from, to });
  return sendSuccess(res, 200, "Sales report fetched successfully", data);
}
