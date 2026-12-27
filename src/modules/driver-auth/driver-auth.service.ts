import { AuditAction, DriverStatus, Prisma } from "@prisma/client";
import bcrypt from "bcrypt";

import { env } from "../../config/env";
import { prisma } from "../../config/prisma";
import { ApiError } from "../../utils/ApiError";
import { signDriverAuthToken, signDriverVerificationPendingToken } from "../../utils/driverJwt";
import {
  createDriverRefreshSession,
  revokeDriverRefreshSession,
  rotateDriverRefreshSession,
} from "../../utils/driverRefreshToken";
import { renderOtpEmail, sendMail } from "../../utils/mailer";
import { sendOtp, sendPasswordCode, verifyOtp } from "../../utils/otp";
import { accountPhoneVariants, toAccountPhone } from "../../utils/phone";
import { isUniqueConstraintError } from "../../utils/prismaErrors";
import { keepOnlyDeviceToken, removeDeviceToken } from "../../services/device-tokens.service";
import { tellAdminsAboutWaitingDriver, tellOtherPhones } from "../../services/driver-notices.service";
import { createAuditLog } from "../audit/audit.service";
import { hasAllPapers, isPedalCycle, NO_PLATE } from "../driver-verification/licence-validity";
import { redeemDriverShopCode } from "../drivers/driver-shop.service";

interface RegisterDriverInput {
  fullName: string;
  phone: string;
  email?: string;
  password: string;
  vehicleType: string;
  vehicleNumber: string;
  storeCode?: string;
}

interface LoginDriverInput {
  phone?: string;
  email?: string;
  password: string;
}

/**
 * Thrown when a driver's credentials are correct but their account status blocks login. The
 * driver-auth controller catches this and responds with the exact `403 { error: { code, message
 * } }` shape locked in PHASE1_REQUIREMENTS.md's driver API contract — distinct from this
 * backend's normal `{success,message,errors}` ApiError envelope, since the driver app is built
 * against that literal shape.
 */
export class DriverStatusError extends Error {
  code: "DRIVER_NOT_VERIFIED" | "DRIVER_SUSPENDED";
  // Only ever set alongside DRIVER_NOT_VERIFIED — see loginDriver below. Lets a driver who is
  // still PENDING_VERIFICATION (including one who registered before this token existed) obtain a
  // fresh evidence-submission token from the same login call the app already makes, without a new
  // endpoint. Additive on the existing locked `{error:{code,message}}` contract (see
  // driver-auth.controller.ts) — an older client that doesn't know this field exists just ignores
  // it, same login-rejected UX as before.
  verificationToken?: string;
  /** For the "waiting" screen: what the admin asked to fix, and what is still missing. */
  waiting?: { fullName: string; vehicleType: string; reviewNote: string | null; documentsOnFile: boolean };

  constructor(code: "DRIVER_NOT_VERIFIED" | "DRIVER_SUSPENDED", message: string, verificationToken?: string, waiting?: DriverStatusError["waiting"]) {
    super(message);
    this.code = code;
    this.verificationToken = verificationToken;
    this.waiting = waiting;
  }
}

/** The clients know two codes; a refused sign-up is told apart by its words. */
function lockedOut(driver: { status: DriverStatus; reviewNote: string | null }): DriverStatusError | null {
  if (driver.status === DriverStatus.REJECTED) {
    return new DriverStatusError("DRIVER_SUSPENDED", `NearCart didn't approve your sign-up.${driver.reviewNote ? ` Reason: ${driver.reviewNote}` : ""}`);
  }
  if (driver.status === DriverStatus.SUSPENDED) {
    return new DriverStatusError("DRIVER_SUSPENDED", `Your driver account has been suspended.${driver.reviewNote ? ` Reason: ${driver.reviewNote}` : ""}`);
  }
  return null;
}

function normalizeEmail(email?: string) {
  return email ? email.trim().toLowerCase() : undefined;
}

