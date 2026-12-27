import { v2 as cloudinary, type UploadApiOptions, type UploadApiResponse } from "cloudinary";

import { env } from "../../config/env";
import { ApiError } from "../../utils/ApiError";

export const IMAGE_UPLOAD_SCOPES = [
  "general",
  "product",
  "category",
  "brand",
  "supplier",
  "customer",
  "branch",
  "master-catalog-item",
  "master-catalog-category",
] as const;

export type ImageUploadScope = (typeof IMAGE_UPLOAD_SCOPES)[number];

interface UploadImageOptions {
  fileBuffer: Buffer;
  originalFilename: string;
  scope: ImageUploadScope;
  ownerId: string;
  driverProof?: "pickup" | "delivery";
  /** A photo in an order chat: private, like the driver's photos. */
  chatPhoto?: boolean;
  /** A photo with an app problem or idea: private too. */
  feedbackPhoto?: boolean;
}

let configured = false;

function ensureCloudinaryConfigured() {
  if (!env.CLOUDINARY_CLOUD_NAME || !env.CLOUDINARY_API_KEY || !env.CLOUDINARY_API_SECRET) {
    throw new ApiError(503, "Image upload is not configured on the server");
  }

  if (!configured) {
    cloudinary.config({
      cloud_name: env.CLOUDINARY_CLOUD_NAME,
      api_key: env.CLOUDINARY_API_KEY,
      api_secret: env.CLOUDINARY_API_SECRET,
      secure: true,
    });
    configured = true;
  }
}

function evidencePhotoViewUrl(reference: string, purpose: "issue-photos" | "driver-pickup" | "driver-delivery" | "chat-photos" | "feedback-photos"): string | null {
  try {
    const url = new URL(reference);
    const [, cloud, resource, delivery, ...parts] = url.pathname.split("/");
    if (delivery !== "authenticated" || url.origin !== "https://res.cloudinary.com") return reference;
    if (cloud !== env.CLOUDINARY_CLOUD_NAME || resource !== "image" || url.search || url.hash || url.username || url.password) return null;
    if (/^v\d+$/.test(parts[0] ?? "")) parts.shift();
    const kind = parts.lastIndexOf(purpose);
    const trailingParts = purpose === "issue-photos" ? 4 : 2;
    if (kind < 0 || parts.length !== kind + trailingParts || !parts.every((part) => /^[\w.-]+$/.test(part))) return null;
    const file = parts.at(-1)!;
    if (!file.endsWith(".jpg")) return null;
    ensureCloudinaryConfigured();
    const storageKey = parts.join("/").slice(0, -4);
    return cloudinary.utils.private_download_url(storageKey, "jpg", {
      resource_type: "image", type: "authenticated", expires_at: Math.floor(Date.now() / 1000) + 900, attachment: false,
    });
  } catch {
    return null;
  }
}

export function casePhotoViewUrl(reference: string): string | null {
  return evidencePhotoViewUrl(reference, "issue-photos");
}

export function chatPhotoViewUrl(reference: string): string | null {
  return evidencePhotoViewUrl(reference, "chat-photos");
}

export function feedbackPhotoViewUrl(reference: string): string | null {
  return evidencePhotoViewUrl(reference, "feedback-photos");
}

export function driverPhotoViewUrls(raw: unknown, kind: "pickup" | "delivery", first?: string | null): string[] {
  const references = Array.isArray(raw) && raw.length ? raw : (first ? [first] : []);
  const urls = references.map((url) => typeof url === "string" ? evidencePhotoViewUrl(url, kind === "pickup" ? "driver-pickup" : "driver-delivery") : null);
  // Package mappings address these photos by index.
  return urls.every((url): url is string => url !== null) ? urls : [];
}

export function driverProofView(order: {
  pickupPhotoUrl?: string | null; pickupPhotoUrls?: unknown;
  deliveryProofPhotoUrl?: string | null; deliveryProofPhotoUrls?: unknown;
}) {
  const pickup = driverPhotoViewUrls(order.pickupPhotoUrls, "pickup", order.pickupPhotoUrl);
  const delivery = driverPhotoViewUrls(order.deliveryProofPhotoUrls, "delivery", order.deliveryProofPhotoUrl);
  return { pickupPhotoUrl: pickup[0] ?? null, pickupPhotoUrls: pickup, deliveryProofPhotoUrl: delivery[0] ?? null, deliveryProofPhotoUrls: delivery };
}

