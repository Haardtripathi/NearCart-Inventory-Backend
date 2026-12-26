"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.bootstrapSuperAdmin = bootstrapSuperAdmin;
exports.login = login;
exports.registerOrganizationOwner = registerOrganizationOwner;
exports.completeAccountSetup = completeAccountSetup;
exports.resetPasswordWithToken = resetPasswordWithToken;
exports.requestPasswordCode = requestPasswordCode;
exports.resetPasswordWithCode = resetPasswordWithCode;
exports.changePassword = changePassword;
exports.updateMyPreferences = updateMyPreferences;
exports.getMe = getMe;
exports.sendEmailVerificationOtp = sendEmailVerificationOtp;
exports.verifyEmailVerificationOtp = verifyEmailVerificationOtp;
const client_1 = require("@prisma/client");
const bcrypt_1 = __importDefault(require("bcrypt"));
const env_1 = require("../../config/env");
const prisma_1 = require("../../config/prisma");
const ApiError_1 = require("../../utils/ApiError");
const branchAccess_1 = require("../../utils/branchAccess");
const entityFieldTranslations_1 = require("../../utils/entityFieldTranslations");
const jwt_1 = require("../../utils/jwt");
const localization_1 = require("../../utils/localization");
const mailer_1 = require("../../utils/mailer");
const otp_1 = require("../../utils/otp");
const userActionTokens_1 = require("../../utils/userActionTokens");
const guards_1 = require("../../utils/guards");
const organizations_service_1 = require("../organizations/organizations.service");
const device_tokens_service_1 = require("../../services/device-tokens.service");
const audit_service_1 = require("../audit/audit.service");
const INTERACTIVE_TRANSACTION_OPTIONS = {
    maxWait: 10_000,
    timeout: 30_000,
};
function normalizeEmail(email) {
    return email.trim().toLowerCase();
}
function buildTokenPayload(input) {
    return (0, jwt_1.signAuthToken)(input);
}
function serializeMemberships(memberships, localeContext) {
    return memberships.map((membership) => ({
        id: membership.id,
        organizationId: membership.organizationId,
        role: membership.role,
        isDefault: membership.isDefault,
        branchAccess: (0, branchAccess_1.normalizeBranchAccess)(membership.branchAccess),
        organization: {
            ...membership.organization,
            industries: membership.organization.industryConfigs.map((config) => ({
                ...config,
                industry: (0, localization_1.serializeLocalizedEntity)(config.industry, (0, localization_1.createLocaleContext)({
                    requestedLanguage: localeContext.requestedLanguage,
                    userPreferredLanguage: localeContext.userPreferredLanguage,
                    orgDefaultLanguage: membership.organization.defaultLanguage,
                })),
            })),
        },
    }));
}
async function buildAuthenticatedSession(userId, requestedOrganizationId, localeContext) {
    const user = await prisma_1.prisma.user.findUnique({
        where: {
            id: userId,
        },
        include: {
            memberships: {
                where: {
                    status: client_1.MembershipStatus.ACTIVE,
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
        throw ApiError_1.ApiError.unauthorized("User is inactive or does not exist");
    }
    let activeOrganizationId = null;
    let role = user.platformRole === client_1.UserRole.SUPER_ADMIN ? client_1.UserRole.SUPER_ADMIN : null;
    if (user.platformRole !== client_1.UserRole.SUPER_ADMIN) {
        const membership = (requestedOrganizationId
            ? user.memberships.find((item) => item.organizationId === requestedOrganizationId)
            : user.memberships.find((item) => item.isDefault) ?? user.memberships[0]) ?? null;
        if (!membership) {
            throw ApiError_1.ApiError.forbidden("Your access to this shop has been turned off. Please ask the shop owner.");
        }
        activeOrganizationId = membership.organizationId;
        role = membership.role;
    }
    if (!role) {
        throw ApiError_1.ApiError.forbidden("Unable to determine role for this user");
    }
    const resolvedLocaleContext = localeContext ??
        (0, localization_1.createLocaleContext)({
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
async function bootstrapSuperAdmin(input, meta) {
    if (input.secret !== env_1.env.ADMIN_BOOTSTRAP_SECRET) {
        throw ApiError_1.ApiError.unauthorized("Invalid bootstrap secret");
    }
    const existingSuperAdmin = await prisma_1.prisma.user.findFirst({
        where: {
            platformRole: client_1.UserRole.SUPER_ADMIN,
        },
        select: { id: true },
    });
    if (existingSuperAdmin) {
        throw ApiError_1.ApiError.conflict("Super admin already exists");
    }
    const passwordHash = await bcrypt_1.default.hash(input.password, 12);
    const user = await prisma_1.prisma.user.create({
        data: {
            fullName: input.fullName.trim(),
            email: normalizeEmail(input.email),
            passwordHash,
            platformRole: client_1.UserRole.SUPER_ADMIN,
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
    await (0, entityFieldTranslations_1.syncEntityFieldTranslations)(prisma_1.prisma, {
        entityType: "User",
        entityId: user.id,
        fields: [{ fieldKey: "fullName", value: input.fullName }],
    });
    await (0, audit_service_1.createAuditLog)(prisma_1.prisma, {
        actorUserId: user.id,
        action: client_1.AuditAction.CREATE,
        entityType: "User",
        entityId: user.id,
        after: user,
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
    });
    return user;
}
async function login(input, meta, localeContext) {
    const user = await prisma_1.prisma.user.findUnique({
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
        throw ApiError_1.ApiError.unauthorized(user?.passwordSetupRequired ? "Account setup is required before login" : "Invalid email or password");
    }
    const passwordMatches = await bcrypt_1.default.compare(input.password, user.passwordHash);
    if (!passwordMatches) {
        throw ApiError_1.ApiError.unauthorized("Invalid email or password");
    }
    // The bootstrap super-admin is exempt (see bootstrapSuperAdmin). Invited users (ACCOUNT_SETUP)
    // are marked verified as soon as they complete setup via their emailed link — see
    // completeCredentialFlow — so in practice this only blocks self-registered org owners
    // (registerOrganizationOwner) who haven't completed OTP verification yet.
    if (!user.emailVerified && user.platformRole !== client_1.UserRole.SUPER_ADMIN) {
        throw ApiError_1.ApiError.forbidden("Please verify your email before logging in.");
    }
    await prisma_1.prisma.user.update({
        where: { id: user.id },
        data: { lastLoginAt: new Date() },
    });
    const session = await buildAuthenticatedSession(user.id, input.organizationId ?? null, localeContext);
    await (0, audit_service_1.createAuditLog)(prisma_1.prisma, {
        organizationId: session.activeOrganizationId,
        actorUserId: user.id,
        action: client_1.AuditAction.LOGIN,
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
async function registerOrganizationOwner(input, meta, localeContext) {
    const email = normalizeEmail(input.email);
    const existingUser = await prisma_1.prisma.user.findUnique({
        where: {
            email,
        },
        select: {
            id: true,
        },
    });
    if (existingUser) {
        throw ApiError_1.ApiError.conflict("An account with this email already exists");
    }
    const industry = await (0, guards_1.assertIndustryExists)(prisma_1.prisma, input.primaryIndustryId);
    const passwordHash = await bcrypt_1.default.hash(input.password, 12);
    const created = await prisma_1.prisma.$transaction(async (tx) => {
        const user = await tx.user.create({
            data: {
                fullName: input.fullName.trim(),
                email,
                passwordHash,
                preferredLanguage: input.preferredLanguage ?? input.defaultLanguage ?? client_1.LanguageCode.EN,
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
        await (0, entityFieldTranslations_1.syncEntityFieldTranslations)(tx, {
            entityType: "User",
            entityId: user.id,
            fields: [{ fieldKey: "fullName", value: input.fullName }],
        });
        const organizationInput = {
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
        const organization = await (0, organizations_service_1.createOrganizationWithResolvedOwner)(tx, organizationInput, {
            actorUserId: user.id,
            primaryIndustry: industry,
            owner: user,
            ownerRequiresAccountSetup: false,
        });
        await (0, audit_service_1.createAuditLog)(tx, {
            actorUserId: user.id,
            organizationId: organization.organization.id,
            action: client_1.AuditAction.CREATE,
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
    }
    catch (error) {
        codeSent = false;
        console.error("[auth] Could not send the first verification code after sign-up", error);
    }
    return {
        requiresEmailVerification: true,
        /** false: the account exists but no code is on its way, so the client offers to send one. */
        codeSent,
        email,
        fullName: input.fullName.trim(),
        organizationId: created.organizationId,
    };
}
async function completeCredentialFlow(token, purpose, password, meta, localeContext) {
    const tokenRecord = await (0, userActionTokens_1.getUserActionTokenByRawToken)(prisma_1.prisma, token, purpose);
    if (!tokenRecord || !tokenRecord.user.isActive) {
        throw ApiError_1.ApiError.unauthorized("This link is invalid or has expired");
    }
    const passwordHash = await bcrypt_1.default.hash(password, 12);
    const now = new Date();
    await prisma_1.prisma.$transaction(async (tx) => {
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
                ...(purpose === client_1.UserActionTokenPurpose.ACCOUNT_SETUP ? { emailVerified: true } : {}),
            },
        });
        if (purpose === client_1.UserActionTokenPurpose.ACCOUNT_SETUP) {
            await tx.organizationMembership.updateMany({
                where: {
                    userId: tokenRecord.userId,
                    status: client_1.MembershipStatus.INVITED,
                },
                data: {
                    status: client_1.MembershipStatus.ACTIVE,
                    acceptedAt: now,
                },
            });
        }
        await (0, userActionTokens_1.markUserActionTokenUsed)(tx, tokenRecord.id);
        await (0, audit_service_1.createAuditLog)(tx, {
            organizationId: tokenRecord.organizationId,
            actorUserId: tokenRecord.userId,
            action: client_1.AuditAction.UPDATE,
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
async function completeAccountSetup(input, meta, localeContext) {
    return completeCredentialFlow(input.token, client_1.UserActionTokenPurpose.ACCOUNT_SETUP, input.password, meta, localeContext);
}
async function resetPasswordWithToken(input, meta, localeContext) {
    return completeCredentialFlow(input.token, client_1.UserActionTokenPurpose.PASSWORD_RESET, input.password, meta, localeContext);
}
const PASSWORD_OTP_PURPOSE = "password-reset";
/** "Forgot password?": emails a code. The answer is the same whether or not the account exists. */
async function requestPasswordCode(input) {
    const email = normalizeEmail(input.email);
    const user = await prisma_1.prisma.user.findUnique({ where: { email }, select: { id: true, isActive: true } });
    if (user?.isActive) {
        await (0, otp_1.sendPasswordCode)(PASSWORD_OTP_PURPOSE, user.id, email);
    }
    return { sent: true };
}
/**
 * Sets a new password with the emailed code. The code proves who owns the inbox, so it also counts
 * as verifying the email, and as accepting an invitation whose link was lost. Every login from
 * before ends (see isOlderThanPassword).
 */
async function resetPasswordWithCode(input, meta) {
    const user = await prisma_1.prisma.user.findUnique({
        where: { email: normalizeEmail(input.email) },
        select: { id: true, isActive: true, passwordSetupRequired: true },
    });
    if (!user?.isActive) {
        throw ApiError_1.ApiError.badRequest("This code has expired or was not requested. Please request a new one.");
    }
    await (0, otp_1.verifyOtp)(PASSWORD_OTP_PURPOSE, user.id, input.code);
    const passwordHash = await bcrypt_1.default.hash(input.password, 12);
    const now = new Date();
    await prisma_1.prisma.$transaction(async (tx) => {
        await tx.user.update({
            where: { id: user.id },
            data: { passwordHash, passwordSetupRequired: false, passwordChangedAt: now, emailVerified: true },
        });
        if (user.passwordSetupRequired) {
            await tx.organizationMembership.updateMany({
                where: { userId: user.id, status: client_1.MembershipStatus.INVITED },
                data: { status: client_1.MembershipStatus.ACTIVE, acceptedAt: now },
            });
        }
        await (0, audit_service_1.createAuditLog)(tx, {
            actorUserId: user.id,
            action: client_1.AuditAction.UPDATE,
            entityType: "User",
            entityId: user.id,
            after: { purpose: "PASSWORD_RESET_CODE", completedAt: now },
            ipAddress: meta.ipAddress,
            userAgent: meta.userAgent,
        });
    }, INTERACTIVE_TRANSACTION_OPTIONS);
    await (0, device_tokens_service_1.keepOnlyDeviceToken)("USER", user.id);
    return { success: true };
}
async function changePassword(userId, input) {
    const user = await prisma_1.prisma.user.findUnique({
        where: {
            id: userId,
        },
        select: {
            id: true,
            passwordHash: true,
        },
    });
    if (!user?.passwordHash) {
        throw ApiError_1.ApiError.badRequest("Password is not available for this account");
    }
    const passwordMatches = await bcrypt_1.default.compare(input.currentPassword, user.passwordHash);
    if (!passwordMatches) {
        // Not 401: the website and the app read that as "signed out".
        throw ApiError_1.ApiError.forbidden("Current password is incorrect");
    }
    const passwordHash = await bcrypt_1.default.hash(input.newPassword, 12);
    await prisma_1.prisma.user.update({
        where: {
            id: userId,
        },
        data: {
            passwordHash,
            passwordSetupRequired: false,
            passwordChangedAt: new Date(),
        },
    });
    await (0, device_tokens_service_1.keepOnlyDeviceToken)("USER", userId, input.expoPushToken);
    return {
        success: true,
    };
}
async function updateMyPreferences(userId, input) {
    const user = await prisma_1.prisma.user.update({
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
async function getMe(userId, requestedOrganizationId, role, localeContext) {
    const user = await prisma_1.prisma.user.findUnique({
        where: { id: userId },
        include: {
            memberships: {
                where: {
                    status: client_1.MembershipStatus.ACTIVE,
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
        throw ApiError_1.ApiError.notFound("User not found");
    }
    const resolvedLocaleContext = localeContext ??
        (0, localization_1.createLocaleContext)({
            userPreferredLanguage: user.preferredLanguage,
        });
    const current = user.memberships.find((membership) => membership.organizationId === requestedOrganizationId) ??
        user.memberships.find((membership) => membership.isDefault) ??
        user.memberships[0];
    const isAdmin = role === client_1.UserRole.SUPER_ADMIN;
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
async function sendEmailVerificationOtp(input) {
    const email = normalizeEmail(input.email);
    const user = await prisma_1.prisma.user.findUnique({
        where: { email },
        select: { id: true, fullName: true, emailVerified: true, isActive: true },
    });
    if (!user || !user.isActive || user.emailVerified) {
        return { sent: true };
    }
    await (0, otp_1.sendOtp)(EMAIL_VERIFY_OTP_PURPOSE, user.id, (code) => (0, mailer_1.sendMail)({
        to: email,
        subject: "Verify your NearCart Partner email",
        ...(0, mailer_1.renderOtpEmail)({ code, ttlMinutes: env_1.env.OTP_TTL_MINUTES }),
    }));
    return { sent: true };
}
async function verifyEmailVerificationOtp(input) {
    const email = normalizeEmail(input.email);
    const user = await prisma_1.prisma.user.findUnique({
        where: { email },
        select: { id: true, isActive: true, emailVerified: true },
    });
    if (!user || !user.isActive) {
        throw ApiError_1.ApiError.badRequest("This code has expired or was not requested. Please request a new one.");
    }
    if (user.emailVerified) {
        return { emailVerified: true };
    }
    await (0, otp_1.verifyOtp)(EMAIL_VERIFY_OTP_PURPOSE, user.id, input.code);
    await prisma_1.prisma.user.update({
        where: { id: user.id },
        data: { emailVerified: true },
    });
    return { emailVerified: true };
}
