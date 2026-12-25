import {
  AuditAction,
  LanguageCode,
  MembershipStatus,
  UserActionTokenPurpose,
  UserRole,
} from "@prisma/client";
import bcrypt from "bcrypt";

import { env } from "../../config/env";
import { prisma } from "../../config/prisma";
import type { JwtAuthPayload } from "../../types/auth";
import { ApiError } from "../../utils/ApiError";
import { normalizeBranchAccess } from "../../utils/branchAccess";
import { syncEntityFieldTranslations } from "../../utils/entityFieldTranslations";
import { signAuthToken } from "../../utils/jwt";
import { createLocaleContext, type LocaleContext, serializeLocalizedEntity } from "../../utils/localization";
import { renderOtpEmail, sendMail } from "../../utils/mailer";
import { sendOtp, sendPasswordCode, verifyOtp } from "../../utils/otp";
import {
  getUserActionTokenByRawToken,
  markUserActionTokenUsed,
} from "../../utils/userActionTokens";
import { assertIndustryExists } from "../../utils/guards";
import {
  createOrganizationWithResolvedOwner,
  type CreateOrganizationInput,
} from "../organizations/organizations.service";
import { keepOnlyDeviceToken } from "../../services/device-tokens.service";
import { createAuditLog } from "../audit/audit.service";

interface RequestMeta {
  ipAddress?: string | null;
  userAgent?: string | null;
}

interface BootstrapSuperAdminInput {
  secret: string;
  fullName: string;
  email: string;
  password: string;
}

interface LoginInput {
  email: string;
  password: string;
  organizationId?: string;
}

interface RegisterOrganizationOwnerInput {
  fullName: string;
  email: string;
  password: string;
  preferredLanguage?: LanguageCode;
  name: string;
  slug?: string;
  legalName?: string;
  phone?: string;
  organizationEmail?: string;
  currencyCode?: string;
  timezone?: string;
  defaultLanguage?: LanguageCode;
  enabledLanguages?: LanguageCode[];
  settings?: unknown;
  primaryIndustryId: string;
  enabledFeatures?: Record<string, unknown>;
  customSettings?: unknown;
  firstBranch: CreateOrganizationInput["firstBranch"];
}

interface ActionTokenPasswordInput {
  token: string;
  password: string;
}

interface ChangePasswordInput {
  currentPassword: string;
  newPassword: string;
  expoPushToken?: string;
}

interface UpdatePreferencesInput {
  preferredLanguage: LanguageCode;
}

const INTERACTIVE_TRANSACTION_OPTIONS = {
  maxWait: 10_000,
  timeout: 30_000,
} as const;

function normalizeEmail(email: string) {
  return email.trim().toLowerCase();
}

function buildTokenPayload(input: JwtAuthPayload) {
  return signAuthToken(input);
}

function serializeMemberships(
  memberships: Array<{
    id: string;
    organizationId: string;
    role: UserRole;
    isDefault: boolean;
    branchAccess: unknown;
    organization: {
      id: string;
      name: string;
      slug: string;
      email: string | null;
      status: string;
      defaultLanguage: LanguageCode;
      industryConfigs: Array<{
        id: string;
        industryId: string;
        isPrimary: boolean;
        industry: {
          id: string;
          code: string;
          name: string;
          description: string | null;
          isActive: boolean;
          defaultFeatures: unknown;
          defaultSettings: unknown;
          translations: Array<{
            language: LanguageCode;
            name: string;
            description: string | null;
          }>;
        };
      }>;
    };
  }>,
  localeContext: LocaleContext,
) {
  return memberships.map((membership) => ({
    id: membership.id,
    organizationId: membership.organizationId,
    role: membership.role,
    isDefault: membership.isDefault,
    branchAccess: normalizeBranchAccess(membership.branchAccess),
    organization: {
      ...membership.organization,
      industries: membership.organization.industryConfigs.map((config) => ({
        ...config,
        industry: serializeLocalizedEntity(
          config.industry,
          createLocaleContext({
            requestedLanguage: localeContext.requestedLanguage,
            userPreferredLanguage: localeContext.userPreferredLanguage,
            orgDefaultLanguage: membership.organization.defaultLanguage,
          }),
        ),
      })),
    },
  }));
}

