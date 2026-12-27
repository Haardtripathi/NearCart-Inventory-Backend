import { AuditAction, DriverStatus, DriverVerificationStatus, LanguageCode, Prisma } from "@prisma/client";

import { prisma } from "../../config/prisma";
import type { LocaleContext } from "../../utils/localization";
import { serializeLocalizedEntity } from "../../utils/localization";
import { mergeTranslationsForUpdate, upsertTranslations } from "../../utils/translations";
import { toJsonValue, toNullableJsonValue } from "../../utils/json";
import { slugify } from "../../utils/slug";
import { enrichWithAutoTranslations } from "../../utils/autoTranslate";
import { ApiError } from "../../utils/ApiError";
import { buildPagination, getPagination } from "../../utils/pagination";
import { createAuditLog } from "../audit/audit.service";
import { tellDriverAboutDecision } from "../../services/driver-notices.service";
import { DELETED_DRIVER_PHONE_PREFIX } from "../driver-auth/driver-account-deletion.service";
import {
  notifyStaffOfSuspendedDriverDeliveries,
  releaseDriverPrePickupOrders,
} from "../driver-orders/driver-orders.service";
import { driverRatings } from "../drivers/driver-ratings.service";
import { dayText, hasAllPapers, isoDate, isPedalCycle, licenceState, todayInIndia } from "../driver-verification/licence-validity";
import { sendPushToDriver } from "../../services/push-notification.service";

interface IndustryTranslationInput {
  language: LanguageCode;
  name: string;
  description?: string;
}

function serializeIndustry(
  industry: Awaited<ReturnType<typeof getIndustryWithTranslations>>,
  localeContext: LocaleContext,
) {
  return serializeLocalizedEntity(industry, localeContext);
}

async function getIndustryWithTranslations(industryId: string) {
  return prisma.industry.findUniqueOrThrow({
    where: {
      id: industryId,
    },
    include: {
      translations: {
        orderBy: {
          language: "asc",
        },
      },
    },
  });
}

export async function listIndustries(localeContext: LocaleContext) {
  const industries = await prisma.industry.findMany({
    orderBy: {
      name: "asc",
    },
    include: {
      translations: {
        orderBy: {
          language: "asc",
        },
      },
    },
  });

  return industries.map((industry) => serializeIndustry(industry, localeContext));
}

export async function createIndustry(input: {
  code: string;
  name: string;
  description?: string;
  isActive?: boolean;
  defaultFeatures: Record<string, unknown>;
  defaultSettings?: unknown;
  customFieldDefinitions?: unknown;
  translations?: IndustryTranslationInput[];
}, localeContext: LocaleContext) {
  const translations = await enrichWithAutoTranslations<IndustryTranslationInput>({
    baseName: input.name,
    baseDescription: input.description,
    existingTranslations: input.translations,
  });

  const industry = await prisma.$transaction(async (tx) => {
    const created = await tx.industry.create({
      data: {
        code: slugify(input.code).replace(/-/g, "_"),
        name: input.name.trim(),
        description: input.description?.trim(),
        isActive: input.isActive ?? true,
        defaultFeatures: toJsonValue(input.defaultFeatures)!,
        defaultSettings: toNullableJsonValue(input.defaultSettings),
        customFieldDefinitions: toNullableJsonValue(input.customFieldDefinitions),
      },
    });

    if (translations.length) {
      await tx.industryTranslation.createMany({
        data: translations.map((translation) => ({
          industryId: created.id,
          language: translation.language,
          name: translation.name.trim(),
          description: translation.description?.trim() ?? null,
        })),
      });
    }

    return created;
  });

  return serializeIndustry(await getIndustryWithTranslations(industry.id), localeContext);
}

