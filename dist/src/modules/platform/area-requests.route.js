"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.areaRequestsRouter = void 0;
const express_1 = require("express");
const nearcart_client_1 = require("../../services/nearcart-client");
const ApiResponse_1 = require("../../utils/ApiResponse");
const asyncHandler_1 = require("../../utils/asyncHandler");
exports.areaRequestsRouter = (0, express_1.Router)();
exports.areaRequestsRouter.get("/", (0, asyncHandler_1.asyncHandler)(async (_req, res) => (0, ApiResponse_1.sendSuccess)(res, 200, "Waiting areas fetched", await (0, nearcart_client_1.askNearCart)("/api/internal/area-requests"))));
