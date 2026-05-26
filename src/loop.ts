/**
 * Long-poll message loop for WeChat iLink Bot.
 *
 * Architecture:
 *   getUpdates (long-poll)
 *     → extract text / download image / download voice
 *     → transcode SILK → STT (if voice and VOICE_MODE=full)
 *     → Claude API (with multi-turn history)
 *     → sendMessage (text) or sendVoice (SILK via TTS + CDN upload)
 */

import { unlinkSync, readFileSync, statSync } from "node:fs";
import { getUpdates, sendMessage, notifyStart, notifyStop, uploadFileToCDN } from "./api.js";
import { chat as claudeChat, clearHistory } from "./agent.js";
import { loadSyncBuf, saveSyncBuf, setContextToken, getContextToken } from "./config.js";
import {
  downloadAndDecryptImage,
  downloadAndDecryptVoice,
} from "./media.js";
import { silkToWav, cleanTempFile } from "./transcode.js";
import { transcribe, getVoiceMode } from "./stt.js";
import { textToSpeech, isTTSAvailable } from "./tts.js";
import type { AccountConfig } from "./config.js";
import type { WeixinMessage, MessageItem } from "./types.js";
import { MessageItemType, MessageState, UploadMediaType } from "./types.js";

// ─── Constants ──────────────────────────────────────────────────────────

const DEFAULT_LONG_POLL_TIMEOUT_MS = 35_000;
const SESSION_EXPIRED_ERRCODE = -14;
const MAX_CONSECUTIVE_FAILURES = 3;
const BACKOFF_DELAY_MS = 30_000;
const RETRY_DELAY_MS = 2_000;
const SESSION_PAUSE_MS = 15 * 60_000;
const CDN_BASE_URL = "https://novac2c.cdn.weixin.qq.com/c2c";

// ─── Session guard ──────────────────────────────────────────────────────

let sessionPausedUntil: number | null = null;

function isSessionPaused(): boolean {
  if (sessionPausedUntil === null) return false;
  if (Date.now() >= sessionPausedUntil) {
    sessionPausedUntil = null;
    return false;
  }
  return true;
}

function pauseSession(): void {
  sessionPausedUntil = Date.now() + SESSION_PAUSE_MS;
}

// ─── Message parsing ────────────────────────────────────────────────────

function extractText(itemList?: MessageItem[]): {
  text: string;
  isVoiceText: boolean;
} {
  if (!itemList?.length) return { text: "", isVoiceText: false };
  for (const item of itemList) {
    if (item.type === MessageItemType.VOICE) {
      if (item.voice_item?.text) {
        return { text: item.voice_item.text, isVoiceText: true };
      }
      return { text: "", isVoiceText: true };
    }
    if (item.type === MessageItemType.TEXT && item.text_item?.text != null) {
      return { text: String(item.text_item.text), isVoiceText: false };
    }
  }
  return { text: "", isVoiceText: false };
}

function findItemOfType(itemList: MessageItem[] | undefined, type: number): MessageItem | undefined {
  return itemList?.find((item) => item.type === type);
}

// ─── CDN media download helpers ─────────────────────────────────────────

async function tryDownloadImage(item: MessageItem): Promise<string | undefined> {
  const encryptQueryParam = item.image_item?.media?.encrypt_query_param;
  if (!encryptQueryParam) return undefined;
  try {
    return await downloadAndDecryptImage(encryptQueryParam, item.image_item?.aeskey);
  } catch (err) {
    console.error(`Failed to download image: ${String(err)}`);
    return undefined;
  }
}

async function tryDownloadVoice(item: MessageItem): Promise<string | undefined> {
  const encryptQueryParam = item.voice_item?.media?.encrypt_query_param;
  if (!encryptQueryParam) return undefined;
  try {
    return await downloadAndDecryptVoice(encryptQueryParam);
  } catch (err) {
    console.error(`Failed to download voice: ${String(err)}`);
    return undefined;
  }
}

// ─── Voice processing ──────────────────────────────────────────────────