export async function updateIndustry(
  industryId: string,
  input: Partial<{
    code: string;
    name: string;
    description: string;
    isActive: boolean;
    defaultFeatures: Record<string, unknown>;
    defaultSettings: unknown;
    customFieldDefinitions: unknown;
    translations: IndustryTranslationInput[];
  }>,
  localeContext: LocaleContext,
) {
  const existing = await getIndustryWithTranslations(industryId);
  const translations = await enrichWithAutoTranslations<IndustryTranslationInput>({
    baseName: input.name ?? existing.name,
    baseDescription: input.description ?? existing.description ?? undefined,
    existingTranslations: mergeTranslationsForUpdate(
      existing.translations.map((translation) => ({
        language: translation.language,
        name: translation.name,
        description: translation.description ?? undefined,
      })),
      input.translations,
    ),
  });

  await prisma.$transaction(async (tx) => {
    await tx.industry.update({
      where: { id: industryId },
      data: {
        ...(input.code ? { code: slugify(input.code).replace(/-/g, "_") } : {}),
        ...(input.name ? { name: input.name.trim() } : {}),
        ...(input.description !== undefined ? { description: input.description?.trim() || null } : {}),
        ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
        ...(input.defaultFeatures ? { defaultFeatures: toJsonValue(input.defaultFeatures)! } : {}),
        ...(input.defaultSettings !== undefined ? { defaultSettings: toNullableJsonValue(input.defaultSettings) } : {}),
        ...(input.customFieldDefinitions !== undefined
          ? { customFieldDefinitions: toNullableJsonValue(input.customFieldDefinitions) }
          : {}),
      },
    });

    await upsertTranslations({
      entries: translations,
      listExisting: () =>
        tx.industryTranslation.findMany({
          where: {
            industryId,
          },
          select: {
            id: true,
            language: true,
          },
        }),
      create: (translation) =>
        tx.industryTranslation.create({
          data: {
            industryId,
            language: translation.language,
            name: translation.name.trim(),
            description: translation.description?.trim() ?? null,
          },
        }),
      update: (existing, translation) =>
        tx.industryTranslation.update({
          where: {
            id: existing.id,
          },
          data: {
            name: translation.name.trim(),
            description: translation.description?.trim() ?? null,
          },
        }),
    });
  });

  return serializeIndustry(await getIndustryWithTranslations(industryId), localeContext);
}

export function serializeDriver(driver: {
  id: string;
  fullName: string;
  phone: string;
  email: string | null;
  vehicleType: string;
  vehicleNumber: string;
  status: DriverStatus;
  createdAt: Date;
  updatedAt: Date;
  // Bug found live 2026-08-15: this function silently dropped every onboarding-verification
  // field (vehicle photo/plate, license photo/number/holder/expiry, match score, overall
  // onboarding status) even though `prisma.driver.findMany()` (no `select`) already returns them
  // — a platform admin verifying a driver had no way to actually see the uploaded documents.
  vehiclePhotoUrl: string | null;
  vehiclePlateNumber: string | null;
  vehiclePlateVerified: boolean;
  vehiclePhotoClarityOk: boolean | null;
  licensePhotoUrl: string | null;
  licenseNumber: string | null;
  licenseHolderName: string | null;
  licenseDob: string | null;
  licenseExpiry: string | null;
  licenseVerified: boolean;
  licenseMatchScore: number | null;
  onboardingVerificationStatus: string;
  reviewNote: string | null;
  reviewAskedAt: Date | null;
  reviewAnsweredAt: Date | null;
  // Shop-owned drivers (2026-09-24): only the list query includes it.
  shopBranch?: { name: string; organization: { name: string } } | null;
}) {
  return {
    shop: driver.shopBranch
      ? { branchName: driver.shopBranch.name, shopName: driver.shopBranch.organization.name }
      : null,
    id: driver.id,
    fullName: driver.fullName,
    phone: driver.phone,
    email: driver.email,
    vehicleType: driver.vehicleType,
    vehicleNumber: driver.vehicleNumber,
    status: driver.status,
    createdAt: driver.createdAt,
    updatedAt: driver.updatedAt,
    vehiclePhotoUrl: driver.vehiclePhotoUrl,
    vehiclePlateNumber: driver.vehiclePlateNumber,
    vehiclePlateVerified: driver.vehiclePlateVerified,
    vehiclePhotoClarityOk: driver.vehiclePhotoClarityOk,
    licensePhotoUrl: driver.licensePhotoUrl,
    licenseNumber: driver.licenseNumber,
    licenseHolderName: driver.licenseHolderName,
    licenseDob: driver.licenseDob,
    licenseExpiry: driver.licenseExpiry,
    licence: licenceState(driver),
    licenseVerified: driver.licenseVerified,
    licenseMatchScore: driver.licenseMatchScore,
    onboardingVerificationStatus: driver.onboardingVerificationStatus,
    papersComplete: hasAllPapers(driver),
    // Whose turn it is while the sign-up waits: the driver's, until they send something new.
    fixing: driver.status === DriverStatus.PENDING_VERIFICATION && driver.reviewAskedAt !== null && driver.reviewAnsweredAt === null,
    reviewNote: driver.reviewNote,
    reviewAskedAt: driver.reviewAskedAt,
    reviewAnsweredAt: driver.reviewAnsweredAt,
  };
}

