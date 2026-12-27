import { AuditAction, DriverStatus, DriverVerificationStatus, type Driver } from "@prisma/client";

import { prisma } from "../../config/prisma";
import { getRedisClient } from "../../config/redis";
import { ApiError } from "../../utils/ApiError";
import { createAuditLog } from "../audit/audit.service";
import { uploadImageToCloudinary } from "../uploads/uploads.service";
import { hasAllPapers, isoDate, isPedalCycle, licenceState, todayInIndia } from "./licence-validity";
import { nameSimilarity } from "../../services/google-places.service";
import { tellAdminsAboutPapers, tellAdminsAboutUncheckedPhoto } from "../../services/driver-notices.service";
import { assessVehiclePhoto, extractLicenseFields, isReplicateConfigured, type LicenseOcrResult } from "../../services/replicate.service";

/** The photo says 2031-05-20, the driver may type 20/05/2031. */
const sameDate = (a: string | null, b: string | null) =>
  (isoDate(a) ?? normalizeForCompare(a)) === (isoDate(b) ?? normalizeForCompare(b));

function normalizeForCompare(value: string | null | undefined): string {
  return (value ?? "").trim().toLowerCase().replace(/\s+/g, " ");
}

// Vision-model OCR reads are not perfectly deterministic — two independent calls on the exact
// same license photo can disagree on a field (confirmed live: dob/licenseNumber differed across
// consecutive calls on the same test image). Re-running OCR from scratch in /license/confirm to
// diff against it meant a driver could submit exactly what /license told them and still get
// spuriously FLAGGED_MISMATCH from the *second* call's different reading. Fix: cache the first
// call's extraction in Redis (short TTL, one-time use, keyed by driver+photoUrl so a stale/
// mismatched cache entry is never used) and diff /confirm against that instead of a fresh call.
// This doesn't weaken the identity check — it's still a genuine independent extraction from the
// real photo, just the first one instead of a flakier second one — and it saves a Replicate call.
// Redis is optional infra here (unlike OTP codes, which fail closed without it): if it's
// unavailable or the cache entry is missing/expired/mismatched, /confirm falls back to running
// OCR fresh, exactly like before this fix.
const LICENSE_OCR_DRAFT_TTL_SECONDS = 30 * 60;

function licenseOcrDraftKey(driverId: string) {
  return `driver-license-ocr-draft:${driverId}`;
}

interface LicenseOcrDraft {
  photoUrl: string;
  extracted: LicenseOcrResult["extracted"];
  clarityOk: boolean;
}

async function cacheLicenseOcrDraft(driverId: string, draft: LicenseOcrDraft) {
  const redis = getRedisClient();
  if (!redis) return;

  await redis.set(licenseOcrDraftKey(driverId), JSON.stringify(draft), "EX", LICENSE_OCR_DRAFT_TTL_SECONDS);
}

/** Returns the cached first-pass OCR draft only if it matches the photo being confirmed; consumes it (one-time use) either way it's found. */
async function takeLicenseOcrDraft(driverId: string, photoUrl: string): Promise<LicenseOcrDraft | null> {
  const redis = getRedisClient();
  if (!redis) return null;

  const key = licenseOcrDraftKey(driverId);
  const raw = await redis.get(key);
  if (!raw) return null;

  await redis.del(key);

  try {
    const draft = JSON.parse(raw) as LicenseOcrDraft;
    return draft.photoUrl === photoUrl ? draft : null;
  } catch {
    return null;
  }
}

async function getDriverOrThrow(driverId: string) {
  const driver = await prisma.driver.findUnique({ where: { id: driverId } });
  if (!driver) {
    throw ApiError.notFound("Driver not found");
  }
  return driver;
}

/** After a waiting driver sent something: tells the admins once it answers them, or once everything is there. */
async function noteNewPapers(before: Driver, isLicence: boolean) {
  if (before.status !== DriverStatus.PENDING_VERIFICATION) return;
  const { count } = await prisma.driver.updateMany({
    where: { id: before.id, reviewAskedAt: { not: null }, reviewAnsweredAt: null },
    data: { reviewAnsweredAt: new Date() },
  });
  if (count > 0) {
    void tellAdminsAboutPapers(before, before.reviewNote ?? "");
    return;
  }
  // The licence photo itself was saved a step earlier: `licenseNumber` tells whether it was ever finished.
  const wasComplete = hasAllPapers(before) && (isPedalCycle(before.vehicleType) || !isLicence || before.licenseNumber !== null);
  const now = await prisma.driver.findUnique({ where: { id: before.id } });
  if (!wasComplete && now && hasAllPapers(now)) void tellAdminsAboutPapers(now, null);
}