export function serializeDriver(driver: {
  id: string;
  fullName: string;
  phone: string;
  email: string | null;
  vehicleType: string;
  vehicleNumber: string;
  status: DriverStatus;
  emailVerified: boolean;
  isAvailableForAssignment: boolean;
}) {
  return {
    id: driver.id,
    fullName: driver.fullName,
    phone: driver.phone,
    email: driver.email,
    vehicleType: driver.vehicleType,
    vehicleNumber: driver.vehicleNumber,
    status: driver.status,
    emailVerified: driver.emailVerified,
    // Round 3: the driver app's Home screen used to always initialize its online/offline toggle
    // to `false` on every app launch regardless of the real PATCH /driver/availability state left
    // over from the previous session — a driver who force-quit the app while online looked
    // "offline" in their own UI (while still actually matchable server-side) until they manually
    // toggled it. Included here (login/refresh/register responses) so the client can initialize
    // from the real value instead of guessing.
    isAvailableForAssignment: driver.isAvailableForAssignment,
  };
}

export async function registerDriver(input: RegisterDriverInput) {
  const phone = toAccountPhone(input.phone) ?? input.phone.trim();
  const email = normalizeEmail(input.email);

  const existingByPhone = await prisma.driver.findFirst({
    where: { phone: { in: accountPhoneVariants(phone) } },
    select: { id: true },
  });

  if (existingByPhone) {
    throw ApiError.conflict("A driver account with this phone number already exists");
  }

  if (email) {
    const existingByEmail = await prisma.driver.findUnique({
      where: { email },
      select: { id: true },
    });

    if (existingByEmail) {
      throw ApiError.conflict("A driver account with this email already exists");
    }
  }

  const passwordHash = await bcrypt.hash(input.password, 12);

  let driver;
  let shop: { branchName: string; shopName: string } | null = null;

  try {
    // One transaction so a bad/expired store code rejects the whole signup instead of leaving an
    // account that silently isn't linked to the shop the driver thinks they joined.
    driver = await prisma.$transaction(
      async (tx) => {
        const created = await tx.driver.create({
          data: {
            fullName: input.fullName.trim(),
            phone,
            email: email ?? null,
            passwordHash,
            vehicleType: input.vehicleType.trim(),
            vehicleNumber: isPedalCycle(input.vehicleType) ? NO_PLATE : input.vehicleNumber.trim(),
            status: DriverStatus.PENDING_VERIFICATION,
          },
        });

        if (input.storeCode) {
          const redeemed = await redeemDriverShopCode(tx, created.id, input.storeCode);
          shop = { branchName: redeemed.branch.name, shopName: redeemed.branch.organization.name };
        }

        return created;
      },
      { maxWait: 10_000, timeout: 30_000 },
    );
  } catch (error) {
    // Narrow race: two concurrent registrations for the same phone/email both pass the
    // findUnique checks above before either commits. The @unique DB constraints already prevent
    // duplicate rows either way — this just turns the resulting unique-constraint violation into
    // the same friendly conflict response the pre-check above gives, instead of a raw 500. See
    // utils/prismaErrors.ts — can't compare `error.code === "P2002"` directly under this adapter.
    if (isUniqueConstraintError(error)) {
      throw ApiError.conflict("A driver account with this phone number or email already exists");
    }

    throw error;
  }

  await createAuditLog(prisma, {
    action: AuditAction.DRIVER_REGISTER,
    entityType: "Driver",
    entityId: driver.id,
    after: serializeDriver(driver),
  });

  void tellAdminsAboutWaitingDriver(driver, (shop as { shopName: string } | null)?.shopName ?? null);

  // See driverJwt.ts's signDriverVerificationPendingToken doc comment: a freshly-registered driver
  // is PENDING_VERIFICATION and `loginDriver` won't issue a real session until a SUPER_ADMIN
  // approves them, so without this they'd have no way to reach the vehicle-photo/license
  // evidence-submission endpoints at all. Returned alongside `driver`, additive to this
  // endpoint's existing response shape.
  const verificationToken = signDriverVerificationPendingToken({ driverId: driver.id });

  return { driver: serializeDriver(driver), verificationToken, shop };
}

