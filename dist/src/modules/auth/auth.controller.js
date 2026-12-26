"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.bootstrapSuperAdminController = bootstrapSuperAdminController;
exports.loginController = loginController;
exports.registerOrganizationOwnerController = registerOrganizationOwnerController;
exports.completeAccountSetupController = completeAccountSetupController;
exports.resetPasswordController = resetPasswordController;
exports.previewAccountDeletionController = previewAccountDeletionController;
exports.deleteMyAccountController = deleteMyAccountController;
exports.changePasswordController = changePasswordController;
exports.forgotPasswordController = forgotPasswordController;
exports.resetPasswordWithCodeController = resetPasswordWithCodeController;
exports.updateMyPreferencesController = updateMyPreferencesController;
exports.sendEmailOtpController = sendEmailOtpController;
exports.verifyEmailOtpController = verifyEmailOtpController;
exports.logoutController = logoutController;
exports.meController = meController;
const ApiResponse_1 = require("../../utils/ApiResponse");
const jwt_1 = require("../../utils/jwt");
const localization_1 = require("../../utils/localization");
const request_1 = require("../../utils/request");
const account_deletion_service_1 = require("./account-deletion.service");
const tokenBlacklist_1 = require("../../utils/tokenBlacklist");
const auth_service_1 = require("./auth.service");
async function bootstrapSuperAdminController(req, res) {
    const user = await (0, auth_service_1.bootstrapSuperAdmin)(req.body, (0, request_1.getRequestMeta)(req));
    return (0, ApiResponse_1.sendSuccess)(res, 201, "Super admin bootstrapped successfully", user);
}
async function loginController(req, res) {
    const localeContext = await (0, localization_1.resolveLocaleContext)(req);
    const data = await (0, auth_service_1.login)(req.body, (0, request_1.getRequestMeta)(req), localeContext);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Login successful", data);
}
async function registerOrganizationOwnerController(req, res) {
    const localeContext = await (0, localization_1.resolveLocaleContext)(req);
    const data = await (0, auth_service_1.registerOrganizationOwner)(req.body, (0, request_1.getRequestMeta)(req), localeContext);
    // No session token in `data` — see registerOrganizationOwner in auth.service.ts. The client
    // must verify the email (POST /auth/send-otp + /auth/verify-otp, already sent one) and then
    // call /auth/login to obtain a working session.
    return (0, ApiResponse_1.sendSuccess)(res, 201, "Account created. Verify your email to finish setting up your workspace.", data);
}
async function completeAccountSetupController(req, res) {
    const localeContext = await (0, localization_1.resolveLocaleContext)(req);
    const data = await (0, auth_service_1.completeAccountSetup)(req.body, (0, request_1.getRequestMeta)(req), localeContext);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Account setup completed successfully", data);
}
async function resetPasswordController(req, res) {
    const localeContext = await (0, localization_1.resolveLocaleContext)(req);
    const data = await (0, auth_service_1.resetPasswordWithToken)(req.body, (0, request_1.getRequestMeta)(req), localeContext);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Password reset successfully", data);
}
/** GET: which shops close with this account. POST: do it. */
async function previewAccountDeletionController(req, res) {
    return (0, ApiResponse_1.sendSuccess)(res, 200, "What happens when you delete your account", await (0, account_deletion_service_1.previewAccountDeletion)(req.auth.userId));
}
async function deleteMyAccountController(req, res) {
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Your account is deleted", await (0, account_deletion_service_1.deleteUserAccount)(req.auth.userId, req.body.password));
}
async function changePasswordController(req, res) {
    const data = await (0, auth_service_1.changePassword)(req.auth.userId, req.body);
    // Every login from before ends now; this device goes on with a new one.
    const { userId, activeOrganizationId, role } = req.auth;
    res.setHeader("Cache-Control", "no-store");
    res.setHeader(jwt_1.RENEWED_TOKEN_HEADER, (0, jwt_1.signAuthToken)({ userId, activeOrganizationId, role }));
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Password changed successfully", data);
}
async function forgotPasswordController(req, res) {
    const data = await (0, auth_service_1.requestPasswordCode)(req.body);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "If this email has an account, a code is on its way", data);
}
async function resetPasswordWithCodeController(req, res) {
    const data = await (0, auth_service_1.resetPasswordWithCode)(req.body, (0, request_1.getRequestMeta)(req));
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Password changed", data);
}
async function updateMyPreferencesController(req, res) {
    const data = await (0, auth_service_1.updateMyPreferences)(req.auth.userId, req.body);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Preferences updated successfully", data);
}
async function sendEmailOtpController(req, res) {
    const data = await (0, auth_service_1.sendEmailVerificationOtp)(req.body);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "If this email exists, a verification code has been sent", data);
}
async function verifyEmailOtpController(req, res) {
    const data = await (0, auth_service_1.verifyEmailVerificationOtp)(req.body);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Email verified successfully", data);
}
/**
 * Was a literal no-op (204, nothing else) before this fix — the same access token kept working
 * immediately after "logout" since nothing server-side was tracking issued tokens at all. Now
 * revokes this specific token by jti for its remaining lifetime; see utils/tokenBlacklist.ts.
 */
async function logoutController(req, res) {
    const remainingTtlSeconds = req.auth.tokenExpiresAt - Math.floor(Date.now() / 1000);
    await (0, tokenBlacklist_1.blacklistToken)(req.auth.tokenJti, remainingTtlSeconds);
    res.status(204).send();
}
async function meController(req, res) {
    const localeContext = await (0, localization_1.resolveLocaleContext)(req);
    const requestedOrganizationId = typeof req.headers["x-organization-id"] === "string" ? req.headers["x-organization-id"] : req.auth.activeOrganizationId;
    const data = await (0, auth_service_1.getMe)(req.auth.userId, requestedOrganizationId, req.auth.role, localeContext);
    return (0, ApiResponse_1.sendSuccess)(res, 200, "Authenticated user fetched successfully", data);
}
