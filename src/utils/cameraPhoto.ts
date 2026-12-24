import { env } from "../config/env";

/** Limit for photos taken with a phone camera, which can go past the general 5 MB limit. */
export const CAMERA_PHOTO_MAX_BYTES = Math.max(env.IMAGE_UPLOAD_MAX_BYTES, 10 * 1024 * 1024);

export const CAMERA_PHOTO_TOO_BIG = `Photo must be smaller than ${Math.floor(CAMERA_PHOTO_MAX_BYTES / (1024 * 1024))}MB`;
