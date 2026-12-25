import type { Request, Response } from "express";

import { assertBranchAccessOrThrow, resolveBranchFilter } from "../../utils/branchAccess";
import { sendSuccess } from "../../utils/ApiResponse";
import { clearExpiring, dateShelf, listExpiring } from "./expiring.service";
import { createAdjustment, listBalances, listLedger } from "./inventory.service";

export async function getBalancesController(req: Request, res: Response) {
  const branchId = resolveBranchFilter(req.membership?.branchAccess, (req.query as { branchId?: string }).branchId);
  const data = await listBalances(req.auth!.activeOrganizationId!, { ...req.query, branchId } as never);
  return sendSuccess(res, 200, "Inventory balances fetched successfully", data);
}

export async function getLedgerController(req: Request, res: Response) {
  const branchId = resolveBranchFilter(req.membership?.branchAccess, (req.query as { branchId?: string }).branchId);
  const data = await listLedger(req.auth!.activeOrganizationId!, { ...req.query, branchId } as never);
  return sendSuccess(res, 200, "Inventory ledger fetched successfully", data);
}

export async function getExpiringController(req: Request, res: Response) {
  const { branchId, days } = req.query as unknown as { branchId?: string; days: number };
  const data = await listExpiring(req.auth!.activeOrganizationId!, {
    branchId: resolveBranchFilter(req.membership?.branchAccess, branchId),
    days,
  });
  return sendSuccess(res, 200, "Expiring stock fetched successfully", data);
}

export async function dateShelfController(req: Request, res: Response) {
  assertBranchAccessOrThrow(req.membership?.branchAccess, req.body.branchId);
  const data = await dateShelf(req.auth!.activeOrganizationId!, req.body);
  return sendSuccess(res, 201, "Date saved", data);
}

export async function clearExpiringController(req: Request, res: Response) {
  const data = await clearExpiring(
    req.auth!.activeOrganizationId!,
    { userId: req.auth!.userId, branchAccess: req.membership?.branchAccess },
    req.params.id!,
    req.body.removed,
  );
  return sendSuccess(res, 200, "Stock updated", data);
}

export async function createAdjustmentController(req: Request, res: Response) {
  assertBranchAccessOrThrow(req.membership?.branchAccess, req.body.branchId);
  const data = await createAdjustment(req.auth!.activeOrganizationId!, req.auth!.userId, req.body);
  return sendSuccess(res, 201, "Inventory adjustment posted successfully", data);
}
