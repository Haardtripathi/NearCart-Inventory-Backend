"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.isReplicateConfigured = isReplicateConfigured;
exports.assessShopPhoto = assessShopPhoto;
exports.assessVehiclePhoto = assessVehiclePhoto;
exports.extractLicenseFields = extractLicenseFields;
const ApiError_1 = require("../utils/ApiError");
/**
 * Switched off by the owner, 2026-12-27: nothing is sent to Replicate, even when a token is set. Shop,
 * vehicle and licence photos are saved and an admin checks them. To switch it on again, bring back the
 * commented lines here and in `runVisionPrompt`.
 */
function isReplicateConfigured() {
    return false;
    // return Boolean(env.REPLICATE_API_TOKEN);
}
// Replicate's `run()` resolves to whatever the model's output schema declares — often a string
// for LLM-shaped models, sometimes an array of string chunks that need joining (matches Replicate
// LLM streaming-style outputs). Normalize to one string, then pull the first {...} block out of
// it since instruct models frequently wrap JSON in prose or a ```json fence despite being asked
// not to.
// function coerceToText(output: unknown): string {
//   if (typeof output === "string") return output;
//   if (Array.isArray(output)) return output.join("");
//   return JSON.stringify(output);
// }
//
// function parseJsonFromModelOutput(output: unknown): ModelJsonResponse | null {
//   const text = coerceToText(output);
//   const match = text.match(/\{[\s\S]*\}/);
//   if (!match) return null;
//
//   try {
//     return JSON.parse(match[0]) as ModelJsonResponse;
//   } catch {
//     return null;
//   }
// }
// Cloudinary's secure_url points at the full-resolution original (a phone camera photo, often
// 3000x4000+ and several MB) — feeding that straight into a 13B vision model measurably slows
// inference on top of this community model's own cold-start latency. Downsize+compress on the fly
// via a Cloudinary URL transform before handing the image to Replicate; the stored original
// (used elsewhere for driver-profile/back-office display) is untouched.
// function toVisionModelUrl(imageUrl: string): string {
//   const marker = "/upload/";
//   const index = imageUrl.indexOf(marker);
//   if (index === -1) return imageUrl;
//
//   const insertAt = index + marker.length;
//   return `${imageUrl.slice(0, insertAt)}w_1024,c_limit,q_auto:good,f_auto/${imageUrl.slice(insertAt)}`;
// }
// yorickvp/llava-13b is a community model with no dedicated/warm hardware — a cold start plus
// inference can take minutes with no built-in ceiling from the Replicate SDK's `run()`, which
// previously just hung until *something else* gave up: the mobile client's 60s axios timeout, or
// (more often, and sooner) Render's own gateway, which severs the still-in-flight connection and
// hands the client a bare 502 with no useful body. Bounding the call ourselves means we always
// resolve first, on our terms, with the clean 503 below instead of an opaque gateway error.
// const VISION_MODEL_TIMEOUT_MS = 45_000;
async function runVisionPrompt(_imageUrl, _prompt) {
    throw ApiError_1.ApiError.serviceUnavailable("Photos are checked by NearCart, not automatically.");
    // let output: unknown;
    // try {
    //   output = await getClient().run(VISION_MODEL, {
    //     input: { image: toVisionModelUrl(_imageUrl), prompt: _prompt, max_tokens: 512 },
    //     signal: AbortSignal.timeout(VISION_MODEL_TIMEOUT_MS),
    //   });
    // } catch (error) {
    //   // Only the message: the error object holds the request, with our secret token in its headers.
    //   console.error("[replicate] Vision prediction failed:", error instanceof Error ? error.message.slice(0, 300) : "unknown");
    //   throw ApiError.serviceUnavailable("Photo verification service is temporarily unavailable. Please try again in a moment.");
    // }
    // return parseJsonFromModelOutput(output);
}
/**
 * Assesses shop-photo clarity and reads any visible shop-name text (e.g. a signboard) in the
 * photo. Used by POST /branches/:id/verification/photo.
 */
