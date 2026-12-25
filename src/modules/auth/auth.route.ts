import { Router } from "express";

import { authenticate } from "../../middlewares/auth.middleware";
import { loginRateLimiter } from "../../middlewares/rateLimit.middleware";
import { validateRequest } from "../../middlewares/validate.middleware";
import { sendSuccess } from "../../utils/ApiResponse";
import { asyncHandler } from "../../utils/asyncHandler";
import {
  bootstrapSuperAdminController,
  changePasswordController,
  completeAccountSetupController,
  deleteMyAccountController,
  loginController,
  logoutController,
  meController,
  previewAccountDeletionController,
  registerOrganizationOwnerController,
  forgotPasswordController,
  resetPasswordController,
  resetPasswordWithCodeController,
  sendEmailOtpController,
  updateMyPreferencesController,
  verifyEmailOtpController,
} from "./auth.controller";
import {
  bootstrapSuperAdminSchema,
  changePasswordSchema,
  completeAccountSetupSchema,
  deleteMyAccountSchema,
  loginSchema,
  registerOrganizationOwnerSchema,
  forgotPasswordSchema,
  resetPasswordSchema,
  resetPasswordWithCodeSchema,
  finishEmailChangeSchema,
  sendEmailOtpSchema,
  startEmailChangeSchema,
  updateMyPreferencesSchema,
  verifyEmailOtpSchema,
} from "./auth.validation";
import { finishEmailChange, startEmailChange } from "./email-change.service";

export const authRouter = Router();

authRouter.post(
  "/bootstrap-super-admin",
  validateRequest({ body: bootstrapSuperAdminSchema }),
  asyncHandler(bootstrapSuperAdminController),
);
authRouter.post("/login", loginRateLimiter, validateRequest({ body: loginSchema }), asyncHandler(loginController));
authRouter.post(
  "/register-organization-owner",
  validateRequest({ body: registerOrganizationOwnerSchema }),
  asyncHandler(registerOrganizationOwnerController),
);
authRouter.post(
  "/complete-account-setup",
  validateRequest({ body: completeAccountSetupSchema }),
  asyncHandler(completeAccountSetupController),
);
authRouter.post("/reset-password", validateRequest({ body: resetPasswordSchema }), asyncHandler(resetPasswordController));
// "Forgot password?" in the Partner app and the shop website. (/reset-password above is the link an
// admin makes for a staff member.)
authRouter.post("/forgot-password", validateRequest({ body: forgotPasswordSchema }), asyncHandler(forgotPasswordController));
authRouter.post("/reset-password-code", validateRequest({ body: resetPasswordWithCodeSchema }), asyncHandler(resetPasswordWithCodeController));
authRouter.post("/send-otp", validateRequest({ body: sendEmailOtpSchema }), asyncHandler(sendEmailOtpController));
authRouter.post("/verify-otp", validateRequest({ body: verifyEmailOtpSchema }), asyncHandler(verifyEmailOtpController));
authRouter.post("/logout", authenticate, asyncHandler(logoutController));
authRouter.get("/me", authenticate, asyncHandler(meController));
authRouter.get("/delete-account", authenticate, asyncHandler(previewAccountDeletionController));
authRouter.post("/delete-account", authenticate, validateRequest({ body: deleteMyAccountSchema }), asyncHandler(deleteMyAccountController));
authRouter.post(
  "/change-email",
  authenticate,
  validateRequest({ body: startEmailChangeSchema }),
  asyncHandler(async (req, res) => sendSuccess(res, 200, "Code sent", await startEmailChange({ kind: "User", id: req.auth!.userId }, req.body))),
);
authRouter.post(
  "/change-email/confirm",
  authenticate,
  validateRequest({ body: finishEmailChangeSchema }),
  asyncHandler(async (req, res) => sendSuccess(res, 200, "Email changed", await finishEmailChange({ kind: "User", id: req.auth!.userId }, req.body))),
);
authRouter.patch(
  "/me/preferences",
  authenticate,
  validateRequest({ body: updateMyPreferencesSchema }),
  asyncHandler(updateMyPreferencesController),
);
authRouter.post(
  "/change-password",
  authenticate,
  validateRequest({ body: changePasswordSchema }),
  asyncHandler(changePasswordController),
);