export async function loginDriver(input: LoginDriverInput) {
  const email = normalizeEmail(input.email);

  const driver = await prisma.driver.findFirst({
    where: input.phone ? { phone: { in: accountPhoneVariants(input.phone) } } : { email },
  });

  if (!driver) {
    throw ApiError.unauthorized("Invalid phone/email or password");
  }

  const passwordMatches = await bcrypt.compare(input.password, driver.passwordHash);

  if (!passwordMatches) {
    throw ApiError.unauthorized("Invalid phone/email or password");
  }

  const locked = lockedOut(driver);
  if (locked) throw locked;

  if (driver.status !== DriverStatus.VERIFIED) {
    // Reissue a fresh evidence-submission token on every pending login attempt (cheap — just a
    // JWT sign, no DB write) rather than only at registration: covers a driver who registered
    // before this token existed, or whose earlier one expired/was lost, without needing a new
    // endpoint. Gated behind the bcrypt password check above, so this isn't a new enumeration
    // surface — only the actual account owner can pull a token this way.
    const verificationToken = signDriverVerificationPendingToken({ driverId: driver.id });

    const reviewNote = driver.reviewAskedAt && !driver.reviewAnsweredAt ? driver.reviewNote : null;
    throw new DriverStatusError(
      "DRIVER_NOT_VERIFIED",
      reviewNote
        ? `NearCart asks you to fix this: ${reviewNote}`
        : "Your driver account is still pending verification. We'll notify you once it's approved.",
      verificationToken,
      { fullName: driver.fullName, vehicleType: driver.vehicleType, reviewNote, documentsOnFile: hasAllPapers(driver) },
    );
  }

  // One phone at a time: with two, offers ring on both and the driver seems to jump between them.
  const otherPhones = await prisma.deviceToken.findMany({ where: { ownerType: "DRIVER", ownerId: driver.id }, select: { expoPushToken: true } });
  await prisma.$transaction([
    prisma.driver.update({ where: { id: driver.id }, data: { loginsValidFrom: new Date() } }),
    prisma.driverRefreshToken.deleteMany({ where: { driverId: driver.id } }),
    prisma.deviceToken.deleteMany({ where: { ownerType: "DRIVER", ownerId: driver.id } }),
  ]);
  // On the very first login the only phone known is this one, from the sign-up.
  if (driver.loginsValidFrom) tellOtherPhones(otherPhones.map((phone) => phone.expoPushToken));
  const token = signDriverAuthToken({ driverId: driver.id });
  const refreshToken = await createDriverRefreshSession(driver.id);

  return {
    token,
    refreshToken,
    driver: serializeDriver(driver),
  };
}

/**
 * Exchanges a valid (unexpired, unrevoked) refresh token for a new access token, rotating the
 * refresh token in the same call (old one revoked, new one issued) — same pattern as NearCart's
 * mobile refresh flow. Re-checks the driver's current status on every refresh (not just at
 * login), so a driver suspended after logging in loses access on their very next silent refresh,
 * not just their next login.
 */
export async function refreshDriverSession(rawRefreshToken: string) {
  const { driverId, refreshToken } = await rotateDriverRefreshSession(rawRefreshToken);

  const driver = await prisma.driver.findUnique({ where: { id: driverId } });

  if (!driver) {
    throw ApiError.unauthorized("Driver account not found");
  }

  const locked = lockedOut(driver);
  if (locked) throw locked;

  if (driver.status !== DriverStatus.VERIFIED) {
    throw new DriverStatusError(
      "DRIVER_NOT_VERIFIED",
      "Your driver account is still pending verification. We'll notify you once it's approved.",
    );
  }

  const token = signDriverAuthToken({ driverId: driver.id });

  return {
    token,
    refreshToken,
    driver: serializeDriver(driver),
  };
}

