"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.registerDriverController = registerDriverController;
exports.loginDriverController = loginDriverController;
exports.refreshDriverTokenController = refreshDriverTokenController;
exports.deleteDriverAccountController = deleteDriverAccountController;
exports.logoutDriverController = logoutDriverController;
exports.sendDriverEmailOtpController = sendDriverEmailOtpController;
exports.forgotDriverPasswordController = forgotDriverPasswordController;
exports.resetDriverPasswordController = resetDriverPasswordController;
exports.verifyDriverEmailOtpController = verifyDriverEmailOtpController;
const ApiResponse_1 = require("../../utils/ApiResponse");
const driver_account_deletion_service_1 = require("./driver-account-deletion.service");
const driver_auth_service_1 = require("./driver-auth.service");
/**
 * Deliberately NOT using sendSuccess()'s `{success,message,data}` envelope here — the driver API
 * contract in PHASE1_REQUIREMENTS.md locks these two responses to flat top-level shapes
 * (`{ driver }` / `{ token, driver }` / `{ error: { code, message } }`) since the driver mobile
 * app is built against that exact contract. Every other driver/platform/org endpoint in this
 * backend uses the normal envelope.
 */
async function registerDriverController(req, res) {
    // `verificationToken` is additive to the locked `{ driver }` shape (see this file's top
    // comment) — see driver-auth.service.ts's registerDriver: it's what lets a freshly-registered,
    // still-PENDING_VERIFICATION driver submit vehicle/license evidence before a SUPER_ADMIN
    // approves them, since login won't issue a real session until then.
    const { driver, verificationToken, shop } = await (0, driver_auth_service_1.registerDriver)(req.body);
    return res.status(201).json({ driver, verificationToken, shop });
}
async function loginDriverController(req, res) {
    try {
        const data = await (0, driver_auth_service_1.loginDriver)(req.body);
        return res.status(200).json(data);
    }
    catch (error) {
        if (error instanceof driver_auth_service_1.DriverStatusError) {
            // `verificationToken` (only ever set for DRIVER_NOT_VERIFIED, see DriverStatusError's own
            // doc comment) is additive to the locked `{ error: {code,message} }` shape — an older client
            // that doesn't know this field exists just ignores it, same "login rejected" UX as before.
            return res.status(403).json({
                error: { code: error.code, message: error.message },
                ...(error.verificationToken ? { verificationToken: error.verificationToken, waiting: error.waiting } : {}),
            });
        }
        throw error;
    }
}
async function refreshDriverTokenController(req, res) {
    try {
        const data = await (0, driver_auth_service_1.refreshDriverSession)(req.body.refreshToken);
        return res.status(200).json(data);
    }
    catch (error) {
        if (error instanceof driver_auth_service_1.DriverStatusError) {
            return res.status(403).json({ error: { code: error.code, message: error.message } });
        }
        throw error;
    }
}
async function deleteDriverAccountController(req, res) {
    await (0, driver_account_deletion_service_1.deleteDriverAccount)(req.driverAuth.driverId, req.body.password);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Your account is deleted", { deleted: true });
}
async function logoutDriverController(req, res) {
    await (0, driver_auth_service_1.logoutDriver)(req.body.refreshToken, req.body.expoPushToken);
    return res.status(200).json({ success: true });
}
/**
 * These two OTP endpoints are NOT part of PHASE1_REQUIREMENTS.md's locked flat-shape driver
 * contract (that only covers register/login/refresh/logout) — they're new, so they use this
 * backend's normal `sendSuccess()` `{success,message,data}` envelope, same as the equivalent
 * `User` endpoints (auth.controller.ts's sendEmailOtpController/verifyEmailOtpController).
 */
async function sendDriverEmailOtpController(req, res) {
    const data = await (0, driver_auth_service_1.sendDriverEmailVerificationOtp)(req.body);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "If this email exists, a verification code has been sent", data);
}
async function forgotDriverPasswordController(req, res) {
    const data = await (0, driver_auth_service_1.requestDriverPasswordCode)(req.body);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "If this email has an account, a code is on its way", data);
}
async function resetDriverPasswordController(req, res) {
    const data = await (0, driver_auth_service_1.resetDriverPasswordWithCode)(req.body);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Password changed", data);
}
async function verifyDriverEmailOtpController(req, res) {
    const data = await (0, driver_auth_service_1.verifyDriverEmailVerificationOtp)(req.body);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Email verified successfully", data);
}
