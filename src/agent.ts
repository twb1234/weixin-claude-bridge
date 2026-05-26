/**
 * Claude agent via Anthropic API.
 * Manages per-user conversation history for multi-turn chat.
 *
 * Supports:
 *   - Text + image input (Claude native multimodal)
 *   - Voice messages (transcribed upstream, passed as annotated text)
 *   - Voice reply triggering (text response → TTS → SILK in loop.ts)
 */

import Anthropic from "@anthropic-ai/sdk";
import type { MessageParam, ImageBlockParam } from "@anthropic-ai/sdk/resources/messages.mjs";

// ─── Types ──────────────────────────────────────────────────────────────

export interface AgentContext {
  accountId: string;
  userId: string;
  text: string;
  /** When true, the text came from a voice transcription */
  isVoice?: boolean;
  /** Local file path to an image attachment */
  imagePath?: string;
  /** MIME type override for the image */
  imageMediaType?: string;
  /** When true, user requested a voice reply via /voice command */
  requestVoiceReply?: boolean;
}

export interface AgentResponse {
  text: string;
  /** When true, the caller should convert text to voice and send as SILK */
  sendAsVoice?: boolean;
}

// ─── Configuration ───────────────────────────────────────────────────────

// Support both ANTHROPIC_API_KEY and ANTHROPIC_AUTH_TOKEN for compatibility
// with DeepSeek and other Anthropic-compatible APIs
const API_KEY = process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN;
const API_BASE_URL = process.env.ANTHROPIC_BASE_URL;
const MODEL = process.env.ANTHROPIC_MODEL ?? "claude-sonnet-4-6";
const SYSTEM_PROMPT = process.env.SYSTEM_PROMPT ??
  "You are a helpful assistant communicating via WeChat. Keep responses concise and clear. " +
  "Use Chinese when the user writes in Chinese.";

const MAX_HISTORY_TURNS = 20;

// ─── Client ─────────────────────────────────────────────────────────────

let client: Anthropic | null = null;

function getClient(): Anthropic {
  if (!client) {
    if (!API_KEY) {
      throw new Error(
        "Neither ANTHROPIC_API_KEY nor ANTHROPIC_AUTH_TOKEN is set.\n" +
        "  Create a .env file in the project root with one of them.",
      );
    }
    client = new Anthropic({
      apiKey: API_KEY,
      ...(API_BASE_URL ? { baseURL: API_BASE_URL } : {}),
    });
  }
  return client;
}

// ─── Conversation history ───────────────────────────────────────────────

const conversations = new Map<string, MessageParam[]>();

function conversationKey(accountId: string, userId: string): string {
  return `${accountId}:${userId}`;
}

function getHistory(ctx: AgentContext): MessageParam[] {
  const key = conversationKey(ctx.accountId, ctx.userId);
  if (!conversations.has(key)) {
    conversations.set(key, []);
  }
  return conversations.get(key)!;
}

function pushHistory(
  ctx: AgentContext,
  role: "user" | "assistant",
  content: MessageParam["content"],
): void {
  const history = getHistory(ctx);
  history.push({ role, content } as MessageParam);

  const maxMessages = MAX_HISTORY_TURNS * 2;
  if (history.length > maxMessages) {
    conversations.set(
      conversationKey(ctx.accountId, ctx.userId),
      history.slice(-maxMessages),
    );
  }
}

export function clearHistory(accountId: string, userId: string): void {
  conversations.delete(conversationKey(accountId, userId));
}

// ─── Agent ──────────────────────────────────────────────────────────────

export async function chat(ctx: AgentContext): Promise<AgentResponse> {
  const anthropic = getClient();

  const contentBlocks: (ImageBlockParam | { type: "text"; text: string })[] = [];

  // Annotate voice messages so Claude knows they were spoken
  let displayText = ctx.text;
  if (ctx.isVoice && ctx.text) {
    displayText = `[用户通过微信语音说] ${ctx.text}`;
  }

  if (displayText) {
    contentBlocks.push({ type: "text", text: displayText });
  }

  // Voice reply request hint
  if (ctx.requestVoiceReply && ctx.text) {
    contentBlocks.push({
      type: "text",
      text: `[用户请求语音回复，你的回复将通过语音播放，请保持回复自然口语化、适合朗读] ${ctx.text}`,
    });
  }

  // Attach image
  if (ctx.imagePath) {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const imageBuffer = fs.readFileSync(ctx.imagePath);
    const base64 = imageBuffer.toString("base64");
    const ext = path.extname(ctx.imagePath).toLowerCase();
    const mediaType = ctx.imageMediaType ?? mapExtToMediaType(ext);

    contentBlocks.push({
      type: "image",
      source: {
        type: "base64",
        media_type: mediaType as "image/jpeg" | "image/png" | "image/gif" | "image/webp",
        data: base64,
      },
    });
  }

  if (contentBlocks.length === 0) {
    return { text: "" };
  }

  pushHistory(ctx, "user", contentBlocks);

  try {
    const response = await anthropic.messages.create({
      model: MODEL,
      max_tokens: 4096,
      system: SYSTEM_PROMPT,
      messages: getHistory(ctx),
    });

    const replyText = response.content
      .filter((block) => block.type === "text")
      .map((block) => (block as { type: "text"; text: string }).text)
      .join("\n")
      .trim();

    if (replyText) {
      pushHistory(ctx, "assistant", [{ type: "text", text: replyText }]);
    }

    return {
      text: replyText || "(no response)",
      sendAsVoice: ctx.requestVoiceReply,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const history = getHistory(ctx);
    if (history.length > 0 && history[history.length - 1].role === "user") {
      history.pop();
    }
    throw new Error(`Claude API error: ${message}`);
  }
}

function mapExtToMediaType(ext: string): string {
  switch (ext) {
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".png":
      return "image/png";
    case ".gif":
      return "image/gif";
    case ".webp":
      return "image/webp";
    default:
      return "image/jpeg";
  }
}