/** Revokes a single refresh session (logout). Access tokens are short-lived (1d default) and not
 * separately blocklisted — same tradeoff NearCart's own refresh design already accepts. */
export async function logoutDriver(rawRefreshToken: string, expoPushToken?: string) {
  const driverId = await revokeDriverRefreshSession(rawRefreshToken);

  // Same as the Partner app's DELETE /users/device-token on sign-out: without it a signed-out
  // phone kept receiving this driver's pushes. Scoped to this driver's own row only.
  if (driverId && expoPushToken) {
    await removeDeviceToken("DRIVER", driverId, expoPushToken);
  }

  // A driver who logs out while toggled online used to stay matchable: the next order could be
  // assigned to a phone nobody was signed in on, and sat there until the watchdog timed it out.
  if (driverId) {
    await prisma.driver.update({ where: { id: driverId }, data: { isAvailableForAssignment: false } });
  }
}

const DRIVER_EMAIL_VERIFY_OTP_PURPOSE = "driver-email-verify";

/**
 * Email OTP verification for a `Driver` — an ADDITIONAL trust signal layered on top of (not a
 * replacement for) the admin manual-review gate: a driver can complete this while `status` is
 * still PENDING_VERIFICATION, and login stays blocked by `loginDriver`'s status check regardless
 * of `emailVerified`. Mirrors modules/auth/auth.service.ts's sendEmailVerificationOtp /
 * verifyEmailVerificationOtp for `User` almost exactly (same `issueOtp`/`verifyOtp` Redis-backed
 * helpers, same renderOtpEmail template, same anti-enumeration "respond the same either way"
 * behavior) — reusing that existing OTP infra rather than building a second one.
 *
 * DESIGN DECISION — no bearer token / driver-auth middleware guards these two endpoints. A
 * PENDING_VERIFICATION driver has no way to authenticate at all today: registerDriver() issues no
 * token (by design — see driver-auth.controller.ts), and authenticateDriver's middleware rejects
 * anything but a VERIFIED driver's JWT even if one existed. Rather than inventing a new
 * limited-scope "pre-verification" JWT type (extra token type to secure, extra surface on
 * driverJwt.ts, extra thing for the mobile app to store safely) purely to gate two endpoints whose
 * real security boundary is "does this person control the inbox at `email`" — which the mailed
 * OTP code itself already proves — this instead mirrors the *existing, already-shipped* pattern
 * for org-staff Users one module over (auth.route.ts's POST /auth/send-otp and /auth/verify-otp,
 * also unauthenticated, also identify the subject by `email` in the body). Same tradeoff already
 * accepted elsewhere in this codebase, applied consistently to Driver instead of introducing a
 * second, different auth pattern for what is functionally the same problem.
 */
export async function sendDriverEmailVerificationOtp(input: { email: string }) {
  const email = normalizeEmail(input.email);

  if (!email) {
    throw ApiError.badRequest("A valid email is required");
  }

  const driver = await prisma.driver.findUnique({
    where: { email },
    select: { id: true, fullName: true, emailVerified: true },
  });

  // Same anti-enumeration behavior as the User equivalent: respond identically whether or not
  // this email is registered to a driver, or already verified, so this endpoint can't be used to
  // probe which emails have driver accounts.
  if (!driver || driver.emailVerified) {
    return { sent: true };
  }

  await sendOtp(DRIVER_EMAIL_VERIFY_OTP_PURPOSE, driver.id, (code) =>
    sendMail({
      to: email,
      subject: "Verify your NearCart Driver email",
      ...renderOtpEmail({ code, ttlMinutes: env.OTP_TTL_MINUTES }),
    }),
  );

  return { sent: true };
}

const DRIVER_PASSWORD_OTP_PURPOSE = "driver-password-reset";

