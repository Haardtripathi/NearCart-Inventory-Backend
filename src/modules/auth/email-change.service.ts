import { AuditAction } from "@prisma/client";
import bcrypt from "bcrypt";

import { prisma } from "../../config/prisma";
import { ApiError } from "../../utils/ApiError";
import { renderNoticeEmail, sendMail } from "../../utils/mailer";
import { sendEmailChangeCode, verifyEmailChangeCode } from "../../utils/otp";
import { isUniqueConstraintError } from "../../utils/prismaErrors";
import { createAuditLog } from "../audit/audit.service";

/** Whose email: somebody at a shop (or NearCart), or a driver. */
export interface EmailAccount {
  kind: "User" | "Driver";
  id: string;
}

interface AccountRow {
  email: string | null;
  emailVerified: boolean;
  /** Null until an invited person has chosen one. */
  passwordHash: string | null;
}

const select = { email: true, emailVerified: true, passwordHash: true };
const read = ({ kind, id }: EmailAccount): Promise<AccountRow> =>
  kind === "User" ? prisma.user.findUniqueOrThrow({ where: { id }, select }) : prisma.driver.findUniqueOrThrow({ where: { id }, select });
const taken = async ({ kind, id }: EmailAccount, email: string) => {
  const where = { email, id: { not: id } };
  return (kind === "User" ? await prisma.user.count({ where }) : await prisma.driver.count({ where })) > 0;
};
const IN_USE = "Another account uses this email. Use a different one.";

/**
 * A typing mistake at sign-up, or an address that is gone: without this nobody could get a new password
 * any more. The account moves only after the code from the new address, so a second mistake locks nobody out.
 */
export async function startEmailChange(account: EmailAccount, input: { email: string; password: string }) {
  const row = await read(account);
  // Not 401: the apps read that as "signed out".
  if (!row.passwordHash || !(await bcrypt.compare(input.password, row.passwordHash))) throw ApiError.forbidden("That password is not right.");
  const email = input.email.toLowerCase();
  if (email === row.email && row.emailVerified) throw ApiError.badRequest("This is your email already.");
  if (await taken(account, email)) throw ApiError.conflict(IN_USE);
  await sendEmailChangeCode(`${account.kind}:${account.id}`, email);
  return { sentTo: email };
}

export async function finishEmailChange(account: EmailAccount, input: { email: string; code: string }) {
  const email = input.email.toLowerCase();
  await verifyEmailChangeCode(`${account.kind}:${account.id}`, email, input.code);
  const before = await read(account);
  const data = { email, emailVerified: true };
  try {
    if (account.kind === "User") await prisma.user.update({ where: { id: account.id }, data });
    else await prisma.driver.update({ where: { id: account.id }, data });
  } catch (error) {
    // Somebody signed up with it in the meantime.
    if (isUniqueConstraintError(error)) throw ApiError.conflict(IN_USE);
    throw error;
  }
  await createAuditLog(prisma, {
    ...(account.kind === "User" ? { actorUserId: account.id } : {}),
    action: AuditAction.UPDATE,
    entityType: account.kind,
    entityId: account.id,
    after: { purpose: "EMAIL_CHANGE" },
  });
  // If it was somebody else with the open phone, the old address hears about it.
  if (before.email && before.emailVerified && before.email !== email) {
    const heading = "Your NearCart email was changed";
    void sendMail({
      to: before.email,
      subject: heading,
      ...renderNoticeEmail({ heading, lines: ["Your account now uses another email address.", "Was this not you? Contact NearCart support right away."] }),
    }).catch((error: unknown) => console.warn(`[email-change] Could not tell the old address of ${account.kind} ${account.id}`, error));
  }
  return { email };
}
