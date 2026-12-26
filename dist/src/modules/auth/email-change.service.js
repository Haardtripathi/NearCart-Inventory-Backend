"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.startEmailChange = startEmailChange;
exports.finishEmailChange = finishEmailChange;
const client_1 = require("@prisma/client");
const bcrypt_1 = __importDefault(require("bcrypt"));
const prisma_1 = require("../../config/prisma");
const ApiError_1 = require("../../utils/ApiError");
const mailer_1 = require("../../utils/mailer");
const otp_1 = require("../../utils/otp");
const prismaErrors_1 = require("../../utils/prismaErrors");
const audit_service_1 = require("../audit/audit.service");
const select = { email: true, emailVerified: true, passwordHash: true };
const read = ({ kind, id }) => kind === "User" ? prisma_1.prisma.user.findUniqueOrThrow({ where: { id }, select }) : prisma_1.prisma.driver.findUniqueOrThrow({ where: { id }, select });
const taken = async ({ kind, id }, email) => {
    const where = { email, id: { not: id } };
    return (kind === "User" ? await prisma_1.prisma.user.count({ where }) : await prisma_1.prisma.driver.count({ where })) > 0;
};
const IN_USE = "Another account uses this email. Use a different one.";
/**
 * A typing mistake at sign-up, or an address that is gone: without this nobody could get a new password
 * any more. The account moves only after the code from the new address, so a second mistake locks nobody out.
 */
async function startEmailChange(account, input) {
    const row = await read(account);
    // Not 401: the apps read that as "signed out".
    if (!row.passwordHash || !(await bcrypt_1.default.compare(input.password, row.passwordHash)))
        throw ApiError_1.ApiError.forbidden("That password is not right.");
    const email = input.email.toLowerCase();
    if (email === row.email && row.emailVerified)
        throw ApiError_1.ApiError.badRequest("This is your email already.");
    if (await taken(account, email))
        throw ApiError_1.ApiError.conflict(IN_USE);
    await (0, otp_1.sendEmailChangeCode)(`${account.kind}:${account.id}`, email);
    return { sentTo: email };
}
async function finishEmailChange(account, input) {
    const email = input.email.toLowerCase();
    await (0, otp_1.verifyEmailChangeCode)(`${account.kind}:${account.id}`, email, input.code);
    const before = await read(account);
    const data = { email, emailVerified: true };
    try {
        if (account.kind === "User")
            await prisma_1.prisma.user.update({ where: { id: account.id }, data });
        else
            await prisma_1.prisma.driver.update({ where: { id: account.id }, data });
    }
    catch (error) {
        // Somebody signed up with it in the meantime.
        if ((0, prismaErrors_1.isUniqueConstraintError)(error))
            throw ApiError_1.ApiError.conflict(IN_USE);
        throw error;
    }
    await (0, audit_service_1.createAuditLog)(prisma_1.prisma, {
        ...(account.kind === "User" ? { actorUserId: account.id } : {}),
        action: client_1.AuditAction.UPDATE,
        entityType: account.kind,
        entityId: account.id,
        after: { purpose: "EMAIL_CHANGE" },
    });
    // If it was somebody else with the open phone, the old address hears about it.
    if (before.email && before.emailVerified && before.email !== email) {
        const heading = "Your NearCart email was changed";
        void (0, mailer_1.sendMail)({
            to: before.email,
            subject: heading,
            ...(0, mailer_1.renderNoticeEmail)({ heading, lines: ["Your account now uses another email address.", "Was this not you? Contact NearCart support right away."] }),
        }).catch((error) => console.warn(`[email-change] Could not tell the old address of ${account.kind} ${account.id}`, error));
    }
    return { email };
}