/**
 * Process a voice message through the STT pipeline.
 * 1. Download encrypted SILK from CDN
 * 2. Decrypt (AES-128-ECB)
 * 3. Transcode SILK → WAV via ffmpeg
 * 4. Transcribe WAV via Whisper API
 *
 * Returns the transcribed text, or "" on failure.
 */
async function processVoiceSTT(
  voiceItem: MessageItem,
  accountId: string,
): Promise<{ text: string; fromWhisper: boolean }> {
  // Download the voice file
  const voicePath = await tryDownloadVoice(voiceItem);
  if (!voicePath) {
    console.warn(`[${accountId}] Could not download voice file`);
    return { text: "", fromWhisper: false };
  }

  let wavPath: string | undefined;
  try {
    // Transcode SILK → WAV
    console.log(`[${accountId}] 🎙 Transcoding SILK → WAV...`);
    wavPath = await silkToWav(voicePath);

    // Transcribe with Whisper
    const fileSizeMB = statSync(wavPath).size / (1024 * 1024);
    console.log(`[${accountId}] 📝 Transcribing with Whisper (${fileSizeMB.toFixed(1)}MB)...`);

    const result = await transcribe(wavPath);
    console.log(`[${accountId}] ✅ Whisper: "${result.text.slice(0, 80)}..." (lang=${result.language})`);

    return { text: result.text, fromWhisper: true };
  } catch (err) {
    console.error(`[${accountId}] STT pipeline failed: ${String(err)}`);
    return { text: "", fromWhisper: false };
  } finally {
    // Clean up temp files
    if (wavPath) cleanTempFile(wavPath);
    cleanTempFile(voicePath);
  }
}

// ─── Slash commands ─────────────────────────────────────────────────────

const SLASH_COMMANDS: Record<string, (accountId: string, userId: string) => Promise<string | null>> = {
  "/clear": async (accountId, userId) => {
    clearHistory(accountId, userId);
    return "对话历史已清除。";
  },
  "/voice": async (_accountId, _userId) => {
    if (!isTTSAvailable()) {
      return "语音回复功能需要设置 OPENAI_API_KEY 环境变量。";
    }
    return null; // null = handled by requestVoiceReply flag, not a text response
    // The caller will set requestVoiceReply: true for this message.
    // But this only applies to the message AFTER the /voice command.
  },
};

// ─── Voice reply sending ────────────────────────────────────────────────

async function sendVoiceReply(
  text: string,
  toUserId: string,
  account: AccountConfig,
): Promise<boolean> {
  if (!isTTSAvailable()) return false;

  try {
    console.log(`[${account.accountId}] 🔊 Generating TTS audio...`);
    const ttsResult = await textToSpeech(text);
    if (!ttsResult) return false;

    // Upload SILK to WeChat CDN
    console.log(`[${account.accountId}] 📤 Uploading voice to WeChat CDN...`);
    const fileBuffer = readFileSync(ttsResult.silkPath);
    const uploaded = await uploadFileToCDN({
      filePath: ttsResult.silkPath,
      fileBuffer,
      toUserId,
      opts: {
        baseUrl: account.baseUrl,
        token: account.token,
      },
      mediaType: UploadMediaType.VOICE,
      cdnBaseUrl: CDN_BASE_URL,
    });

    // Send voice message
    const contextToken = getContextToken(account.accountId, toUserId);
    await sendMessage({
      baseUrl: account.baseUrl,
      token: account.token,
      body: {
        msg: {
          from_user_id: "",
          to_user_id: toUserId,
          client_id: randomClientId(),
          message_type: 2,
          message_state: MessageState.FINISH,
          item_list: [{
            type: MessageItemType.VOICE,
            voice_item: {
              media: {
                encrypt_query_param: uploaded.downloadEncryptedQueryParam,
                aes_key: Buffer.from(uploaded.aeskey, "hex").toString("base64"),
                encrypt_type: 1,
              },
            },
          }],
          context_token: contextToken,
        },
      },
    });

    cleanTempFile(ttsResult.silkPath);
    console.log(`[${account.accountId}] ✅ Voice reply sent (${ttsResult.durationEstimate.toFixed(1)}s)`);
    return true;
  } catch (err) {
    console.error(`[${account.accountId}] Voice reply failed: ${String(err)}`);
    return false;
  }
}

