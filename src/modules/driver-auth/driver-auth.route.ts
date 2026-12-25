import { Router } from "express";

import { loginRateLimiter } from "../../middlewares/rateLimit.middleware";
import { validateRequest } from "../../middlewares/validate.middleware";
import { asyncHandler } from "../../utils/asyncHandler";
import { authenticateDriver, authenticateDriverForVerification } from "../../middlewares/driverAuth.middleware";
import { deviceTokenSchema } from "../../utils/validation";
import { registerDriverDeviceTokenController } from "../driver-orders/driver-orders.controller";
import { forgotPasswordSchema, resetPasswordWithCodeSchema } from "../auth/auth.validation";
import {
  deleteDriverAccountController,
  forgotDriverPasswordController,
  loginDriverController,
  logoutDriverController,
  refreshDriverTokenController,
  registerDriverController,
  resetDriverPasswordController,
  sendDriverEmailOtpController,
  verifyDriverEmailOtpController,
} from "./driver-auth.controller";
import {
  deleteDriverAccountSchema,
  loginDriverSchema,
  logoutDriverSchema,
  refreshDriverTokenSchema,
  registerDriverSchema,
  sendDriverEmailOtpSchema,
  verifyDriverEmailOtpSchema,
} from "./driver-auth.validation";

export const driverAuthRouter = Router();

driverAuthRouter.post(
  "/register",
  validateRequest({ body: registerDriverSchema }),
  asyncHandler(registerDriverController),
);
// A driver who waits for approval has no login yet, so this takes the sign-up's `verificationToken`:
// it is how "You're approved" reaches the phone.
driverAuthRouter.post(
  "/device-token",
  authenticateDriverForVerification,
  validateRequest({ body: deviceTokenSchema }),
  asyncHandler(registerDriverDeviceTokenController),
);
driverAuthRouter.post("/login", loginRateLimiter, validateRequest({ body: loginDriverSchema }), asyncHandler(loginDriverController));
driverAuthRouter.post(
  "/refresh",
  validateRequest({ body: refreshDriverTokenSchema }),
  asyncHandler(refreshDriverTokenController),
);
driverAuthRouter.post(
  "/logout",
  validateRequest({ body: logoutDriverSchema }),
  asyncHandler(logoutDriverController),
);
driverAuthRouter.post(
  "/delete-account",
  authenticateDriver,
  validateRequest({ body: deleteDriverAccountSchema }),
  asyncHandler(deleteDriverAccountController),
);
driverAuthRouter.post(
  "/forgot-password",
  validateRequest({ body: forgotPasswordSchema }),
  asyncHandler(forgotDriverPasswordController),
);
driverAuthRouter.post(
  "/reset-password-code",
  validateRequest({ body: resetPasswordWithCodeSchema }),
  asyncHandler(resetDriverPasswordController),
);
// Email OTP verification — an ADDITIONAL trust signal alongside (not a replacement for) the
// admin manual-review gate above. Deliberately unauthenticated (identify the driver by `email` in
// the body, same as auth.route.ts's /auth/send-otp + /auth/verify-otp for `User`) since a
// PENDING_VERIFICATION driver has no token to authenticate with yet — see the design-decision
// comment on sendDriverEmailVerificationOtp in driver-auth.service.ts.
driverAuthRouter.post(
  "/otp/send",
  validateRequest({ body: sendDriverEmailOtpSchema }),
  asyncHandler(sendDriverEmailOtpController),
);
driverAuthRouter.post(
  "/otp/verify",
  validateRequest({ body: verifyDriverEmailOtpSchema }),
  asyncHandler(verifyDriverEmailOtpController),
);
