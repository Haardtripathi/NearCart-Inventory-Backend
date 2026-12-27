"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.IMAGE_UPLOAD_SCOPES = void 0;
exports.casePhotoViewUrl = casePhotoViewUrl;
exports.chatPhotoViewUrl = chatPhotoViewUrl;
exports.driverPhotoViewUrls = driverPhotoViewUrls;
exports.driverProofView = driverProofView;
exports.deleteCloudinaryImage = deleteCloudinaryImage;
exports.uploadImageToCloudinary = uploadImageToCloudinary;
const cloudinary_1 = require("cloudinary");
const env_1 = require("../../config/env");
const ApiError_1 = require("../../utils/ApiError");
exports.IMAGE_UPLOAD_SCOPES = [
    "general",
    "product",
    "category",
    "brand",
    "supplier",
    "customer",
    "branch",
    "master-catalog-item",
    "master-catalog-category",
];
let configured = false;
function ensureCloudinaryConfigured() {
    if (!env_1.env.CLOUDINARY_CLOUD_NAME || !env_1.env.CLOUDINARY_API_KEY || !env_1.env.CLOUDINARY_API_SECRET) {
        throw new ApiError_1.ApiError(503, "Image upload is not configured on the server");
    }
    if (!configured) {
        cloudinary_1.v2.config({
            cloud_name: env_1.env.CLOUDINARY_CLOUD_NAME,
            api_key: env_1.env.CLOUDINARY_API_KEY,
            api_secret: env_1.env.CLOUDINARY_API_SECRET,
            secure: true,
        });
        configured = true;
    }
}
function evidencePhotoViewUrl(reference, purpose) {
    try {
        const url = new URL(reference);
        const [, cloud, resource, delivery, ...parts] = url.pathname.split("/");
        if (delivery !== "authenticated" || url.origin !== "https://res.cloudinary.com")
            return reference;
        if (cloud !== env_1.env.CLOUDINARY_CLOUD_NAME || resource !== "image" || url.search || url.hash || url.username || url.password)
            return null;
        if (/^v\d+$/.test(parts[0] ?? ""))
            parts.shift();
        const kind = parts.lastIndexOf(purpose);
        const trailingParts = purpose === "issue-photos" ? 4 : 2;
        if (kind < 0 || parts.length !== kind + trailingParts || !parts.every((part) => /^[\w.-]+$/.test(part)))
            return null;
        const file = parts.at(-1);
        if (!file.endsWith(".jpg"))
            return null;
        ensureCloudinaryConfigured();
        const storageKey = parts.join("/").slice(0, -4);
        return cloudinary_1.v2.utils.private_download_url(storageKey, "jpg", {
            resource_type: "image", type: "authenticated", expires_at: Math.floor(Date.now() / 1000) + 900, attachment: false,
        });
    }
    catch {
        return null;
    }
}
function casePhotoViewUrl(reference) {
    return evidencePhotoViewUrl(reference, "issue-photos");
}
function chatPhotoViewUrl(reference) {
    return evidencePhotoViewUrl(reference, "chat-photos");
}
function driverPhotoViewUrls(raw, kind, first) {
    const references = Array.isArray(raw) && raw.length ? raw : (first ? [first] : []);
    const urls = references.map((url) => typeof url === "string" ? evidencePhotoViewUrl(url, kind === "pickup" ? "driver-pickup" : "driver-delivery") : null);
    // Package mappings address these photos by index.
    return urls.every((url) => url !== null) ? urls : [];
}
function driverProofView(order) {
    const pickup = driverPhotoViewUrls(order.pickupPhotoUrls, "pickup", order.pickupPhotoUrl);
    const delivery = driverPhotoViewUrls(order.deliveryProofPhotoUrls, "delivery", order.deliveryProofPhotoUrl);
    return { pickupPhotoUrl: pickup[0] ?? null, pickupPhotoUrls: pickup, deliveryProofPhotoUrl: delivery[0] ?? null, deliveryProofPhotoUrls: delivery };
}
function sanitizePathSegment(value) {
    return value
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9-_]+/g, "-")
        .replace(/^-+|-+$/g, "") || "general";
}
/** Deletes an uploaded image by its URL. True when it is gone (including "was already gone"). */
async function deleteCloudinaryImage(url) {
    ensureCloudinaryConfigured();
    const parsed = new URL(url);
    if (parsed.origin !== "https://res.cloudinary.com" || parsed.search || parsed.hash)
        return false;
    const match = /^\/([^/]+)\/image\/(upload|authenticated)\/(?:v\d+\/)?(.+)\.\w+$/.exec(parsed.pathname);
    if (!match || match[1] !== env_1.env.CLOUDINARY_CLOUD_NAME)
        return false;
    const type = match[2] === "authenticated" ? "authenticated" : "upload";
    const { result } = await cloudinary_1.v2.uploader.destroy(decodeURIComponent(match[3]), { type, invalidate: true });
    return result === "ok" || result === "not found";
}
async function uploadImageToCloudinary({ fileBuffer, originalFilename, scope, ownerId, driverProof, chatPhoto, }) {
    ensureCloudinaryConfigured();
    const isPrivate = Boolean(driverProof || chatPhoto);
    const folder = [
        env_1.env.CLOUDINARY_UPLOAD_FOLDER,
        sanitizePathSegment(ownerId),
        driverProof ? `driver-${driverProof}` : chatPhoto ? "chat-photos" : sanitizePathSegment(scope),
    ].join("/");
    return new Promise((resolve, reject) => {
        const stream = cloudinary_1.v2.uploader.upload_stream({
            folder,
            resource_type: "image",
            ...(isPrivate ? { type: "authenticated", format: "jpg" } : {}),
            unique_filename: true,
            use_filename: true,
            overwrite: false,
        }, (error, result) => {
            if (error || !result?.secure_url || !result.public_id) {
                reject(ApiError_1.ApiError.badRequest("Image upload failed", error));
                return;
            }
            resolve({
                publicId: result.public_id,
                url: isPrivate
                    ? `https://res.cloudinary.com/${env_1.env.CLOUDINARY_CLOUD_NAME}/image/authenticated/${result.public_id}.jpg`
                    : result.secure_url,
                width: result.width,
                height: result.height,
                format: result.format,
                bytes: result.bytes,
                originalFilename,
            });
        });
        stream.on("error", (error) => reject(ApiError_1.ApiError.badRequest("Image upload failed", error)));
        stream.end(fileBuffer);
    });
}