export interface DriverVerificationStatusResult {
  vehicleType: string;
  vehicleNumber: string;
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
  /** Until when the licence counts; null when the day can't be read. */
  licence: ReturnType<typeof licenceState>;
  onboardingVerificationStatus: DriverVerificationStatus;
  needsLicence: boolean;
  /** What the admin asked a waiting driver to fix. */
  reviewNote: string | null;
  /** Every photo this driver has to give is here: a new phone need not ask again. */
  documentsOnFile: boolean;
}

/**
 * GET /driver/verification/status — read-only snapshot of everything the onboarding vehicle/
 * license steps (VehiclePhotoStep/LicenseVerificationStep) have written to this driver's record so
 * far. Added for the driver app's "Documents" screen (Round 2 UI overhaul) so a driver can review
 * what's on file and re-verify a document post-onboarding without re-running the whole onboarding
 * flow — reuses the exact same upload/verify endpoints below, this just adds the missing "what do
 * I currently have on file" read.
 */
export async function getDriverVerificationStatus(driverId: string): Promise<DriverVerificationStatusResult> {
  const driver = await getDriverOrThrow(driverId);

  return {
    vehicleType: driver.vehicleType,
    vehicleNumber: driver.vehicleNumber,
    vehiclePhotoUrl: driver.vehiclePhotoUrl,
    vehiclePlateNumber: driver.vehiclePlateNumber,
    vehiclePlateVerified: driver.vehiclePlateVerified,
    vehiclePhotoClarityOk: driver.vehiclePhotoClarityOk,
    licensePhotoUrl: driver.licensePhotoUrl,
    licenseNumber: driver.licenseNumber,
    licenseHolderName: driver.licenseHolderName,
    licenseDob: driver.licenseDob,
    licenseExpiry: driver.licenseExpiry,
    licenseVerified: driver.licenseVerified,
    licenseMatchScore: driver.licenseMatchScore,
    licence: licenceState(driver),
    onboardingVerificationStatus: driver.onboardingVerificationStatus,
    needsLicence: !isPedalCycle(driver.vehicleType),
    documentsOnFile: hasAllPapers(driver),
    reviewNote: driver.reviewAskedAt && !driver.reviewAnsweredAt ? driver.reviewNote : null,
  };
}

export interface VehiclePhotoVerificationResult {
  verified: boolean;
  clarityOk: boolean;
  plateDetected: boolean;
  plateText: string | null;
  photoUrl: string;
  reasons: string[];
}

/** Null when the photo reader is down. */
async function readPhoto<T>(read: () => Promise<T>): Promise<T | null> {
  if (!isReplicateConfigured()) return null;
  return read().catch((error: unknown) => {
    if (error instanceof ApiError && error.statusCode === 503) return null;
    throw error;
  });
}