const plain = (text: string | null) => text?.replace(/[^a-z0-9]/gi, "").toUpperCase() ?? "";

/** What an admin should know before approving: a suspended driver who signed up again, or somebody too young. */
export async function driverWarnings(drivers: Array<{ id: string; vehicleType: string; vehicleNumber: string; licenseNumber: string | null; licenseDob: string | null }>) {
  const others = await prisma.driver.findMany({ select: { id: true, fullName: true, status: true, vehicleNumber: true, licenseNumber: true } });
  return new Map(
    drivers.map((driver) => {
      const same = (what: "licenseNumber" | "vehicleNumber", words: string) =>
        // A few letters are a typing test, not a number plate.
        plain(driver[what]).length < 6
          ? []
          : others
              .filter((other) => other.id !== driver.id && plain(other[what]) === plain(driver[what]))
              .map((other) => `${words} as ${other.fullName}${other.status === DriverStatus.SUSPENDED ? ", who is suspended" : ""}`);
      const born = isoDate(driver.licenseDob);
      const birthday18 = born ? `${Number(born.slice(0, 4)) + 18}${born.slice(4)}` : null;
      return [
        driver.id,
        [
          ...same("licenseNumber", "Same licence number"),
          ...(isPedalCycle(driver.vehicleType) ? [] : same("vehicleNumber", "Same vehicle number")),
          ...(birthday18 && birthday18 > todayInIndia() ? ["Under 18, by the licence"] : []),
        ],
      ] as const;
    }),
  );
}

/** Drivers who can't go online because their licence has ended. The day is stored as text. */
async function driversWithEndedLicence() {
  const drivers = await prisma.driver.findMany({
    where: { status: { not: DriverStatus.SUSPENDED }, licenseExpiry: { not: null } },
    select: { id: true, vehicleType: true, licenseExpiry: true },
  });
  return drivers.filter((driver) => licenceState(driver)?.ended).map((driver) => driver.id);
}