async function buildAuthenticatedSession(
  userId: string,
  requestedOrganizationId?: string | null,
  localeContext?: LocaleContext,
) {
  const user = await prisma.user.findUnique({
    where: {
      id: userId,
    },
    include: {
      memberships: {
        where: {
          status: MembershipStatus.ACTIVE,
          organization: {
            deletedAt: null,
          },
        },
        include: {
          organization: {
            select: {
              id: true,
              name: true,
              slug: true,
              email: true,
              status: true,
              defaultLanguage: true,
              industryConfigs: {
                include: {
                  industry: {
                    include: {
                      translations: {
                        orderBy: {
                          language: "asc",
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        orderBy: {
          createdAt: "asc",
        },
      },
    },
  });

  if (!user || !user.isActive) {
    throw ApiError.unauthorized("User is inactive or does not exist");
  }

  let activeOrganizationId: string | null = null;
  let role: UserRole | null = user.platformRole === UserRole.SUPER_ADMIN ? UserRole.SUPER_ADMIN : null;

  if (user.platformRole !== UserRole.SUPER_ADMIN) {
    const membership =
      (requestedOrganizationId
        ? user.memberships.find((item) => item.organizationId === requestedOrganizationId)
        : user.memberships.find((item) => item.isDefault) ?? user.memberships[0]) ?? null;

    if (!membership) {
      throw ApiError.forbidden("Your access to this shop has been turned off. Please ask the shop owner.");
    }

    activeOrganizationId = membership.organizationId;
    role = membership.role;
  }

  if (!role) {
    throw ApiError.forbidden("Unable to determine role for this user");
  }

  const resolvedLocaleContext =
    localeContext ??
    createLocaleContext({
      userPreferredLanguage: user.preferredLanguage,
    });

  const token = buildTokenPayload({
    userId: user.id,
    activeOrganizationId,
    role,
  });

  return {
    token,
    user: {
      id: user.id,
      fullName: user.fullName,
      email: user.email,
      platformRole: user.platformRole,
      preferredLanguage: user.preferredLanguage,
      isActive: user.isActive,
      emailVerified: user.emailVerified,
      lastLoginAt: user.lastLoginAt,
    },
    activeOrganizationId,
    role,
    memberships: serializeMemberships(user.memberships, resolvedLocaleContext),
  };
}

export async function bootstrapSuperAdmin(input: BootstrapSuperAdminInput, meta: RequestMeta) {
  if (input.secret !== env.ADMIN_BOOTSTRAP_SECRET) {
    throw ApiError.unauthorized("Invalid bootstrap secret");
  }

  const existingSuperAdmin = await prisma.user.findFirst({
    where: {
      platformRole: UserRole.SUPER_ADMIN,
    },
    select: { id: true },
  });

  if (existingSuperAdmin) {
    throw ApiError.conflict("Super admin already exists");
  }

  const passwordHash = await bcrypt.hash(input.password, 12);

  const user = await prisma.user.create({
    data: {
      fullName: input.fullName.trim(),
      email: normalizeEmail(input.email),
      passwordHash,
      platformRole: UserRole.SUPER_ADMIN,
      passwordSetupRequired: false,
      // The bootstrap super-admin is created directly from a trusted server-side secret, not a
      // self-serve signup, so there is no untrusted inbox to prove ownership of here — never gate
      // this operator flow behind OTP verification.
      emailVerified: true,
      passwordChangedAt: new Date(),
    },
    select: {
      id: true,
      fullName: true,
      email: true,
      platformRole: true,
      preferredLanguage: true,
      createdAt: true,
    },
  });

  await syncEntityFieldTranslations(prisma, {
    entityType: "User",
    entityId: user.id,
    fields: [{ fieldKey: "fullName", value: input.fullName }],
  });

  await createAuditLog(prisma, {
    actorUserId: user.id,
    action: AuditAction.CREATE,
    entityType: "User",
    entityId: user.id,
    after: user,
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
  });

  return user;
}

export async function login(input: LoginInput, meta: RequestMeta, localeContext?: LocaleContext) {
  const user = await prisma.user.findUnique({
    where: {
      email: normalizeEmail(input.email),
    },
    select: {
      id: true,
      isActive: true,
      passwordHash: true,
      passwordSetupRequired: true,
      emailVerified: true,
      platformRole: true,
    },
  });

  if (!user || !user.isActive || !user.passwordHash) {
    throw ApiError.unauthorized(
      user?.passwordSetupRequired ? "Account setup is required before login" : "Invalid email or password",
    );
  }

  const passwordMatches = await bcrypt.compare(input.password, user.passwordHash);

  if (!passwordMatches) {
    throw ApiError.unauthorized("Invalid email or password");
  }

  // The bootstrap super-admin is exempt (see bootstrapSuperAdmin). Invited users (ACCOUNT_SETUP)
  // are marked verified as soon as they complete setup via their emailed link — see
  // completeCredentialFlow — so in practice this only blocks self-registered org owners
  // (registerOrganizationOwner) who haven't completed OTP verification yet.
  if (!user.emailVerified && user.platformRole !== UserRole.SUPER_ADMIN) {
    throw ApiError.forbidden("Please verify your email before logging in.");
  }

  await prisma.user.update({
    where: { id: user.id },
    data: { lastLoginAt: new Date() },
  });

  const session = await buildAuthenticatedSession(user.id, input.organizationId ?? null, localeContext);

  await createAuditLog(prisma, {
    organizationId: session.activeOrganizationId,
    actorUserId: user.id,
    action: AuditAction.LOGIN,
    entityType: "User",
    entityId: user.id,
    meta: {
      activeOrganizationId: session.activeOrganizationId,
      role: session.role,
    },
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
  });

  return session;
}

export async function registerOrganizationOwner(
  input: RegisterOrganizationOwnerInput,
  meta: RequestMeta,
  localeContext?: LocaleContext,
) {
  const email = normalizeEmail(input.email);

  const existingUser = await prisma.user.findUnique({
    where: {
      email,
    },
    select: {
      id: true,
    },
  });

  if (existingUser) {
    throw ApiError.conflict("An account with this email already exists");
  }

  const industry = await assertIndustryExists(prisma, input.primaryIndustryId);
  const passwordHash = await bcrypt.hash(input.password, 12);

  const created = await prisma.$transaction(async (tx) => {
    const user = await tx.user.create({
      data: {
        fullName: input.fullName.trim(),
        email,
        passwordHash,
        preferredLanguage: input.preferredLanguage ?? input.defaultLanguage ?? LanguageCode.EN,
        isActive: true,
        passwordSetupRequired: false,
        // Self-serve registration — unlike an admin-invited user (whose ACCOUNT_SETUP link proves
        // inbox ownership) or the bootstrap super-admin, this email has not been verified yet.
        // Blocks future /auth/login calls until they complete OTP verification (see login()).
        emailVerified: false,
        passwordChangedAt: new Date(),
      },
      select: {
        id: true,
        fullName: true,
        email: true,
        preferredLanguage: true,
        passwordHash: true,
        passwordSetupRequired: true,
      },
    });

    await syncEntityFieldTranslations(tx, {
      entityType: "User",
      entityId: user.id,
      fields: [{ fieldKey: "fullName", value: input.fullName }],
    });

    const organizationInput: CreateOrganizationInput = {
      name: input.name,
      slug: input.slug,
      legalName: input.legalName,
      phone: input.phone,
      email: input.organizationEmail,
      currencyCode: input.currencyCode,
      timezone: input.timezone,
      defaultLanguage: input.defaultLanguage,
      enabledLanguages: input.enabledLanguages,
      settings: input.settings,
      primaryIndustryId: input.primaryIndustryId,
      enabledFeatures: input.enabledFeatures,
      customSettings: input.customSettings,
      firstBranch: input.firstBranch,
    };

    const organization = await createOrganizationWithResolvedOwner(tx, organizationInput, {
      actorUserId: user.id,
      primaryIndustry: industry,
      owner: user,
      ownerRequiresAccountSetup: false,
    });

    await createAuditLog(tx, {
      actorUserId: user.id,
      organizationId: organization.organization.id,
      action: AuditAction.CREATE,
      entityType: "User",
      entityId: user.id,
      after: {
        id: user.id,
        email: user.email,
      },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });

    return {
      userId: user.id,
      organizationId: organization.organization.id,
    };
  }, INTERACTIVE_TRANSACTION_OPTIONS);

  // Unlike an existing account calling /auth/login, a brand-new self-registered owner has not
  // proven ownership of their inbox yet (emailVerified: false above, same as any self-serve
  // signup) — so, to match what login() enforces for that exact case, do NOT hand out a working
  // session token here. Previously this called buildAuthenticatedSession() and returned a full
  // token that worked immediately against every authenticated route, bypassing the same
  // emailVerified check login() performs moments later for the same account. Instead, kick off
  // the same OTP flow /auth/send-otp already exposes and tell the client verification is still
  // required; the client completes login (via POST /auth/login) only after /auth/verify-otp
  // succeeds — see LoginPage.tsx / LoginScreen.tsx's existing unverified-login OTP panel, which
  // this now feeds into directly instead of duplicating.
  //
  // The account is already saved, so a mail or Redis hiccup must not report the sign-up as failed
  // (trying again only said the email was taken). The verify screen can send another code.
  let codeSent = true;
  try {
    await sendEmailVerificationOtp({ email });
  } catch (error) {
    codeSent = false;
    console.error("[auth] Could not send the first verification code after sign-up", error);
  }

  return {
    requiresEmailVerification: true as const,
    /** false: the account exists but no code is on its way, so the client offers to send one. */
    codeSent,
    email,
    fullName: input.fullName.trim(),
    organizationId: created.organizationId,
  };
}

async function completeCredentialFlow(
  token: string,
  purpose: UserActionTokenPurpose,
  password: string,
  meta: RequestMeta,
  localeContext?: LocaleContext,
) {
  const tokenRecord = await getUserActionTokenByRawToken(prisma, token, purpose);

  if (!tokenRecord || !tokenRecord.user.isActive) {
    throw ApiError.unauthorized("This link is invalid or has expired");
  }

  const passwordHash = await bcrypt.hash(password, 12);
  const now = new Date();

  await prisma.$transaction(async (tx) => {
    await tx.user.update({
      where: {
        id: tokenRecord.userId,
      },
      data: {
        passwordHash,
        passwordSetupRequired: false,
        passwordChangedAt: now,
        lastLoginAt: now,
        // Completing ACCOUNT_SETUP means clicking the link we emailed to this user's address
        // (see sendUserActionEmail), which is itself proof of inbox ownership — so treat the
        // email as verified without making them go through OTP again.
        ...(purpose === UserActionTokenPurpose.ACCOUNT_SETUP ? { emailVerified: true } : {}),
      },
    });

    if (purpose === UserActionTokenPurpose.ACCOUNT_SETUP) {
      await tx.organizationMembership.updateMany({
        where: {
          userId: tokenRecord.userId,
          status: MembershipStatus.INVITED,
        },
        data: {
          status: MembershipStatus.ACTIVE,
          acceptedAt: now,
        },
      });
    }

    await markUserActionTokenUsed(tx, tokenRecord.id);

    await createAuditLog(tx, {
      organizationId: tokenRecord.organizationId,
      actorUserId: tokenRecord.userId,
      action: AuditAction.UPDATE,
      entityType: "User",
      entityId: tokenRecord.userId,
      after: {
        purpose,
        completedAt: now,
      },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });
  }, INTERACTIVE_TRANSACTION_OPTIONS);

  return buildAuthenticatedSession(tokenRecord.userId, tokenRecord.organizationId ?? null, localeContext);
}

export async function completeAccountSetup(
  input: ActionTokenPasswordInput,
  meta: RequestMeta,
  localeContext?: LocaleContext,
) {
  return completeCredentialFlow(input.token, UserActionTokenPurpose.ACCOUNT_SETUP, input.password, meta, localeContext);
}

export async function resetPasswordWithToken(
  input: ActionTokenPasswordInput,
  meta: RequestMeta,
  localeContext?: LocaleContext,
) {
  return completeCredentialFlow(input.token, UserActionTokenPurpose.PASSWORD_RESET, input.password, meta, localeContext);
}

const PASSWORD_OTP_PURPOSE = "password-reset";

/** "Forgot password?": emails a code. The answer is the same whether or not the account exists. */
export async function requestPasswordCode(input: { email: string }) {
  const email = normalizeEmail(input.email);
  const user = await prisma.user.findUnique({ where: { email }, select: { id: true, isActive: true } });
  if (user?.isActive) {
    await sendPasswordCode(PASSWORD_OTP_PURPOSE, user.id, email);
  }
  return { sent: true };
}

/**
 * Sets a new password with the emailed code. The code proves who owns the inbox, so it also counts
 * as verifying the email, and as accepting an invitation whose link was lost. Every login from
 * before ends (see isOlderThanPassword).
 */
export async function resetPasswordWithCode(input: { email: string; code: string; password: string }, meta: RequestMeta) {
  const user = await prisma.user.findUnique({
    where: { email: normalizeEmail(input.email) },
    select: { id: true, isActive: true, passwordSetupRequired: true },
  });
  if (!user?.isActive) {
    throw ApiError.badRequest("This code has expired or was not requested. Please request a new one.");
  }
  await verifyOtp(PASSWORD_OTP_PURPOSE, user.id, input.code);

  const passwordHash = await bcrypt.hash(input.password, 12);
  const now = new Date();
  await prisma.$transaction(async (tx) => {
    await tx.user.update({
      where: { id: user.id },
      data: { passwordHash, passwordSetupRequired: false, passwordChangedAt: now, emailVerified: true },
    });
    if (user.passwordSetupRequired) {
      await tx.organizationMembership.updateMany({
        where: { userId: user.id, status: MembershipStatus.INVITED },
        data: { status: MembershipStatus.ACTIVE, acceptedAt: now },
      });
    }
    await createAuditLog(tx, {
      actorUserId: user.id,
      action: AuditAction.UPDATE,
      entityType: "User",
      entityId: user.id,
      after: { purpose: "PASSWORD_RESET_CODE", completedAt: now },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });
  }, INTERACTIVE_TRANSACTION_OPTIONS);
  await keepOnlyDeviceToken("USER", user.id);
  return { success: true };
}

export async function changePassword(userId: string, input: ChangePasswordInput) {
  const user = await prisma.user.findUnique({
    where: {
      id: userId,
    },
    select: {
      id: true,
      passwordHash: true,
    },
  });

  if (!user?.passwordHash) {
    throw ApiError.badRequest("Password is not available for this account");
  }

  const passwordMatches = await bcrypt.compare(input.currentPassword, user.passwordHash);

  if (!passwordMatches) {
    // Not 401: the website and the app read that as "signed out".
    throw ApiError.forbidden("Current password is incorrect");
  }

  const passwordHash = await bcrypt.hash(input.newPassword, 12);

  await prisma.user.update({
    where: {
      id: userId,
    },
    data: {
      passwordHash,
      passwordSetupRequired: false,
      passwordChangedAt: new Date(),
    },
  });
  await keepOnlyDeviceToken("USER", userId, input.expoPushToken);

  return {
    success: true,
  };
}

export async function updateMyPreferences(userId: string, input: UpdatePreferencesInput) {
  const user = await prisma.user.update({
    where: {
      id: userId,
    },
    data: {
      preferredLanguage: input.preferredLanguage,
    },
    select: {
      id: true,
      fullName: true,
      email: true,
      isActive: true,
      platformRole: true,
      preferredLanguage: true,
      lastLoginAt: true,
    },
  });

  return user;
}

/**
 * `requestedOrganizationId` is the shop the app or website shows now. The login itself remembers the
 * shop and the role of the day it was made, so a promotion, a removal or a second shop would only
 * show after logging out and in again: answer with what the memberships say today.
 */
export async function getMe(
  userId: string,
  requestedOrganizationId: string | null,
  role: UserRole,
  localeContext?: LocaleContext,
) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    include: {
      memberships: {
        where: {
          status: MembershipStatus.ACTIVE,
          organization: {
            deletedAt: null,
          },
        },
        include: {
          organization: {
            select: {
              id: true,
              name: true,
              slug: true,
              email: true,
              status: true,
              defaultLanguage: true,
              industryConfigs: {
                include: {
                  industry: {
                    include: {
                      translations: {
                        orderBy: {
                          language: "asc",
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        orderBy: {
          createdAt: "asc",
        },
      },
    },
  });

  if (!user) {
    throw ApiError.notFound("User not found");
  }

  const resolvedLocaleContext =
    localeContext ??
    createLocaleContext({
      userPreferredLanguage: user.preferredLanguage,
    });

  const current =
    user.memberships.find((membership) => membership.organizationId === requestedOrganizationId) ??
    user.memberships.find((membership) => membership.isDefault) ??
    user.memberships[0];
  const isAdmin = role === UserRole.SUPER_ADMIN;

  return {
    id: user.id,
    fullName: user.fullName,
    email: user.email,
    isActive: user.isActive,
    platformRole: user.platformRole,
    preferredLanguage: user.preferredLanguage,
    emailVerified: user.emailVerified,
    activeOrganizationId: isAdmin ? requestedOrganizationId : (current?.organizationId ?? null),
    role: isAdmin ? role : (current?.role ?? role),
    memberships: serializeMemberships(user.memberships, resolvedLocaleContext),
    lastLoginAt: user.lastLoginAt,
  };
}

const EMAIL_VERIFY_OTP_PURPOSE = "email-verify";

/**
 * Sends a 6-digit OTP to the given email to prove inbox ownership. Responds identically whether
 * or not the email exists / is already verified, to avoid leaking account existence.
 */
export async function sendEmailVerificationOtp(input: { email: string }) {
  const email = normalizeEmail(input.email);
  const user = await prisma.user.findUnique({
    where: { email },
    select: { id: true, fullName: true, emailVerified: true, isActive: true },
  });

  if (!user || !user.isActive || user.emailVerified) {
    return { sent: true };
  }

  await sendOtp(EMAIL_VERIFY_OTP_PURPOSE, user.id, (code) =>
    sendMail({
      to: email,
      subject: "Verify your NearCart Partner email",
      ...renderOtpEmail({ code, ttlMinutes: env.OTP_TTL_MINUTES }),
    }),
  );

  return { sent: true };
}

export async function verifyEmailVerificationOtp(input: { email: string; code: string }) {
  const email = normalizeEmail(input.email);
  const user = await prisma.user.findUnique({
    where: { email },
    select: { id: true, isActive: true, emailVerified: true },
  });

  if (!user || !user.isActive) {
    throw ApiError.badRequest("This code has expired or was not requested. Please request a new one.");
  }

  if (user.emailVerified) {
    return { emailVerified: true };
  }

  await verifyOtp(EMAIL_VERIFY_OTP_PURPOSE, user.id, input.code);

  await prisma.user.update({
    where: { id: user.id },
    data: { emailVerified: true },
  });

  return { emailVerified: true };
}
