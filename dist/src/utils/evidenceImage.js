"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.normalizeEvidenceImage = normalizeEvidenceImage;
const sharp_1 = __importDefault(require("sharp"));
const ApiError_1 = require("./ApiError");
/** Decode raster proof, respect camera orientation, and remove metadata before storage. */
async function normalizeEvidenceImage(buffer) {
    try {
        const image = (0, sharp_1.default)(buffer, { limitInputPixels: 25_000_000, failOn: "warning" });
        const metadata = await image.metadata();
        if (!metadata.format || !["jpeg", "png", "webp", "heif"].includes(metadata.format) || (metadata.pages ?? 1) > 1) {
            throw new Error("Unsupported image format");
        }
        return await image.rotate()
            .resize({ width: 1600, height: 1600, fit: "inside", withoutEnlargement: true })
            .flatten({ background: "white" })
            .jpeg({ quality: 82 })
            .toBuffer();
    }
    catch {
        throw ApiError_1.ApiError.badRequest("Choose a valid photo, up to 25 megapixels (JPEG, PNG, WebP or supported HEIF).");
    }
}