async function assessShopPhoto(imageUrl) {
    const prompt = `You are inspecting a photo submitted by a shop owner as proof of their physical shop
front. Answer strictly as JSON, no prose, no markdown fence, matching exactly this shape:
{"clarityOk": boolean, "nameDetectedInPhoto": string|null, "reason": string}
"clarityOk" is true only if the photo is in-focus, well-lit, and clearly shows a shop
front/storefront (not a blurry, dark, cropped, or unrelated image). "nameDetectedInPhoto" is the
shop/business name as written on any visible signboard or storefront text, or null if no legible
name text is visible. "reason" is a one-sentence explanation of your clarity judgement.`;
    const parsed = await runVisionPrompt(imageUrl, prompt);
    if (!parsed) {
        return {
            clarityOk: false,
            nameDetectedInPhoto: null,
            reasons: ["Could not interpret the verification model's response"],
        };
    }
    return {
        clarityOk: Boolean(parsed.clarityOk),
        nameDetectedInPhoto: typeof parsed.nameDetectedInPhoto === "string" ? parsed.nameDetectedInPhoto : null,
        reasons: [typeof parsed.reason === "string" ? parsed.reason : "Clarity/name-detection check completed"],
    };
}
/** Used by POST /driver/verification/vehicle-photo. */
async function assessVehiclePhoto(imageUrl) {
    const prompt = `You are inspecting a photo submitted by a delivery driver of their vehicle. Answer
strictly as JSON, no prose, no markdown fence, matching exactly this shape:
{"clarityOk": boolean, "plateDetected": boolean, "plateText": string|null, "reason": string}
"clarityOk" is true only if the photo is in-focus, well-lit, and clearly shows a vehicle.
"plateDetected" is true if a number plate is visible anywhere in the frame. "plateText" is the
number plate text exactly as it appears (uppercase, no extra spaces), or null if none is visible
or legible. "reason" is a one-sentence explanation.`;
    const parsed = await runVisionPrompt(imageUrl, prompt);
    if (!parsed) {
        return {
            clarityOk: false,
            plateDetected: false,
            plateText: null,
            reasons: ["Could not interpret the verification model's response"],
        };
    }
    return {
        clarityOk: Boolean(parsed.clarityOk),
        plateDetected: Boolean(parsed.plateDetected),
        plateText: typeof parsed.plateText === "string" ? parsed.plateText.trim().toUpperCase() : null,
        reasons: [typeof parsed.reason === "string" ? parsed.reason : "Clarity/plate-detection check completed"],
    };
}
/** Used by POST /driver/verification/license. */
async function extractLicenseFields(imageUrl) {
    const prompt = `You are reading a photo of a driving license document. Answer strictly as JSON, no
prose, no markdown fence, matching exactly this shape:
{"clarityOk": boolean, "name": string|null, "licenseNumber": string|null, "dob": string|null,
"expiry": string|null, "reason": string}
"clarityOk" is true only if the document photo is in-focus, well-lit, and not obscured/cropped so
that the text is legible. "name" is the license holder's full name as printed. "licenseNumber" is
the license/DL number exactly as printed. "dob" and "expiry" are dates in YYYY-MM-DD format if
determinable, otherwise null. Use null for any field you cannot read confidently — do not guess.
"reason" is a one-sentence explanation of your clarity judgement.`;
    const parsed = await runVisionPrompt(imageUrl, prompt);
    if (!parsed) {
        return {
            clarityOk: false,
            extracted: { name: null, licenseNumber: null, dob: null, expiry: null },
            reasons: ["Could not interpret the verification model's response"],
        };
    }
    return {
        clarityOk: Boolean(parsed.clarityOk),
        extracted: {
            name: typeof parsed.name === "string" ? parsed.name : null,
            licenseNumber: typeof parsed.licenseNumber === "string" ? parsed.licenseNumber : null,
            dob: typeof parsed.dob === "string" ? parsed.dob : null,
            expiry: typeof parsed.expiry === "string" ? parsed.expiry : null,
        },
        reasons: [typeof parsed.reason === "string" ? parsed.reason : "License OCR completed"],
    };
}
