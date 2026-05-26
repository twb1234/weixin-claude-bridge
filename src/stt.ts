/**
 * Speech-to-text via OpenAI Whisper API.
 *
 * WeChat provides built-in voice transcription in voice_item.text,
 * but it's limited to Chinese and may not always be present.
 * This module provides a higher-quality fallback using Whisper.
 */

import { readFileSync, statSync, createReadStream } from "node:fs";

const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
const WHISPER_MODEL = process.env.WHISPER_MODEL ?? "whisper-1";

// ─── Client ─────────────────────────────────────────────────────────────

interface WhisperResponse {
  text: string;
  language?: string;
  duration?: number;
}

/**
 * Transcribe an audio file using OpenAI Whisper API.
 * Supports WAV, MP3, MP4, OGG, FLAC, WebM up to 25MB.
 */
export async function transcribe(audioFilePath: string): Promise<WhisperResponse> {
  const apiKey = OPENAI_API_KEY;

  if (!apiKey) {
    throw new Error(
      "OPENAI_API_KEY environment variable is not set.\n" +
      "Whisper STT requires an OpenAI API key.\n" +
      "  Set via: export OPENAI_API_KEY=sk-...\n" +
      "  Or use WeChat's built-in transcription by setting VOICE_MODE=text-only",
    );
  }

  // Check file size (Whisper API limit is 25MB)
  const stats = statSync(audioFilePath);
  const sizeMB = stats.size / (1024 * 1024);
  if (sizeMB > 25) {
    throw new Error(
      `Audio file too large for Whisper API (${sizeMB.toFixed(1)}MB > 25MB limit)`,
    );
  }

  const formData = new FormData();

  // Use a File from the filesystem buffer
  const audioBuffer = readFileSync(audioFilePath);
  const audioBlob = new Blob([audioBuffer], { type: "audio/wav" });

  formData.set("model", WHISPER_MODEL);
  formData.set("file", audioBlob, "audio.wav");
  formData.set("response_format", "json");

  // Optional: set language hint
  if (process.env.WHISPER_LANGUAGE) {
    formData.set("language", process.env.WHISPER_LANGUAGE);
  }

  const response = await fetch("https://api.openai.com/v1/audio/transcriptions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
    },
    body: formData,
  });

  if (!response.ok) {
    const errorBody = await response.text();
    throw new Error(`Whisper API error ${response.status}: ${errorBody}`);
  }

  const result = (await response.json()) as WhisperResponse;

  return {
    text: result.text?.trim() ?? "",
    language: result.language,
    duration: result.duration,
  };
}

// ─── Voice mode ─────────────────────────────────────────────────────────

/**
 * Check which voice processing mode is configured.
 * "full" (default): download SILK → transcode → Whisper STT
 * "text-only": rely on WeChat's built-in voice_item.text
 */
export type VoiceMode = "full" | "text-only";

export function getVoiceMode(): VoiceMode {
  const mode = process.env.VOICE_MODE?.toLowerCase();
  if (mode === "text-only" || mode === "text") return "text-only";
  return "full";
}