export async function listPlatformDrivers(query: { page: number; limit: number; search?: string; status?: DriverStatus; licence?: "ENDED"; fixing?: boolean; online?: boolean }) {
  const { page, limit, skip } = getPagination(query.page, query.limit);
  const where: Prisma.DriverWhereInput = {
    ...(query.status ? { status: query.status } : {}),
    ...(query.licence ? { id: { in: await driversWithEndedLicence() } } : {}),
    ...(query.online ? { isAvailableForAssignment: true, status: DriverStatus.VERIFIED } : {}),
    ...(query.fixing === undefined
      ? {}
      : query.fixing
        ? { reviewAskedAt: { not: null }, reviewAnsweredAt: null }
        : { OR: [{ reviewAskedAt: null }, { reviewAnsweredAt: { not: null } }] }),
    ...(query.search
      ? { AND: [{ OR: (["fullName", "phone", "email", "vehicleNumber", "licenseNumber"] as const).map((field) => ({ [field]: { contains: query.search } })) }] }
      : {}),
    // A driver who deleted the account is only a placeholder for past deliveries.
    NOT: { phone: { startsWith: DELETED_DRIVER_PHONE_PREFIX } },
  };

  const [items, totalItems] = await prisma.$transaction([
    prisma.driver.findMany({
      where,
      // Waiting drivers first: the status is stored as text, and PENDING_VERIFICATION sorts first.
      // `id` tie-breaker: seeded/bulk drivers share a createdAt, and offset paging over ties skips
      // or repeats rows between pages.
      orderBy: [{ status: "asc" }, { createdAt: "desc" }, { id: "asc" }],
      skip,
      take: limit,
      include: { shopBranch: { select: { name: true, organization: { select: { name: true } } } } },
    }),
    prisma.driver.count({ where }),
  ]);

  const [ratings, warnings] = await Promise.all([driverRatings(items.map((driver) => driver.id)), driverWarnings(items)]);
  return {
    items: items.map((driver) => ({ ...serializeDriver(driver), rating: ratings.get(driver.id) ?? null, warnings: [...new Set(warnings.get(driver.id))] })),
    pagination: buildPagination(page, limit, totalItems),
  };
}

export async function getDriverOrThrow(driverId: string) {
  const driver = await prisma.driver.findUnique({ where: { id: driverId } });

  if (!driver) {
    throw ApiError.notFound("Driver not found");
  }

  return driver;
}

export async function verifyPlatformDriver(actorUserId: string, driverId: string) {
  const driver = await getDriverOrThrow(driverId);

  const updated = await prisma.driver.update({
    where: { id: driverId },
    data: {
      status: DriverStatus.VERIFIED,
      reviewNote: null,
      reviewAskedAt: null,
      reviewAnsweredAt: null,
      // The admin looked at the photos: a reader that couldn't make them out no longer counts.
      ...(driver.vehiclePhotoUrl ? { vehiclePlateVerified: true } : {}),
      ...(driver.licensePhotoUrl && !licenceState(driver)?.ended ? { licenseVerified: true } : {}),
      ...(hasAllPapers(driver) && !licenceState(driver)?.ended ? { onboardingVerificationStatus: DriverVerificationStatus.VERIFIED } : {}),
    },
  });

  await createAuditLog(prisma, {
    actorUserId,
    action: AuditAction.DRIVER_VERIFY,
    entityType: "Driver",
    entityId: driver.id,
    before: { status: driver.status },
    after: { status: updated.status },
    meta: { summary: `Approved driver ${driver.fullName}` },
  });

  if (driver.status !== DriverStatus.VERIFIED) {
    void tellDriverAboutDecision(updated, driver.status === DriverStatus.SUSPENDED ? "ACTIVE_AGAIN" : "APPROVED");
  }

  return serializeDriver(updated);
}

/** An admin looked at the licence and types until when it is valid: the reader sometimes gets it wrong. */
export async function setDriverLicenceDate(actorUserId: string, driverId: string, validUntil: string) {
  const driver = await getDriverOrThrow(driverId);
  const endsOn = isoDate(validUntil);
  if (!endsOn) throw ApiError.badRequest("Type the day like 20/05/2031.");
  const wasEnded = licenceState(driver)?.ended ?? false;
  const valid = endsOn >= todayInIndia();
  const updated = await prisma.driver.update({
    where: { id: driverId },
    data: {
      licenseExpiry: endsOn,
      ...(valid
        ? {
            licenseVerified: true,
            onboardingVerificationStatus: driver.vehiclePlateVerified ? DriverVerificationStatus.VERIFIED : DriverVerificationStatus.PENDING_VERIFICATION,
          }
        : { licenseVerified: false }),
    },
  });
  await createAuditLog(prisma, {
    actorUserId,
    action: AuditAction.DRIVER_LICENSE_VERIFY,
    entityType: "Driver",
    entityId: driverId,
    before: { licenseExpiry: driver.licenseExpiry },
    after: { licenseExpiry: endsOn },
  });
  if (wasEnded && valid) {
    void sendPushToDriver(driverId, {
      title: "Your driving licence is fine",
      body: `Valid until ${dayText(endsOn)}. You can go online again.`,
      data: { type: "LICENCE_OK" },
      channelId: "order_alert",
    }).catch(() => undefined);
  }
  return serializeDriver(updated);
}

