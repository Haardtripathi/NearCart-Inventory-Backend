"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.driverAuthRouter = void 0;
const express_1 = require("express");
const rateLimit_middleware_1 = require("../../middlewares/rateLimit.middleware");
const validate_middleware_1 = require("../../middlewares/validate.middleware");
const asyncHandler_1 = require("../../utils/asyncHandler");
const driverAuth_middleware_1 = require("../../middlewares/driverAuth.middleware");
const validation_1 = require("../../utils/validation");
const driver_orders_controller_1 = require("../driver-orders/driver-orders.controller");
const auth_validation_1 = require("../auth/auth.validation");
const driver_auth_controller_1 = require("./driver-auth.controller");
const driver_auth_validation_1 = require("./driver-auth.validation");
exports.driverAuthRouter = (0, express_1.Router)();
exports.driverAuthRouter.post("/register", (0, validate_middleware_1.validateRequest)({ body: driver_auth_validation_1.registerDriverSchema }), (0, asyncHandler_1.asyncHandler)(driver_auth_controller_1.registerDriverController));
// A driver who waits for approval has no login yet, so this takes the sign-up's `verificationToken`:
// it is how "You're approved" reaches the phone.
exports.driverAuthRouter.post("/device-token", driverAuth_middleware_1.authenticateDriverForVerification, (0, validate_middleware_1.validateRequest)({ body: validation_1.deviceTokenSchema }), (0, asyncHandler_1.asyncHandler)(driver_orders_controller_1.registerDriverDeviceTokenController));
exports.driverAuthRouter.post("/login", rateLimit_middleware_1.loginRateLimiter, (0, validate_middleware_1.validateRequest)({ body: driver_auth_validation_1.loginDriverSchema }), (0, asyncHandler_1.asyncHandler)(driver_auth_controller_1.loginDriverController));
exports.driverAuthRouter.post("/refresh", (0, validate_middleware_1.validateRequest)({ body: driver_auth_validation_1.refreshDriverTokenSchema }), (0, asyncHandler_1.asyncHandler)(driver_auth_controller_1.refreshDriverTokenController));
exports.driverAuthRouter.post("/logout", (0, validate_middleware_1.validateRequest)({ body: driver_auth_validation_1.logoutDriverSchema }), (0, asyncHandler_1.asyncHandler)(driver_auth_controller_1.logoutDriverController));
exports.driverAuthRouter.post("/delete-account", driverAuth_middleware_1.authenticateDriver, (0, validate_middleware_1.validateRequest)({ body: driver_auth_validation_1.deleteDriverAccountSchema }), (0, asyncHandler_1.asyncHandler)(driver_auth_controller_1.deleteDriverAccountController));
exports.driverAuthRouter.post("/forgot-password", (0, validate_middleware_1.validateRequest)({ body: auth_validation_1.forgotPasswordSchema }), (0, asyncHandler_1.asyncHandler)(driver_auth_controller_1.forgotDriverPasswordController));
exports.driverAuthRouter.post("/reset-password-code", (0, validate_middleware_1.validateRequest)({ body: auth_validation_1.resetPasswordWithCodeSchema }), (0, asyncHandler_1.asyncHandler)(driver_auth_controller_1.resetDriverPasswordController));
// Email OTP verification — an ADDITIONAL trust signal alongside (not a replacement for) the
// admin manual-review gate above. Deliberately unauthenticated (identify the driver by `email` in
// the body, same as auth.route.ts's /auth/send-otp + /auth/verify-otp for `User`) since a
// PENDING_VERIFICATION driver has no token to authenticate with yet — see the design-decision
// comment on sendDriverEmailVerificationOtp in driver-auth.service.ts.
exports.driverAuthRouter.post("/otp/send", (0, validate_middleware_1.validateRequest)({ body: driver_auth_validation_1.sendDriverEmailOtpSchema }), (0, asyncHandler_1.asyncHandler)(driver_auth_controller_1.sendDriverEmailOtpController));
exports.driverAuthRouter.post("/otp/verify", (0, validate_middleware_1.validateRequest)({ body: driver_auth_validation_1.verifyDriverEmailOtpSchema }), (0, asyncHandler_1.asyncHandler)(driver_auth_controller_1.verifyDriverEmailOtpController));
