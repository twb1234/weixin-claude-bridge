/**
 * WeChat iLink Bot HTTP API layer.
 *
 * All calls are simple JSON over HTTP. No dependency on openclaw core.
 * Based on the protocol implemented in @tencent-weixin/openclaw-weixin.
 */

import crypto from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import type {
  BaseInfo,
  GetUpdatesReq,
  GetUpdatesResp,
  GetUploadUrlReq,
  GetUploadUrlResp,
  SendMessageReq,
  GetConfigResp,
} from "./types.js";

// ─── Package metadata (read from own package.json) ──────────────────────

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

interface PkgJson {
  name?: string;
  version?: string;
  ilink_appid?: string;
}

function readOwnPackageJson(): PkgJson {
  try {
    let dir = __dirname;
    const root = resolve("/");
    while (dir && dir !== root) {
      const candidate = resolve(dir, "package.json");
      if (existsSync(candidate)) {
        const parsed = JSON.parse(readFileSync(candidate, "utf-8")) as PkgJson;
        if (parsed.name?.includes("weixin-claude-bridge") || parsed.ilink_appid) {
          return parsed;
        }
      }
      dir = resolve(dir, "..");
    }
  } catch { /* fall through */ }
  return {};
}

const pkg = readOwnPackageJson();
const CHANNEL_VERSION = pkg.version ?? "0.0.0";
const ILINK_APP_ID = pkg.ilink_appid ?? "bot";

function buildClientVersion(version: string): number {
  const parts = version.split(".").map((p) => parseInt(p, 10));
  const major = parts[0] ?? 0;
  const minor = parts[1] ?? 0;
  const patch = parts[2] ?? 0;
  return ((major & 0xff) << 16) | ((minor & 0xff) << 8) | (patch & 0xff);
}

const ILINK_APP_CLIENT_VERSION = buildClientVersion(CHANNEL_VERSION);

// ─── Helpers ────────────────────────────────────────────────────────────

function ensureTrailingSlash(url: string): string {
  return url.endsWith("/") ? url : `${url}/`;
}

function randomWechatUin(): string {
  const uint32 = crypto.randomBytes(4).readUInt32BE(0);
  return Buffer.from(String(uint32), "utf-8").toString("base64");
}

function buildCommonHeaders(): Record<string, string> {
  return {
    "iLink-App-Id": ILINK_APP_ID,
    "iLink-App-ClientVersion": String(ILINK_APP_CLIENT_VERSION),
  };
}

function buildHeaders(token?: string): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    AuthorizationType: "ilink_bot_token",
    "X-WECHAT-UIN": randomWechatUin(),
    ...buildCommonHeaders(),
  };
  if (token?.trim()) {
    headers.Authorization = `Bearer ${token.trim()}`;
  }
  return headers;
}

function buildBaseInfo(): BaseInfo {
  return {
    channel_version: CHANNEL_VERSION,
    bot_agent: "weixin-claude-bridge",
  };
}

// ─── API calls ──────────────────────────────────────────────────────────

export const DEFAULT_BASE_URL = "https://ilinkai.weixin.qq.com";
const DEFAULT_LONG_POLL_TIMEOUT_MS = 35_000;
const DEFAULT_API_TIMEOUT_MS = 15_000;
const DEFAULT_CONFIG_TIMEOUT_MS = 10_000;

/** POST JSON to a Weixin API endpoint. */
async function apiPost(
  baseUrl: string,
  endpoint: string,
  body: string,
  token?: string,
  timeoutMs?: number,
  abortSignal?: AbortSignal,
): Promise<string> {
  const base = ensureTrailingSlash(baseUrl);
  const url = new URL(endpoint, base);
  const controller = timeoutMs != null ? new AbortController() : undefined;
  const t = controller != null
    ? setTimeout(() => controller?.abort(), timeoutMs)
    : undefined;

  const signal = abortSignal ?? controller?.signal;

  try {
    const res = await fetch(url.toString(), {
      method: "POST",
      headers: buildHeaders(token),
      body,
      signal,
    });
    if (t !== undefined) clearTimeout(t);
    const rawText = await res.text();
    if (!res.ok) {
      throw new Error(`${endpoint} ${res.status}: ${rawText}`);
    }
    return rawText;
  } catch (err) {
    if (t !== undefined) clearTimeout(t);
    throw err;
  }
}

