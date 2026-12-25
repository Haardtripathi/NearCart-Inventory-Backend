import { prisma } from "../config/prisma";

/**
 * Upserts a DeviceToken row for either a shop-staff User or a Driver (see prisma schema's
 * polymorphic DeviceToken model — ownerType discriminates which table ownerId points into).
 * Called from `POST /api/users/device-token` and `POST /api/driver/device-token` respectively.
 * Idempotent: re-registering the same (ownerType, ownerId, expoPushToken) tuple just refreshes
 * `platform`/`updatedAt` rather than erroring, since a device may re-register its token on every
 * app launch.
 *
 * A physical device belongs to whoever registered it LAST: any row holding the same token for a
 * different owner of the same type is dropped first. Without this, a phone that had ever been
 * signed into several shop accounts (or several drivers) kept receiving every one of those
 * accounts' pushes — found on-device 2026-12-09 as one phone getting every demo shop's morning
 * "confirm you're open" reminder, and it would equally route another driver's job offers there.
 */
export async function upsertDeviceToken(
  ownerType: "USER" | "DRIVER",
  ownerId: string,
  input: { expoPushToken: string; platform?: string },
) {
  await prisma.deviceToken.deleteMany({
    where: { ownerType, expoPushToken: input.expoPushToken, ownerId: { not: ownerId } },
  });

  return prisma.deviceToken.upsert({
    where: {
      ownerType_ownerId_expoPushToken: {
        ownerType,
        ownerId,
        expoPushToken: input.expoPushToken,
      },
    },
    create: {
      ownerType,
      ownerId,
      expoPushToken: input.expoPushToken,
      platform: input.platform ?? null,
    },
    update: {
      platform: input.platform ?? null,
    },
  });
}

/** A changed password logs every other phone out, so none of them may go on showing the alerts. */
export async function keepOnlyDeviceToken(ownerType: "USER" | "DRIVER", ownerId: string, expoPushToken?: string) {
  await prisma.deviceToken.deleteMany({ where: { ownerType, ownerId, ...(expoPushToken ? { expoPushToken: { not: expoPushToken } } : {}) } });
}

/**
 * Drops this owner's registration of one device token — the Partner app calls it on sign-out.
 * Without it a signed-out phone kept receiving the shop's new-order pushes (customer names and
 * all) until someone else happened to sign in on it. Scoped to the caller's own row, so a token
 * someone else registered since is left alone. Idempotent.
 */
export async function removeDeviceToken(ownerType: "USER" | "DRIVER", ownerId: string, expoPushToken: string) {
  const { count } = await prisma.deviceToken.deleteMany({ where: { ownerType, ownerId, expoPushToken } });
  return { removed: count };
}
