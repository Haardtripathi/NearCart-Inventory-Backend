import { Router } from "express";

import { env } from "../../config/env";
import { appUpdate } from "../../utils/app-version";
import { sendSuccess } from "../../utils/ApiResponse";
import { authenticate } from "../../middlewares/auth.middleware";
import { fetchNearCartPage } from "../../services/nearcart-client";
import { asyncHandler } from "../../utils/asyncHandler";
import { getLocalizationContextController, getSupportedLanguagesController } from "./meta.controller";

export const metaRouter = Router();

metaRouter.get("/app-version", (req, res) => {
  const app = req.query.app === "driver" ? "DRIVER" : "PARTNER";
  return sendSuccess(res, 200, "App version checked", appUpdate(String(req.query.version ?? ""), {
    minVersion: env[`${app}_APP_MIN_VERSION`],
    latestVersion: env[`${app}_APP_LATEST_VERSION`],
    url: env[`${app}_APP_URL`],
  }));
});
// The texts live in NearCart; the shop and driver apps only know this server.
metaRouter.get("/legal/:page(privacy|terms)", asyncHandler(async (req, res) => {
  res.type("html").send(await fetchNearCartPage(req.params.page === "terms" ? "terms" : "privacy"));
}));
metaRouter.get("/languages", asyncHandler(getSupportedLanguagesController));
metaRouter.get("/localization-context", authenticate, asyncHandler(getLocalizationContextController));