/** POST /driver/verification/vehicle-photo. Null: the photo is saved, and an admin looks at it because the reader is down. */
export async function verifyDriverVehiclePhoto(
  driverId: string,
  file: { buffer: Buffer; originalname: string },
): Promise<VehiclePhotoVerificationResult | null> {
  const driver = await getDriverOrThrow(driverId);

  const upload = await uploadImageToCloudinary({
    fileBuffer: file.buffer,
    originalFilename: file.originalname,
    scope: "general",
    ownerId: `driver-${driverId}`,
  });

  const assessment = await readPhoto(() => assessVehiclePhoto(upload.url));
  if (!assessment) {
    await prisma.driver.update({
      where: { id: driverId },
      data: {
        vehiclePhotoUrl: upload.url,
        vehiclePlateNumber: null,
        vehiclePlateVerified: false,
        vehiclePhotoClarityOk: null,
        onboardingVerificationStatus: DriverVerificationStatus.PENDING_VERIFICATION,
      },
    });
    const askedBefore = driver.vehiclePhotoUrl && !driver.vehiclePlateVerified && driver.vehiclePhotoClarityOk === null;
    if (!askedBefore) void tellAdminsAboutUncheckedPhoto(driver, "vehicle");
    await noteNewPapers(driver, false);
    return null;
  }
  const cycle = isPedalCycle(driver.vehicleType);
  // A bicycle has no number plate, and its rider needs no licence.
  const verified = assessment.clarityOk && (cycle || assessment.plateDetected);

  const onboardingVerificationStatus =
    verified && (cycle || driver.licenseVerified)
      ? DriverVerificationStatus.VERIFIED
      : verified
        ? DriverVerificationStatus.PENDING_VERIFICATION
        : DriverVerificationStatus.FLAGGED_MISMATCH;

  await prisma.driver.update({
    where: { id: driverId },
    data: {
      vehiclePhotoUrl: upload.url,
      vehiclePlateNumber: assessment.plateText,
      vehiclePlateVerified: verified,
      vehiclePhotoClarityOk: assessment.clarityOk,
      onboardingVerificationStatus,
    },
  });

  await noteNewPapers(driver, false);

  await createAuditLog(prisma, {
    action: AuditAction.DRIVER_VEHICLE_VERIFY,
    entityType: "Driver",
    entityId: driverId,
    after: { verified, plateText: assessment.plateText, onboardingVerificationStatus },
    meta: { driverId },
  });

  return {
    verified,
    clarityOk: assessment.clarityOk,
    plateDetected: assessment.plateDetected,
    plateText: assessment.plateText,
    photoUrl: upload.url,
    reasons: assessment.reasons,
  };
}

export interface LicenseOcrResponse {
  extracted: {
    name: string | null;
    licenseNumber: string | null;
    dob: string | null;
    expiry: string | null;
  };
  clarityOk: boolean;
  photoUrl: string;
  reasons: string[];
}

/**
 * POST /driver/verification/license. Null: the photo is saved, and an admin looks at it because the
 * reader is down. Uploads the photo and runs OCR only; deliberately does NOT persist licenseVerified/onboardingVerificationStatus
 * here (see driver-verification.route.ts comment) — that only happens once the driver reviews/
 * corrects the autofilled form and calls /license/confirm below with the final values.
 */
export async function ocrDriverLicense(
  driverId: string,
  file: { buffer: Buffer; originalname: string },
): Promise<LicenseOcrResponse | null> {
  const driver = await getDriverOrThrow(driverId);

  const upload = await uploadImageToCloudinary({
    fileBuffer: file.buffer,
    originalFilename: file.originalname,
    scope: "general",
    ownerId: `driver-${driverId}`,
  });

  const ocr = await readPhoto(() => extractLicenseFields(upload.url));
  if (!ocr) {
    await prisma.driver.update({
      where: { id: driverId },
      data: { licensePhotoUrl: upload.url, licenseVerified: false, licenseMatchScore: null, onboardingVerificationStatus: DriverVerificationStatus.PENDING_VERIFICATION },
    });
    const askedBefore = driver.licensePhotoUrl && !driver.licenseVerified && driver.onboardingVerificationStatus === DriverVerificationStatus.PENDING_VERIFICATION;
    if (!askedBefore) void tellAdminsAboutUncheckedPhoto(driver, "licence");
    await noteNewPapers(driver, true);
    return null;
  }

  // Store the photo URL immediately (so it survives even if the driver abandons the flow before
  // confirming) but leave licenseVerified/licenseNumber/etc. untouched until /license/confirm —
  // those are the "possibly user-edited" final values, not this raw OCR read.
  await prisma.driver.update({
    where: { id: driverId },
    data: { licensePhotoUrl: upload.url },
  });

  // Cache this extraction so /license/confirm can diff against it instead of re-running OCR
  // (which isn't deterministic across calls — see LICENSE_OCR_DRAFT_TTL_SECONDS comment above).
  await cacheLicenseOcrDraft(driverId, { photoUrl: upload.url, extracted: ocr.extracted, clarityOk: ocr.clarityOk });

  return {
    extracted: ocr.extracted,
    clarityOk: ocr.clarityOk,
    photoUrl: upload.url,
    reasons: ocr.reasons,
  };
}

export interface ConfirmLicenseResult {
  verified: boolean;
  matchScore: number;
  mismatches: string[];
  /** The licence is no longer valid: the day it ended. */
  endedOn: string | null;
}

const MATCH_SCORE_VERIFIED_THRESHOLD = 0.75;

