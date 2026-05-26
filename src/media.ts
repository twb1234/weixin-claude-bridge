/**
 * Media download and decryption for WeChat CDN files.
 * Images, voice, video, and file attachments all use CDN download + AES-128-ECB.
 */

import crypto from "node:crypto";
import { writeFileSync, mkdirSync } from "node:fs";
import { resolve, extname } from "node:path";
import { tmpdir } from "node:os";

const CDN_BASE_URL = "https://novac2c.cdn.weixin.qq.com/c2c";

function tempDir(): string {
  const dir = resolve(tmpdir(), "weixin-claude-bridge");
  mkdirSync(dir, { recursive: true });
  return dir;
}

function randomSuffix(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Download and decrypt a CDN file from WeChat.
 * Returns the decrypted buffer.
 */
export async function downloadFromCDN(
  encryptQueryParam: string,
  aeskey?: string,
): Promise<{ buffer: Buffer; ext: string }> {
  const downloadUrl = `${CDN_BASE_URL}/download?${encryptQueryParam}`;

  const response = await fetch(downloadUrl);
  if (!response.ok) {
    throw new Error(`CDN download failed: ${response.status} ${response.statusText}`);
  }

  let buffer = Buffer.from(await response.arrayBuffer()) as Buffer;

  if (aeskey) {
    const keyBytes = Buffer.from(aeskey, "hex");
    buffer = aesEcbDecrypt(buffer, keyBytes);
  }

  // Try to detect file type from magic bytes
  const ext = detectExt(buffer);

  return { buffer, ext };
}

/**
 * Download and decrypt an image from WeChat CDN.
 */
export async function downloadAndDecryptImage(
  encryptQueryParam: string,
  aeskey?: string,
): Promise<string> {
  const { buffer, ext } = await downloadFromCDN(encryptQueryParam, aeskey);
  const filename = `weixin-img-${randomSuffix()}.${ext}`;
  const filePath = resolve(tempDir(), filename);
  writeFileSync(filePath, buffer);
  return filePath;
}

/**
 * Download and decrypt a voice message from WeChat CDN.
 * WeChat voice is typically SILK (encode_type=6) or AMR.
 */
export async function downloadAndDecryptVoice(
  encryptQueryParam: string,
  aeskey?: string,
): Promise<string> {
  const { buffer, ext } = await downloadFromCDN(encryptQueryParam, aeskey);
  const voiceExt = ext === "unknown" ? "silk" : ext;
  const filename = `weixin-voice-${randomSuffix()}.${voiceExt}`;
  const filePath = resolve(tempDir(), filename);
  writeFileSync(filePath, buffer);
  return filePath;
}

/**
 * Download and decrypt a video from WeChat CDN.
 */
export async function downloadAndDecryptVideo(
  encryptQueryParam: string,
  aeskey?: string,
): Promise<string> {
  const { buffer, ext } = await downloadFromCDN(encryptQueryParam, aeskey);
  const videoExt = ext === "unknown" ? "mp4" : ext;
  const filename = `weixin-video-${randomSuffix()}.${videoExt}`;
  const filePath = resolve(tempDir(), filename);
  writeFileSync(filePath, buffer);
  return filePath;
}

/**
 * Download and decrypt a file attachment from WeChat CDN.
 * Returns the file path and the original filename if available.
 */
export async function downloadAndDecryptFile(
  encryptQueryParam: string,
  originalFileName?: string,
  aeskey?: string,
): Promise<string> {
  const { buffer, ext } = await downloadFromCDN(encryptQueryParam, aeskey);
  const keepExt = originalFileName ? extname(originalFileName).slice(1) : ext;
  const fileExt = keepExt === "" ? "bin" : keepExt;
  const filename = `weixin-file-${randomSuffix()}.${fileExt}`;
  const filePath = resolve(tempDir(), filename);
  writeFileSync(filePath, buffer);
  return filePath;
}

// ─── Magic byte detection ───────────────────────────────────────────────

function detectExt(buffer: Buffer): string {
  const head = buffer.slice(0, 12);

  // SILK: starts with "#!SILK"
  if (head.slice(0, 5).toString() === "#!SILK") return "silk";

  // AMR: starts with "#!AMR"
  if (head.slice(0, 5).toString() === "#!AMR") return "amr";

  // MP3: ID3 tag or sync bits
  if (head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33) return "mp3"; // ID3
  if ((head[0] === 0xFF && (head[1] & 0xE0) === 0xE0)) return "mp3"; // MPEG sync

  // WAV: RIFF header
  if (head.slice(0, 4).toString() === "RIFF" && head.slice(8, 12).toString() === "WAVE") {
    return "wav";
  }

  // OGG
  if (head.slice(0, 4).toString() === "OggS") return "ogg";

  // JPEG
  if (head[0] === 0xFF && head[1] === 0xD8) return "jpg";

  // PNG
  if (
    head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4E && head[3] === 0x47
  ) return "png";

  // GIF
  if (head.slice(0, 6).toString() === "GIF89a" || head.slice(0, 6).toString() === "GIF87a") {
    return "gif";
  }

  // WebP
  if (head.slice(0, 4).toString() === "RIFF" && head.slice(8, 12).toString() === "WEBP") {
    return "webp";
  }

  // MP4
  if (head[4] === 0x66 && head[5] === 0x74 && head[6] === 0x79 && head[7] === 0x70) {
    return "mp4";
  }

  // PDF
  if (head.slice(0, 4).toString() === "%PDF") return "pdf";

  return "unknown";
}

// ─── AES-128-ECB decryption ─────────────────────────────────────────────

function aesEcbDecrypt(data: Buffer, key: Buffer): Buffer {
  if (key.length !== 16) {
    throw new Error(`AES-128 requires a 16-byte key, got ${key.length} bytes`);
  }

  const decipher = crypto.createDecipheriv("aes-128-ecb", key, Buffer.alloc(0));
  decipher.setAutoPadding(true);

  return Buffer.concat([
    decipher.update(data),
    decipher.final(),
  ]);
}