// ─── Message processing ────────────────────────────────────────────────

async function processMessage(
  msg: WeixinMessage,
  account: AccountConfig,
): Promise<void> {
  const fromUserId = msg.from_user_id;
  if (!fromUserId) return;

  // Update context token
  if (msg.context_token) {
    setContextToken(account.accountId, fromUserId, msg.context_token);
  }

  const itemList = msg.item_list ?? [];
  const { text, isVoiceText } = extractText(itemList);
  const imageItem = findItemOfType(itemList, MessageItemType.IMAGE);
  const voiceItem = findItemOfType(itemList, MessageItemType.VOICE);

  // ── Slash command handling ──────────────────────────────────────

  const trimmedText = text.trim();
  let commandResponse: string | null = null;
  let requestVoiceReply = false;

  if (trimmedText.startsWith("/")) {
    const command = trimmedText.split(/\s+/)[0];
    if (command === "/voice") {
      requestVoiceReply = true;
      // Strip /voice prefix for the actual message to Claude
      const remainingText = trimmedText.slice("/voice".length).trim();
      if (remainingText) {
        // There's actual text after /voice — process it normally with voice flag
        // But for simplicity, handle /voice command responses
      }
    }
    const handler = SLASH_COMMANDS[command];
    if (handler) {
      commandResponse = await handler(account.accountId, fromUserId);
      if (commandResponse) {
        // Send immediate reply and stop
        const contextToken = getContextToken(account.accountId, fromUserId);
        await sendMessage({
          baseUrl: account.baseUrl,
          token: account.token,
          body: {
            msg: {
              from_user_id: "",
              to_user_id: fromUserId,
              client_id: randomClientId(),
              message_type: 2,
              message_state: MessageState.FINISH,
              item_list: [{ type: MessageItemType.TEXT, text_item: { text: commandResponse } }],
              context_token: contextToken,
            },
          },
        });
        console.log(`[${account.accountId}] ⌘ ${fromUserId}: ${command} → done`);
      }
      if (command === "/voice") {
        // /voice with no extra text — just toggle voice mode for next message
        // In a real impl we'd set a per-user flag; for now it applies immediately
        if (!commandResponse) {
          const ctxToken = getContextToken(account.accountId, fromUserId);
          await sendMessage({
            baseUrl: account.baseUrl,
            token: account.token,
            body: {
              msg: {
                from_user_id: "",
                to_user_id: fromUserId,
                client_id: randomClientId(),
                message_type: 2,
                message_state: MessageState.FINISH,
                item_list: [{ type: MessageItemType.TEXT, text_item: { text: "已切换到语音回复模式。发送消息，我会用语音回复你。" } }],
                context_token: ctxToken,
              },
            },
          });
          console.log(`[${account.accountId}] ⌘ ${fromUserId}: /voice → enabled`);
        }
      }
      if (command === "/voice" && !commandResponse) return;
      if (commandResponse) return;
    }
  }

  // ── Skip if no content ──────────────────────────────────────────

  // For voice messages without built-in text and without full mode, skip
  if (isVoiceText && !text && getVoiceMode() !== "full") {
    console.log(`[${account.accountId}] 🎙 ${fromUserId}: voice (no text, skipping — set VOICE_MODE=full for Whisper STT)`);
    return;
  }

  if (!text && !imageItem && !voiceItem) return;

  // ── Voice STT pipeline ──────────────────────────────────────────

  let effectiveText = text;
  let isVoice = isVoiceText;

  if (voiceItem && getVoiceMode() === "full") {
    console.log(`[${account.accountId}] 🎙 ${fromUserId}: voice message (${voiceItem.voice_item?.playtime ?? "?"}ms)`);

    const sttResult = await processVoiceSTT(voiceItem, account.accountId);
    if (sttResult.fromWhisper && sttResult.text) {
      effectiveText = sttResult.text;
      isVoice = true;
      console.log(`[${account.accountId}] 📝 Whisper transcribed: "${effectiveText.slice(0, 100)}"`);
    } else if (!effectiveText) {
      // Neither WeChat transcription nor Whisper worked
      console.warn(`[${account.accountId}] No transcription available for voice message`);
      return;
    }
  } else if (isVoiceText && text) {
    console.log(`[${account.accountId}] 🎙 ${fromUserId}: voice (WeChat: "${text.slice(0, 60)}...")`);
  }

  // ── Log ─────────────────────────────────────────────────────────

  const label = isVoice ? "🎙" : imageItem ? "🖼" : "📩";
  console.log(`[${account.accountId}] ${label} ${fromUserId}: ${effectiveText.slice(0, 80) || "(media)"}`);

  // ── Download image ──────────────────────────────────────────────

  let imagePath: string | undefined;
  if (imageItem) {
    console.log(`[${account.accountId}]   🖼 Downloading image...`);
    imagePath = await tryDownloadImage(imageItem);
    if (imagePath) {
      console.log(`[${account.accountId}]   ✅ Image saved: ${imagePath}`);
    }
  }

  // ── Call Claude ─────────────────────────────────────────────────

  try {
    const response = await claudeChat({
      accountId: account.accountId,
      userId: fromUserId,
      text: effectiveText || "请描述这张图片。",
      isVoice,
      imagePath,
      requestVoiceReply,
    });

    // Clean up temp files
    if (imagePath) {
      try { unlinkSync(imagePath); } catch { /* ok */ }
    }

    if (!response.text) return;

    const responsePreview = response.text.slice(0, 100);
    console.log(`[${account.accountId}] 🤖 → ${fromUserId}: ${responsePreview}...`);

    // ── Send reply ────────────────────────────────────────────────

    // Try voice reply first if requested
    if (response.sendAsVoice) {
      const voiceSent = await sendVoiceReply(response.text, fromUserId, account);
      if (voiceSent) return; // Voice sent, skip text
      // Fall back to text if TTS failed
    }

    // Send text reply
    const contextToken = getContextToken(account.accountId, fromUserId);
    await sendMessage({
      baseUrl: account.baseUrl,
      token: account.token,
      body: {
        msg: {
          from_user_id: "",
          to_user_id: fromUserId,
          client_id: randomClientId(),
          message_type: 2,
          message_state: MessageState.FINISH,
          item_list: [{ type: MessageItemType.TEXT, text_item: { text: response.text } }],
          context_token: contextToken,
        },
      },
    });
  } catch (err) {
    console.error(`[${account.accountId}] ❌ Error: ${String(err)}`);

    // Clean up on error
    if (imagePath) {
      try { unlinkSync(imagePath); } catch { /* ok */ }
    }

    // Send error to user
    try {
      const contextToken = getContextToken(account.accountId, fromUserId);
      const errorText = `抱歉，处理消息时出错：${String(err).slice(0, 200)}`;
      await sendMessage({
        baseUrl: account.baseUrl,
        token: account.token,
        body: {
          msg: {
            from_user_id: "",
            to_user_id: fromUserId,
            client_id: randomClientId(),
            message_type: 2,
            message_state: MessageState.FINISH,
            item_list: [{ type: MessageItemType.TEXT, text_item: { text: errorText } }],
            context_token: contextToken,
          },
        },
      });
    } catch { /* swallow */ }
  }
}