/** "Forgot password?" for a driver. The answer is the same whether or not the account exists. */
export async function requestDriverPasswordCode(input: { email: string }) {
  const email = normalizeEmail(input.email);
  const driver = email ? await prisma.driver.findUnique({ where: { email }, select: { id: true } }) : null;
  if (driver && email) {
    await sendPasswordCode(DRIVER_PASSWORD_OTP_PURPOSE, driver.id, email);
  }
  return { sent: true };
}

/** Sets a new password with the emailed code, and signs the driver out everywhere else. */
export async function resetDriverPasswordWithCode(input: { email: string; code: string; password: string }) {
  const email = normalizeEmail(input.email);
  const driver = email ? await prisma.driver.findUnique({ where: { email }, select: { id: true } }) : null;
  if (!driver) {
    throw ApiError.badRequest("This code has expired or was not requested. Please request a new one.");
  }
  await verifyOtp(DRIVER_PASSWORD_OTP_PURPOSE, driver.id, input.code);

  const passwordHash = await bcrypt.hash(input.password, 12);
  await prisma.$transaction([
    prisma.driver.update({ where: { id: driver.id }, data: { passwordHash, loginsValidFrom: new Date(), emailVerified: true } }),
    prisma.driverRefreshToken.deleteMany({ where: { driverId: driver.id } }),
  ]);
  await keepOnlyDeviceToken("DRIVER", driver.id);
  await createAuditLog(prisma, {
    action: AuditAction.UPDATE,
    entityType: "Driver",
    entityId: driver.id,
    after: { purpose: "PASSWORD_RESET_CODE" },
  });
  return { success: true };
}

/** Every other phone is logged out; this one goes on with the new login. */
export async function changeDriverPassword(driverId: string, input: { currentPassword: string; newPassword: string; expoPushToken?: string }) {
  const driver = await prisma.driver.findUniqueOrThrow({ where: { id: driverId }, select: { passwordHash: true } });
  // Not 401: the app reads that as "signed out".
  if (!(await bcrypt.compare(input.currentPassword, driver.passwordHash))) throw ApiError.forbidden("Your password is wrong. Type the one you use now.");

  const passwordHash = await bcrypt.hash(input.newPassword, 12);
  await prisma.$transaction([
    prisma.driver.update({ where: { id: driverId }, data: { passwordHash, loginsValidFrom: new Date() } }),
    prisma.driverRefreshToken.deleteMany({ where: { driverId } }),
  ]);
  await keepOnlyDeviceToken("DRIVER", driverId, input.expoPushToken);
  await createAuditLog(prisma, { action: AuditAction.UPDATE, entityType: "Driver", entityId: driverId, after: { purpose: "PASSWORD_CHANGED" } });
  return { token: signDriverAuthToken({ driverId }), refreshToken: await createDriverRefreshSession(driverId) };
}

export async function verifyDriverEmailVerificationOtp(input: { email: string; code: string }) {
  const email = normalizeEmail(input.email);

  if (!email) {
    throw ApiError.badRequest("A valid email is required");
  }

  const driver = await prisma.driver.findUnique({ where: { email } });

  if (!driver) {
    throw ApiError.badRequest("This code has expired or was not requested. Please request a new one.");
  }

  if (driver.emailVerified) {
    return { emailVerified: true, driver: serializeDriver(driver) };
  }

  // verifyOtp throws ApiError.badRequest on a missing/expired/incorrect code (see utils/otp.ts) —
  // propagates as-is, no Driver row is touched unless the code actually matched.
  await verifyOtp(DRIVER_EMAIL_VERIFY_OTP_PURPOSE, driver.id, input.code);

  const updated = await prisma.driver.update({
    where: { id: driver.id },
    data: { emailVerified: true },
  });

  await createAuditLog(prisma, {
    action: AuditAction.DRIVER_EMAIL_VERIFY,
    entityType: "Driver",
    entityId: updated.id,
    before: { emailVerified: false },
    after: { emailVerified: true },
  });

  return { emailVerified: true, driver: serializeDriver(updated) };
}
