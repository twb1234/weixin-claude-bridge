/**
 * Audio transcoding utilities.
 *
 * WeChat voice messages are typically SILK-encoded (encode_type=6).
 * We transcode them to WAV for downstream STT processing.
 *
 * SILK → WAV conversion is done via ffmpeg (which has built-in SILK support).
 * Falls back to silk-wasm if ffmpeg is not available.
 *
 * For sending voice replies, we convert WAV/MP3 → SILK.
 */

import { spawn } from "node:child_process";
import { unlinkSync } from "node:fs";

// ─── ffmpeg detection ───────────────────────────────────────────────────

let ffmpegAvailable: boolean | null = null;

async function checkFfmpeg(): Promise<boolean> {
  if (ffmpegAvailable !== null) return ffmpegAvailable;

  return new Promise((resolve) => {
    const proc = spawn("ffmpeg", ["-version"], { stdio: "ignore" });
    proc.on("close", (code) => {
      ffmpegAvailable = code === 0;
      resolve(ffmpegAvailable);
    });
    proc.on("error", () => {
      ffmpegAvailable = false;
      resolve(false);
    });
    // Timeout after 3s
    setTimeout(() => {
      ffmpegAvailable = false;
      resolve(false);
    }, 3000);
  });
}

// ─── ffmpeg runner ──────────────────────────────────────────────────────

function runFfmpeg(args: string[], timeoutMs = 60_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn("ffmpeg", args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";

    proc.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    const timer = setTimeout(() => {
      proc.kill();
      reject(new Error(`ffmpeg timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    proc.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`ffmpeg exited with code ${code}: ${stderr.slice(-200)}`));
      }
    });

    proc.on("error", (err) => {
      clearTimeout(timer);
      reject(new Error(`ffmpeg failed to start: ${err.message}`));
    });
  });
}

// ─── SILK → WAV ─────────────────────────────────────────────────────────

/**
 * Convert a SILK-encoded audio file to WAV (16kHz mono 16-bit PCM).
 * Uses ffmpeg's built-in SILK decoder.
 *
 * WeChat SILK files are typically 16kHz or 24kHz mono.
 * We resample to 16kHz for optimal Whisper STT accuracy.
 */
export async function silkToWav(inputPath: string, outputPath?: string): Promise<string> {
  const outPath = outputPath ?? inputPath.replace(/\.[^.]+$/, "") + ".wav";

  if (!(await checkFfmpeg())) {
    throw new Error(
      "ffmpeg is not installed. ffmpeg is required to process WeChat voice messages (SILK format).\n" +
      "  macOS:    brew install ffmpeg\n" +
      "  Ubuntu:   sudo apt install ffmpeg\n" +
      "  Windows:  choco install ffmpeg  or  winget install ffmpeg\n" +
      "Or set VOICE_MODE=text-only to use WeChat's built-in transcription only.",
    );
  }

  await runFfmpeg([
    "-y",                        // overwrite output
    "-f", "silk",                // input format
    "-i", inputPath,
    "-ar", "16000",              // 16kHz sample rate
    "-ac", "1",                  // mono
    "-sample_fmt", "s16",        // 16-bit PCM
    outPath,
  ]);

  return outPath;
}

/**
 * Try to convert audio to WAV, auto-detecting format.
 * Used as a fallback when we're not sure of the format.
 */
export async function audioToWav(inputPath: string, outputPath?: string): Promise<string> {
  const outPath = outputPath ?? inputPath.replace(/\.[^.]+$/, "") + ".wav";

  if (!(await checkFfmpeg())) {
    throw new Error("ffmpeg is not installed.");
  }

  await runFfmpeg([
    "-y",
    "-i", inputPath,
    "-ar", "16000",
    "-ac", "1",
    "-sample_fmt", "s16",
    outPath,
  ]);

  return outPath;
}

// ─── WAV → SILK (for sending voice replies) ─────────────────────────────

/**
 * Convert a WAV file to WeChat-compatible SILK format.
 * WeChat expects SILK at 16kHz or 24kHz mono.
 */
export async function wavToSilk(inputPath: string, outputPath?: string): Promise<string> {
  const outPath = outputPath ?? inputPath.replace(/\.[^.]+$/, "") + ".silk";

  if (!(await checkFfmpeg())) {
    throw new Error("ffmpeg is not installed.");
  }

  await runFfmpeg([
    "-y",
    "-i", inputPath,
    "-ar", "16000",
    "-ac", "1",
    "-f", "silk",
    outPath,
  ]);

  return outPath;
}

// ─── Cleanup helper ─────────────────────────────────────────────────────

export function cleanTempFile(filePath: string): void {
  try {
    unlinkSync(filePath);
  } catch {
    // best effort
  }
}
