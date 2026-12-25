import { Router } from "express";

import { askNearCart } from "../../services/nearcart-client";
import { sendSuccess } from "../../utils/ApiResponse";
import { asyncHandler } from "../../utils/asyncHandler";

/** NearCart admins only: where customers wait for the first shop. How many, never who. */
export interface WaitingArea {
  area: string | null;
  latitude: number;
  longitude: number;
  customers: number;
  lastAskedAt: string;
}

export const areaRequestsRouter = Router();

areaRequestsRouter.get(
  "/",
  asyncHandler(async (_req, res) =>
    sendSuccess(res, 200, "Waiting areas fetched", await askNearCart<{ customers: number; items: WaitingArea[] }>("/api/internal/area-requests")),
  ),
);