/** GET from a Weixin API endpoint. */
async function apiGet(
  baseUrl: string,
  endpoint: string,
  timeoutMs?: number,
): Promise<string> {
  const base = ensureTrailingSlash(baseUrl);
  const url = new URL(endpoint, base);
  const controller = timeoutMs != null && timeoutMs > 0 ? new AbortController() : undefined;
  const t = controller != null
    ? setTimeout(() => controller!.abort(), timeoutMs)
    : undefined;

  try {
    const res = await fetch(url.toString(), {
      method: "GET",
      headers: buildCommonHeaders(),
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (t !== undefined) clearTimeout(t);
    const rawText = await res.text();
    if (!res.ok) {
      throw new Error(`${endpoint} ${res.status}: ${rawText}`);
    }
    return rawText;
  } catch (err) {
    if (t !== undefined) clearTimeout(t);
    throw err;
  }
}

// ─── Public API ─────────────────────────────────────────────────────────

export interface WeixinApiOptions {
  baseUrl: string;
  token?: string;
  timeoutMs?: number;
}

/**
 * Long-poll getUpdates. Returns empty response on timeout so caller can retry.
 */
export async function getUpdates(
  params: GetUpdatesReq & WeixinApiOptions & { abortSignal?: AbortSignal },
): Promise<GetUpdatesResp> {
  const timeout = params.timeoutMs ?? DEFAULT_LONG_POLL_TIMEOUT_MS;
  try {
    const rawText = await apiPost(
      params.baseUrl,
      "ilink/bot/getupdates",
      JSON.stringify({
        get_updates_buf: params.get_updates_buf ?? "",
        base_info: buildBaseInfo(),
      }),
      params.token,
      timeout,
      params.abortSignal,
    );
    return JSON.parse(rawText) as GetUpdatesResp;
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      // Normal for long-poll timeout or external abort — return empty.
      return { ret: 0, msgs: [], get_updates_buf: params.get_updates_buf };
    }
    throw err;
  }
}

/** Send a text message downstream. */
export async function sendMessage(
  params: WeixinApiOptions & { body: SendMessageReq },
): Promise<void> {
  await apiPost(
    params.baseUrl,
    "ilink/bot/sendmessage",
    JSON.stringify({ ...params.body, base_info: buildBaseInfo() }),
    params.token,
    params.timeoutMs ?? DEFAULT_API_TIMEOUT_MS,
  );
}

/** Get CDN upload URL for a media file. */
export async function getUploadUrl(
  params: GetUploadUrlReq & WeixinApiOptions,
): Promise<GetUploadUrlResp> {
  const rawText = await apiPost(
    params.baseUrl,
    "ilink/bot/getuploadurl",
    JSON.stringify({ ...params, base_info: buildBaseInfo() }),
    params.token,
    params.timeoutMs ?? DEFAULT_API_TIMEOUT_MS,
  );
  return JSON.parse(rawText) as GetUploadUrlResp;
}

/** Fetch bot config (includes typing_ticket) for a user. */
export async function getConfig(
  params: WeixinApiOptions & { ilinkUserId: string; contextToken?: string },
): Promise<GetConfigResp> {
  const rawText = await apiPost(
    params.baseUrl,
    "ilink/bot/getconfig",
    JSON.stringify({
      ilink_user_id: params.ilinkUserId,
      context_token: params.contextToken,
      base_info: buildBaseInfo(),
    }),
    params.token,
    params.timeoutMs ?? DEFAULT_CONFIG_TIMEOUT_MS,
  );
  return JSON.parse(rawText) as GetConfigResp;
}

/** Notify the server that the channel is starting. */
export async function notifyStart(params: WeixinApiOptions): Promise<void> {
  await apiPost(
    params.baseUrl,
    "ilink/bot/msg/notifystart",
    JSON.stringify({ base_info: buildBaseInfo() }),
    params.token,
    params.timeoutMs ?? DEFAULT_CONFIG_TIMEOUT_MS,
  );
}

/** Notify the server that the channel is stopping. */
export async function notifyStop(params: WeixinApiOptions): Promise<void> {
  await apiPost(
    params.baseUrl,
    "ilink/bot/msg/notifystop",
    JSON.stringify({ base_info: buildBaseInfo() }),
    params.token,
    params.timeoutMs ?? DEFAULT_CONFIG_TIMEOUT_MS,
  );
}

/** Fetch QR code for login. */
export async function fetchQRCode(
  apiBaseUrl: string,
  botType: string,
  localTokenList: string[],
): Promise<{ qrcode: string; qrcode_img_content: string }> {
  const rawText = await apiPost(
    apiBaseUrl,
    `ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(botType)}`,
    JSON.stringify({ local_token_list: localTokenList }),
    undefined,
    DEFAULT_API_TIMEOUT_MS,
  );
  return JSON.parse(rawText) as { qrcode: string; qrcode_img_content: string };
}

/** Poll QR code status (long-poll GET). */
export async function pollQRStatus(
  apiBaseUrl: string,
  qrcode: string,
  verifyCode?: string,
): Promise<{
  status: string;
  bot_token?: string;
  ilink_bot_id?: string;
  baseurl?: string;
  ilink_user_id?: string;
  redirect_host?: string;
}> {
  let endpoint = `ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`;
  if (verifyCode) {
    endpoint += `&verify_code=${encodeURIComponent(verifyCode)}`;
  }
  const rawText = await apiGet(apiBaseUrl, endpoint, 35_000);
  return JSON.parse(rawText);
}

// ─── CDN upload helpers ─────────────────────────────────────────────────

function aesEcbPaddedSize(plaintextSize: number): number {
  const blockSize = 16;
  return plaintextSize + blockSize - (plaintextSize % blockSize);
}

export async function uploadFileToCDN(params: {
  filePath: string;
  fileBuffer: Buffer;
  toUserId: string;
  opts: WeixinApiOptions;
  mediaType: number;
  cdnBaseUrl: string;
}): Promise<{
  filekey: string;
  downloadEncryptedQueryParam: string;
  aeskey: string;
  fileSize: number;
  fileSizeCiphertext: number;
}> {
  const { fileBuffer, toUserId, opts, mediaType } = params;

  const rawsize = fileBuffer.length;
  const rawfilemd5 = crypto.createHash("md5").update(fileBuffer).digest("hex");
  const filesize = aesEcbPaddedSize(rawsize);
  const filekey = crypto.randomBytes(16).toString("hex");
  const aeskey = crypto.randomBytes(16);

  const uploadUrlResp = await getUploadUrl({
    ...opts,
    filekey,
    media_type: mediaType,
    to_user_id: toUserId,
    rawsize,
    rawfilemd5,
    filesize,
    no_need_thumb: true,
    aeskey: aeskey.toString("hex"),
  });

  const uploadFullUrl = uploadUrlResp.upload_full_url?.trim();
  const uploadParam = uploadUrlResp.upload_param;
  if (!uploadFullUrl && !uploadParam) {
    throw new Error("getUploadUrl returned no upload URL");
  }

  // Encrypt buffer with AES-128-ECB
  const cipher = crypto.createCipheriv(
    "aes-128-ecb",
    aeskey,
    Buffer.alloc(0),
  );
  cipher.setAutoPadding(true);
  const encrypted = Buffer.concat([cipher.update(fileBuffer), cipher.final()]);

  // Upload encrypted file to CDN
  let uploadUrl: string;
  if (uploadFullUrl) {
    uploadUrl = uploadFullUrl;
  } else {
    uploadUrl = `${ensureTrailingSlash(params.cdnBaseUrl)}upload?${uploadParam}`;
  }

  const uploadRes = await fetch(uploadUrl, {
    method: "PUT",
    headers: { "Content-Type": "application/octet-stream" },
    body: encrypted,
  });

  if (!uploadRes.ok) {
    throw new Error(`CDN upload failed: ${uploadRes.status}`);
  }

  const downloadParam = await uploadRes.text();

  return {
    filekey,
    downloadEncryptedQueryParam: downloadParam,
    aeskey: aeskey.toString("hex"),
    fileSize: rawsize,
    fileSizeCiphertext: filesize,
  };
}
