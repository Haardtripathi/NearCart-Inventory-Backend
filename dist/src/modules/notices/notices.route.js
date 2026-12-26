"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.platformNoticesRouter = exports.noticesRouter = void 0;
const client_1 = require("@prisma/client");
const express_1 = require("express");
const roles_1 = require("../../constants/roles");
const auth_middleware_1 = require("../../middlewares/auth.middleware");
const org_middleware_1 = require("../../middlewares/org.middleware");
const validate_middleware_1 = require("../../middlewares/validate.middleware");
const ApiResponse_1 = require("../../utils/ApiResponse");
const asyncHandler_1 = require("../../utils/asyncHandler");
const branchAccess_1 = require("../../utils/branchAccess");
const validation_1 = require("../../utils/validation");
const notices_service_1 = require("./notices.service");
const notices_validation_1 = require("./notices.validation");
/** For the people of a shop. */
exports.noticesRouter = (0, express_1.Router)();
exports.noticesRouter.get("/", auth_middleware_1.authenticate, org_middleware_1.requireOrganizationContext, (0, auth_middleware_1.requireRoles)(...roles_1.READ_WRITE_STAFF_ROLES), (0, asyncHandler_1.asyncHandler)(async (req, res) => {
    const branches = (0, branchAccess_1.resolveBranchFilter)(req.membership?.branchAccess);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Notices fetched", {
        items: await (0, notices_service_1.noticesForShop)(req.auth.activeOrganizationId, branches === undefined ? undefined : [branches].flat()),
    });
}));
/** For NearCart's admins. */
exports.platformNoticesRouter = (0, express_1.Router)();
exports.platformNoticesRouter.use(auth_middleware_1.authenticate, (0, auth_middleware_1.requireRoles)(client_1.UserRole.SUPER_ADMIN));
exports.platformNoticesRouter.get("/", (0, asyncHandler_1.asyncHandler)(async (_req, res) => (0, ApiResponse_1.sendSuccess)(res, 200, "Notices fetched", await (0, notices_service_1.listNotices)())));
exports.platformNoticesRouter.get("/places", (0, validate_middleware_1.validateRequest)({ query: notices_validation_1.noticePlacesQuerySchema }), (0, asyncHandler_1.asyncHandler)(async (req, res) => (0, ApiResponse_1.sendSuccess)(res, 200, "Places fetched", { items: await (0, notices_service_1.listNoticePlaces)(String(req.query.search ?? "")) })));
exports.platformNoticesRouter.post("/", (0, validate_middleware_1.validateRequest)({ body: notices_validation_1.createNoticeSchema }), (0, asyncHandler_1.asyncHandler)(async (req, res) => (0, ApiResponse_1.sendSuccess)(res, 201, "Notice sent", await (0, notices_service_1.createNotice)(req.auth.userId, req.body))));
exports.platformNoticesRouter.post("/:id/end", (0, validate_middleware_1.validateRequest)({ params: validation_1.idParamSchema }), (0, asyncHandler_1.asyncHandler)(async (req, res) => (0, ApiResponse_1.sendSuccess)(res, 200, "Notice ended", await (0, notices_service_1.endNotice)(req.params.id))));
