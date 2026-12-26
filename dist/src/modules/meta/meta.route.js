"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.metaRouter = void 0;
const express_1 = require("express");
const env_1 = require("../../config/env");
const app_version_1 = require("../../utils/app-version");
const ApiResponse_1 = require("../../utils/ApiResponse");
const auth_middleware_1 = require("../../middlewares/auth.middleware");
const nearcart_client_1 = require("../../services/nearcart-client");
const asyncHandler_1 = require("../../utils/asyncHandler");
const meta_controller_1 = require("./meta.controller");
exports.metaRouter = (0, express_1.Router)();
exports.metaRouter.get("/app-version", (req, res) => {
    const app = req.query.app === "driver" ? "DRIVER" : "PARTNER";
    return (0, ApiResponse_1.sendSuccess)(res, 200, "App version checked", (0, app_version_1.appUpdate)(String(req.query.version ?? ""), {
        minVersion: env_1.env[`${app}_APP_MIN_VERSION`],
        latestVersion: env_1.env[`${app}_APP_LATEST_VERSION`],
        url: env_1.env[`${app}_APP_URL`],
    }));
});
// The texts live in NearCart; the shop and driver apps only know this server.
exports.metaRouter.get("/legal/:page(privacy|terms)", (0, asyncHandler_1.asyncHandler)(async (req, res) => {
    res.type("html").send(await (0, nearcart_client_1.fetchNearCartPage)(req.params.page === "terms" ? "terms" : "privacy"));
}));
exports.metaRouter.get("/languages", (0, asyncHandler_1.asyncHandler)(meta_controller_1.getSupportedLanguagesController));
exports.metaRouter.get("/localization-context", auth_middleware_1.authenticate, (0, asyncHandler_1.asyncHandler)(meta_controller_1.getLocalizationContextController));