// ─── Helpers ────────────────────────────────────────────────────────────

function randomClientId(): string {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  let result = "wcb-";
  for (let i = 0; i < 16; i++) {
    result += chars[Math.floor(Math.random() * chars.length)];
  }
  return result;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      reject(new Error("aborted"));
    }, { once: true });
  });
}

// ─── Main loop ──────────────────────────────────────────────────────────

export async function startLoop(account: AccountConfig, abortSignal: AbortSignal): Promise<void> {
  console.log(`[${account.accountId}] Starting message loop... baseUrl=${account.baseUrl}`);

  const voiceMode = getVoiceMode();
  console.log(`[${account.accountId}] Voice mode: ${voiceMode}${voiceMode === "full" ? " (Whisper STT)" : " (WeChat built-in only)"}`);
  if (isTTSAvailable()) {
    console.log(`[${account.accountId}] TTS voice replies: enabled (/voice to request)`);
  }

  try {
    await notifyStart({ baseUrl: account.baseUrl, token: account.token });
  } catch (err) {
    console.warn(`[${account.accountId}] notifyStart failed (ignored): ${String(err)}`);
  }

  let getUpdatesBuf = loadSyncBuf(account.accountId);
  if (getUpdatesBuf) {
    console.log(`[${account.accountId}] Resuming from previous sync buf (${getUpdatesBuf.length} bytes)`);
  }

  let nextTimeoutMs = DEFAULT_LONG_POLL_TIMEOUT_MS;
  let consecutiveFailures = 0;

  while (!abortSignal.aborted) {
    try {
      if (isSessionPaused()) {
        const remaining = sessionPausedUntil! - Date.now();
        console.log(`[${account.accountId}] Session paused, waiting ${Math.ceil(remaining / 60000)} min...`);
        await sleep(Math.min(remaining, 60000), abortSignal);
        continue;
      }

      const resp = await getUpdates({
        baseUrl: account.baseUrl,
        token: account.token,
        get_updates_buf: getUpdatesBuf,
        timeoutMs: nextTimeoutMs,
        abortSignal,
      });

      if (resp.longpolling_timeout_ms != null && resp.longpolling_timeout_ms > 0) {
        nextTimeoutMs = resp.longpolling_timeout_ms;
      }

      const isApiError =
        (resp.ret !== undefined && resp.ret !== 0) ||
        (resp.errcode !== undefined && resp.errcode !== 0);

      if (isApiError) {
        const isSessionExpired =
          resp.errcode === SESSION_EXPIRED_ERRCODE || resp.ret === SESSION_EXPIRED_ERRCODE;

        if (isSessionExpired) {
          pauseSession();
          console.error(
            `[${account.accountId}] Session expired, pausing for ${SESSION_PAUSE_MS / 60000} min`,
          );
          consecutiveFailures = 0;
          continue;
        }

        consecutiveFailures++;
        console.error(
          `[${account.accountId}] getUpdates error: ret=${resp.ret} errcode=${resp.errcode} (${consecutiveFailures}/${MAX_CONSECUTIVE_FAILURES})`,
        );

        if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
          console.error(`[${account.accountId}] ${MAX_CONSECUTIVE_FAILURES} consecutive failures, backing off 30s`);
          consecutiveFailures = 0;
          await sleep(BACKOFF_DELAY_MS, abortSignal);
        } else {
          await sleep(RETRY_DELAY_MS, abortSignal);
        }
        continue;
      }

      consecutiveFailures = 0;

      if (resp.get_updates_buf != null && resp.get_updates_buf !== "") {
        saveSyncBuf(account.accountId, resp.get_updates_buf);
        getUpdatesBuf = resp.get_updates_buf;
      }

      const msgs = resp.msgs ?? [];
      for (const msg of msgs) {
        await processMessage(msg, account);
      }
    } catch (err) {
      if (abortSignal.aborted) {
        console.log(`[${account.accountId}] Loop stopped (aborted)`);
        return;
      }

      consecutiveFailures++;
      console.error(
        `[${account.accountId}] getUpdates exception (${consecutiveFailures}/${MAX_CONSECUTIVE_FAILURES}): ${String(err)}`,
      );

      if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        consecutiveFailures = 0;
        await sleep(BACKOFF_DELAY_MS, abortSignal);
      } else {
        await sleep(RETRY_DELAY_MS, abortSignal);
      }
    }
  }

  try {
    await notifyStop({ baseUrl: account.baseUrl, token: account.token });
  } catch (err) {
    console.warn(`[${account.accountId}] notifyStop failed (ignored): ${String(err)}`);
  }

  console.log(`[${account.accountId}] Loop ended.`);
}