// name + licenseNumber are the two fields that actually identify *this* license as belonging to
// *this* driver — dob/expiry matching too is good corroborating signal but must never be enough
// on its own to offset a wrong name or license number. Without this, 3-of-4 fields matching
// (score 0.75, clearing the threshold above) would let a wrong name through as long as license
// number/dob/expiry happened to match, which defeats the point of identity verification. Confirmed
// live 2026-08-02: before this fix, submitting a fabricated name against someone else's real
// license photo (correct number/dob/expiry) returned verified:true.
const REQUIRED_MATCH_FIELDS = ["name", "licenseNumber"];

/**
 * POST /driver/verification/license/confirm — gated by requireReplicateConfigured upstream.
 * Diffs the (possibly corrected) submitted values field-by-field against an independent OCR
 * extraction of the same photo, and persists the final result. Prefers the extraction already
 * cached from the driver's own /license call (see takeLicenseOcrDraft above) over running OCR
 * again — a second fresh call on the same image isn't guaranteed to agree with the first
 * (vision-model nondeterminism), which previously could flag a truthful resubmission as a
 * mismatch. Falls back to a fresh OCR call if no matching cached draft exists (expired, Redis
 * unavailable, or the driver is confirming a different photoUrl than they last ran /license on).
 */
export async function confirmDriverLicense(
  driverId: string,
  input: { name: string; licenseNumber: string; dob: string; expiry: string; photoUrl: string },
): Promise<ConfirmLicenseResult> {
  const driver = await getDriverOrThrow(driverId);

  const cachedDraft = await takeLicenseOcrDraft(driverId, input.photoUrl);
  const ocr = cachedDraft ?? (await extractLicenseFields(input.photoUrl));

  const fieldChecks: Array<{ field: string; matches: boolean }> = [
    {
      field: "name",
      matches: nameSimilarity(input.name, ocr.extracted.name ?? "") >= 0.5,
    },
    {
      field: "licenseNumber",
      matches: normalizeForCompare(input.licenseNumber) === normalizeForCompare(ocr.extracted.licenseNumber),
    },
    {
      field: "dob",
      matches: sameDate(input.dob, ocr.extracted.dob),
    },
    {
      field: "expiry",
      matches: sameDate(input.expiry, ocr.extracted.expiry),
    },
  ];

  const mismatches = fieldChecks.filter((check) => !check.matches).map((check) => check.field);
  const matchScore = (fieldChecks.length - mismatches.length) / fieldChecks.length;
  const requiredFieldsMatch = REQUIRED_MATCH_FIELDS.every((field) => !mismatches.includes(field));

  // A licence that has ended doesn't count, and typing a later day than the photo shows doesn't
  // make it valid. When the photo was misread, an admin puts the day right (setDriverLicenceDate).
  const today = todayInIndia();
  const typed = isoDate(input.expiry);
  const read = isoDate(ocr.extracted.expiry);
  const expiry = typed && read && read < today && typed > read ? read : (typed ?? input.expiry);
  const endedOn = isoDate(expiry) && expiry < today ? expiry : null;
  const verified = ocr.clarityOk && requiredFieldsMatch && matchScore >= MATCH_SCORE_VERIFIED_THRESHOLD && !endedOn;

  const onboardingVerificationStatus =
    verified && driver.vehiclePlateVerified
      ? DriverVerificationStatus.VERIFIED
      : verified
        ? DriverVerificationStatus.PENDING_VERIFICATION
        : DriverVerificationStatus.FLAGGED_MISMATCH;

  await prisma.driver.update({
    where: { id: driverId },
    data: {
      licensePhotoUrl: input.photoUrl,
      licenseNumber: input.licenseNumber,
      licenseHolderName: input.name,
      licenseDob: input.dob,
      licenseExpiry: expiry,
      licenseVerified: verified,
      licenseMatchScore: matchScore,
      onboardingVerificationStatus,
    },
  });

  await noteNewPapers(driver, true);

  await createAuditLog(prisma, {
    action: AuditAction.DRIVER_LICENSE_VERIFY,
    entityType: "Driver",
    entityId: driverId,
    after: { verified, matchScore, mismatches, endedOn, onboardingVerificationStatus },
    meta: { driverId },
  });

  return { verified, matchScore, mismatches, endedOn };
}
