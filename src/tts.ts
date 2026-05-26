/**
 * Text-to-speech via OpenAI TTS API.
 *
 * Generates spoken audio from Claude's text response,
 * converts it to WeChat-compatible SILK format, and returns
 * the file ready for CDN upload.
 */

import { writeFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { wavToSilk, cleanTempFile } from "./transcode.js";

const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
const TTS_MODEL = process.env.TTS_MODEL ?? "tts-1";
const TTS_VOICE = process.env.TTS_VOICE ?? "alloy";

// Voice options: alloy, echo, fable, onyx, nova, shimmer
// tts-1-hd is higher quality but slower

// ─── Types ──────────────────────────────────────────────────────────────

export interface TTSResult {
  /** Path to the SILK-encoded voice file ready for CDN upload */
  silkPath: string;
  /** Duration of the audio in seconds (estimated) */
  durationEstimate: number;
}

// ─── Public API ─────────────────────────────────────────────────────────

/**
 * Convert text to speech and encode as WeChat SILK.
 *
 * @param text - Text to synthesize (max 4096 chars for TTS API)
 * @returns SILK file path and duration estimate, or null if TTS is disabled
 */
export async function textToSpeech(text: string): Promise<TTSResult | null> {
  const apiKey = OPENAI_API_KEY;

  if (!apiKey) {
    // No OpenAI key = no TTS, silently skip
    return null;
  }

  // TTS API limit
  const truncatedText = text.slice(0, 4096);

  const response = await fetch("https://api.openai.com/v1/audio/speech", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: TTS_MODEL,
      input: truncatedText,
      voice: TTS_VOICE,
      response_format: "wav",
      speed: 1.0,
    }),
  });

  if (!response.ok) {
    const errorBody = await response.text();
    throw new Error(`TTS API error ${response.status}: ${errorBody}`);
  }

  // Save WAV to temp
  const tempDir = resolve(tmpdir(), "weixin-claude-bridge");
  mkdirSync(tempDir, { recursive: true });
  const wavPath = resolve(tempDir, `tts-${Date.now()}.wav`);

  const buffer = Buffer.from(await response.arrayBuffer());
  writeFileSync(wavPath, buffer);

  // Convert WAV → SILK
  const silkPath = await wavToSilk(wavPath, resolve(tempDir, `tts-${Date.now()}.silk`));

  // Estimate duration: WAV file = raw PCM, 16kHz 16-bit mono = 32000 bytes/sec
  const durationSeconds = buffer.length / 32000;

  // Clean up intermediate WAV
  cleanTempFile(wavPath);

  return { silkPath, durationEstimate: durationSeconds };
}

/**
 * Check if TTS is available (OpenAI API key is set).
 */
export function isTTSAvailable(): boolean {
  return Boolean(OPENAI_API_KEY?.trim());
}