// Contract fixed by the frontend/mobile clients ahead of this endpoint existing — see
// NearCart-Inventory/frontend's `src/types/platform.ts` (`PlatformOrganizationOverview`) and
// `src/features/platform/platform.api.ts`. One row per non-deleted organization with cheap
// activity signals a SUPER_ADMIN needs to pick/triage an org, not full org detail.
export async function listPlatformOrganizations() {
  const organizations = await prisma.organization.findMany({
    where: { deletedAt: null },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      name: true,
      slug: true,
      status: true,
      createdAt: true,
      _count: {
        select: {
          branches: true,
          memberships: true,
          salesOrders: true,
        },
      },
      salesOrders: {
        orderBy: { createdAt: "desc" },
        take: 1,
        select: { createdAt: true },
      },
    },
  });

  return organizations.map((organization) => ({
    id: organization.id,
    name: organization.name,
    slug: organization.slug,
    status: organization.status,
    createdAt: organization.createdAt.toISOString(),
    branchCount: organization._count.branches,
    memberCount: organization._count.memberships,
    salesOrderCount: organization._count.salesOrders,
    lastSalesOrderAt: organization.salesOrders[0]?.createdAt.toISOString() ?? null,
  }));
}

export async function suspendPlatformDriver(actorUserId: string, driverId: string, reason?: string) {
  const driver = await getDriverOrThrow(driverId);

  const updated = await prisma.driver.update({
    where: { id: driverId },
    data: { status: DriverStatus.SUSPENDED, isAvailableForAssignment: false, reviewNote: reason ?? null, reviewAskedAt: new Date(), reviewAnsweredAt: null },
  });

  // Their app is locked out from here on, so orders they haven't collected go back to dispatch.
  await releaseDriverPrePickupOrders(driverId);
  // Orders already in their hands can't be released: tell each shop to finish them by hand.
  await notifyStaffOfSuspendedDriverDeliveries(driverId);

  await createAuditLog(prisma, {
    actorUserId,
    action: AuditAction.DRIVER_SUSPEND,
    entityType: "Driver",
    entityId: driver.id,
    before: { status: driver.status },
    after: { status: updated.status },
    meta: { summary: `Suspended driver ${driver.fullName}`, reason },
  });

  if (driver.status !== DriverStatus.SUSPENDED) void tellDriverAboutDecision(updated, "SUSPENDED", reason);

  return serializeDriver(updated);
}

/** "Please fix this" sends the sign-up back to the driver; a refusal is final until an admin changes it. */
export async function askOrRejectDriver(actorUserId: string, driverId: string, decision: "ASK_FIX" | "REJECT", reason: string) {
  const driver = await getDriverOrThrow(driverId);
  if (driver.status === DriverStatus.VERIFIED || driver.status === DriverStatus.SUSPENDED) {
    throw ApiError.conflict("This driver is already approved. Suspend them instead, or change the details yourself.");
  }
  const asks = decision === "ASK_FIX";
  const updated = await prisma.driver.update({
    where: { id: driverId },
    data: {
      status: asks ? DriverStatus.PENDING_VERIFICATION : DriverStatus.REJECTED,
      reviewNote: reason,
      reviewAskedAt: new Date(),
      reviewAnsweredAt: null,
    },
  });
  await createAuditLog(prisma, {
    actorUserId,
    action: AuditAction.UPDATE,
    entityType: "Driver",
    entityId: driverId,
    before: { status: driver.status },
    after: { status: updated.status },
    meta: { summary: asks ? `Asked driver ${driver.fullName} to fix something` : `Turned down driver ${driver.fullName}`, reason },
  });
  void tellDriverAboutDecision(updated, asks ? "ASK_FIX" : "REJECTED", reason);
  return serializeDriver(updated);
}
