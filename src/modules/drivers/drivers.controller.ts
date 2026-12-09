import type { Request, Response } from "express";
import { DriverStatus, UserRole } from "@prisma/client";

import { prisma } from "../../config/prisma";
import { ApiError } from "../../utils/ApiError";
import { assertBranchInOrg } from "../../utils/guards";

import { sendSuccess } from "../../utils/ApiResponse";
import { assertBranchAccessOrThrow, normalizeBranchAccess } from "../../utils/branchAccess";
import { createDriverShopCode, listShopDrivers, removeShopDriver } from "./driver-shop.service";
import { listAssignableDrivers } from "./drivers.service";

export async function listAssignableDriversController(req: Request, res: Response) {
  const query = req.query as { status?: DriverStatus; branchId?: string };
  // Audit 2026-12-09: `branchId` was never checked, so `?branchId=<another org's branch>&shopOnly=true`
  // listed that shop's own drivers (names + phones), and a branch-scoped manager could do the same
  // for sibling branches. And `status` let any shop manager page through every PENDING/REJECTED
  // applicant's name and phone platform-wide — only verified drivers are ever assignable.
  if (query.branchId) {
    await assertBranchInOrg(prisma, req.auth!.activeOrganizationId!, query.branchId);
    assertBranchAccessOrThrow(req.membership?.branchAccess, query.branchId);
  }
  if (query.status && query.status !== DriverStatus.VERIFIED && req.auth!.role !== UserRole.SUPER_ADMIN) {
    throw ApiError.forbidden("Only verified drivers can be listed here");
  }
  const data = await listAssignableDrivers(req.query as never, req.auth!.activeOrganizationId!);
  return sendSuccess(res, 200, "Drivers fetched successfully", data);
}

export async function createDriverShopCodeController(req: Request, res: Response) {
  assertBranchAccessOrThrow(req.membership?.branchAccess, req.body.branchId);
  const data = await createDriverShopCode(req.auth!.activeOrganizationId!, req.body.branchId, req.auth!.userId);
  return sendSuccess(res, 201, "Store code created", data);
}

export async function listShopDriversController(req: Request, res: Response) {
  const branchId = (req.query as { branchId?: string }).branchId;
  if (branchId) {
    assertBranchAccessOrThrow(req.membership?.branchAccess, branchId);
  }
  const normalized = req.membership ? normalizeBranchAccess(req.membership.branchAccess) : null;
  const branchIds = branchId ? [branchId] : normalized?.scope === "SELECTED" ? normalized.branchIds : undefined;
  const data = await listShopDrivers(req.auth!.activeOrganizationId!, branchIds);
  return sendSuccess(res, 200, "Shop drivers fetched successfully", data);
}

export async function removeShopDriverController(req: Request, res: Response) {
  const data = await removeShopDriver(req.auth!.activeOrganizationId!, req.params.driverId!, req.auth!.userId, (branchId) =>
    assertBranchAccessOrThrow(req.membership?.branchAccess, branchId),
  );
  return sendSuccess(res, 200, "Driver removed from your shop", data);
}
