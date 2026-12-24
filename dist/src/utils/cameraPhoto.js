"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.CAMERA_PHOTO_TOO_BIG = exports.CAMERA_PHOTO_MAX_BYTES = void 0;
const env_1 = require("../config/env");
/** Limit for photos taken with a phone camera, which can go past the general 5 MB limit. */
exports.CAMERA_PHOTO_MAX_BYTES = Math.max(env_1.env.IMAGE_UPLOAD_MAX_BYTES, 10 * 1024 * 1024);
exports.CAMERA_PHOTO_TOO_BIG = `Photo must be smaller than ${Math.floor(exports.CAMERA_PHOTO_MAX_BYTES / (1024 * 1024))}MB`;