function sanitizePathSegment(value: string) {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, "-")
    .replace(/^-+|-+$/g, "") || "general";
}

/** Deletes an uploaded image by its URL. True when it is gone (including "was already gone"). */
export async function deleteCloudinaryImage(url: string): Promise<boolean> {
  ensureCloudinaryConfigured();
  const parsed = new URL(url);
  if (parsed.origin !== "https://res.cloudinary.com" || parsed.search || parsed.hash) return false;
  const match = /^\/([^/]+)\/image\/(upload|authenticated)\/(?:v\d+\/)?(.+)\.\w+$/.exec(parsed.pathname);
  if (!match || match[1] !== env.CLOUDINARY_CLOUD_NAME) return false;
  const type = match[2] === "authenticated" ? "authenticated" : "upload";
  const { result } = await cloudinary.uploader.destroy(decodeURIComponent(match[3]!), { type, invalidate: true });
  return result === "ok" || result === "not found";
}

const STORE_TRIES = 3;
/** Nothing moved on the connection for this long: it is dead. */
const STORE_IDLE_MS = 8_000;
const STORE_TOTAL_MS = 20_000;

function storeOnce(fileBuffer: Buffer, options: UploadApiOptions) {
  return new Promise<UploadApiResponse>((resolve, reject) => {
    // The library's own timeout starts only once it is connected.
    const timer = setTimeout(() => reject(new Error(`no answer in ${STORE_TOTAL_MS} ms`)), STORE_TOTAL_MS);
    const fail = (error: unknown) => {
      clearTimeout(timer);
      reject(error);
    };
    const stream = cloudinary.uploader.upload_stream({ ...options, timeout: STORE_IDLE_MS }, (error, result) => {
      if (error || !result?.secure_url || !result.public_id) return fail(error ?? new Error("empty answer"));
      clearTimeout(timer);
      resolve(result);
    });
    stream.on("error", fail);
    stream.end(fileBuffer);
  });
}

/** A connection that stalls is given up early and the photo is sent again; a photo Cloudinary refuses is not. */
async function storePhoto(fileBuffer: Buffer, options: UploadApiOptions): Promise<UploadApiResponse> {
  const size = `${Math.round(fileBuffer.length / 1024)} KB`;
  for (let attempt = 1; ; attempt += 1) {
    const startedAt = Date.now();
    try {
      const result = await storeOnce(fileBuffer, options);
      console.info(`[photo] stored ${size} in ${Date.now() - startedAt} ms, try ${attempt}`);
      return result;
    } catch (error) {
      const { message, http_code: code } = (error ?? {}) as { message?: string; http_code?: number };
      // Only the message: the error object can hold request details that don't belong in a log.
      console.warn(`[photo] storing ${size} failed after ${Date.now() - startedAt} ms, try ${attempt}: ${message ?? "unknown"}`);
      const refused = code !== undefined && code < 500 && code !== 499 && code !== 429;
      if (refused || attempt >= STORE_TRIES) throw ApiError.badRequest("Image upload failed");
    }
  }
}

export async function uploadImageToCloudinary({
  fileBuffer,
  originalFilename,
  scope,
  ownerId,
  driverProof,
  chatPhoto,
  feedbackPhoto,
}: UploadImageOptions) {
  ensureCloudinaryConfigured();
  const isPrivate = Boolean(driverProof || chatPhoto || feedbackPhoto);

  const folder = [
    env.CLOUDINARY_UPLOAD_FOLDER,
    sanitizePathSegment(ownerId),
    driverProof ? `driver-${driverProof}` : chatPhoto ? "chat-photos" : feedbackPhoto ? "feedback-photos" : sanitizePathSegment(scope),
  ].join("/");

  const result = await storePhoto(fileBuffer, {
    folder,
    resource_type: "image",
    ...(isPrivate ? { type: "authenticated", format: "jpg" } : {}),
    unique_filename: true,
    use_filename: true,
    overwrite: false,
  });
  return {
    publicId: result.public_id,
    url: isPrivate
      ? `https://res.cloudinary.com/${env.CLOUDINARY_CLOUD_NAME}/image/authenticated/${result.public_id}.jpg`
      : result.secure_url,
    width: result.width as number | undefined,
    height: result.height as number | undefined,
    format: result.format as string | undefined,
    bytes: result.bytes as number | undefined,
    originalFilename,
  };
}
