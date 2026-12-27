import { v2 as cloudinary } from "cloudinary";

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

function evidencePhotoViewUrl(reference: string, purpose: "issue-photos" | "driver-pickup" | "driver-delivery" | "chat-photos"): string | null {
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

export async function uploadImageToCloudinary({
  fileBuffer,
  originalFilename,
  scope,
  ownerId,
  driverProof,
  chatPhoto,
}: UploadImageOptions) {
  ensureCloudinaryConfigured();
  const isPrivate = Boolean(driverProof || chatPhoto);

  const folder = [
    env.CLOUDINARY_UPLOAD_FOLDER,
    sanitizePathSegment(ownerId),
    driverProof ? `driver-${driverProof}` : chatPhoto ? "chat-photos" : sanitizePathSegment(scope),
  ].join("/");

  return new Promise<{
    publicId: string;
    url: string;
    width?: number;
    height?: number;
    format?: string;
    bytes?: number;
    originalFilename: string;
  }>((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        folder,
        resource_type: "image",
        ...(isPrivate ? { type: "authenticated", format: "jpg" } : {}),
        unique_filename: true,
        use_filename: true,
        overwrite: false,
      },
      (error, result) => {
        if (error || !result?.secure_url || !result.public_id) {
          reject(ApiError.badRequest("Image upload failed", error));
          return;
        }

        resolve({
          publicId: result.public_id,
          url: isPrivate
            ? `https://res.cloudinary.com/${env.CLOUDINARY_CLOUD_NAME}/image/authenticated/${result.public_id}.jpg`
            : result.secure_url,
          width: result.width,
          height: result.height,
          format: result.format,
          bytes: result.bytes,
          originalFilename,
        });
      },
    );

    stream.on("error", (error) => reject(ApiError.badRequest("Image upload failed", error)));
    stream.end(fileBuffer);
  });
}
