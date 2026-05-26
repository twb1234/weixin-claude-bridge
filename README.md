# weixin-claude-bridge

Connect Claude AI to WeChat via the [official iLink Bot API](https://docs.openclaw.ai/channels/wechat). Zero dependency on OpenClaw Gateway — just Node.js >= 22, an Anthropic API key, and a WeChat account.

## Architecture

```
WeChat ↔ iLink API (long-poll) ↔ weixin-claude-bridge
                                    ├── Anthropic API (Claude text + vision)
                                    ├── OpenAI Whisper (voice → text)
                                    └── OpenAI TTS (text → voice)
```

## Quick Start

### Prerequisites

- Node.js >= 22
- [Anthropic API key](https://console.anthropic.com/)
- WeChat account with payment card linked (WeChat security requirement)
- `ffmpeg` (for voice processing — see below)

### Install

```bash
git clone <this-repo> && cd weixin-claude-bridge
npm install
npm run build
```

### Connect

```bash
export ANTHROPIC_API_KEY=sk-ant-...
npm run login    # scan QR code with WeChat
npm run dev      # start the bridge
```

## Commands

| Command | Description |
|---------|-------------|
| `weixin-claude login` | Scan QR code to connect a WeChat account |
| `weixin-claude start` | Start the message bridge |
| `weixin-claude list` | List connected accounts |
| `weixin-claude logout <id>` | Remove an account |

## Message Support

| Type | Receive | Send |
|------|---------|------|
| Text | ✅ | ✅ |
| Images | ✅ (auto-download, AES decrypt, passed to Claude vision) | ❌ |
| Voice (built-in STT) | ✅ (WeChat auto-transcribes Chinese voice) | — |
| Voice (Whisper STT) | ✅ (full pipeline: CDN download → SILK→WAV → Whisper) | — |
| Voice (TTS reply) | — | ✅ (`/voice` command → TTS → WAV→SILK → send) |
| Video / Files | ❌ | ❌ |

### In-chat commands

| Command | Description |
|---------|-------------|
| `/voice` | Toggle voice reply mode. Next message gets a spoken response via OpenAI TTS. |
| `/clear` | Clear conversation history for the current chat. |

## Voice Processing

The bridge supports three tiers of voice processing:

### Tier 1: WeChat built-in (always on, zero cost)

WeChat automatically transcribes Chinese voice messages. The `voice_item.text` field is used directly as message text with no extra processing. This works out of the box with no configuration.

### Tier 2: Whisper STT (set `VOICE_MODE=full`)

For higher accuracy, non-Chinese languages, or when the built-in text is empty:

1. **Download** — encrypted SILK file from WeChat CDN
2. **Decrypt** — AES-128-ECB
3. **Transcode** — SILK → 16kHz WAV via `ffmpeg`
4. **Transcribe** — [OpenAI Whisper API](https://platform.openai.com/docs/guides/speech-to-text)
5. **Chat** — transcribed text sent to Claude with `[用户通过微信语音说]` annotation

Requirements:
```bash
# Install ffmpeg
macOS:    brew install ffmpeg
Ubuntu:   sudo apt install ffmpeg
Windows:  winget install ffmpeg

# Set API keys
export OPENAI_API_KEY=sk-...
export VOICE_MODE=full
```

### Tier 3: Voice replies (`/voice` command)

When a user sends `/voice`, the bridge responds with spoken audio:

1. Claude generates text response (prompted to write naturally for speech)
2. [OpenAI TTS API](https://platform.openai.com/docs/guides/text-to-speech) converts text → WAV
3. `ffmpeg` transcodes WAV → SILK
4. SILK uploaded to WeChat CDN (AES-128-ECB encrypted)
5. Voice message sent to user

Requirements: same as Tier 2. TTS model and voice are configurable.

## Environment Variables

### Required

| Variable | Description |
|----------|-------------|
| `ANTHROPIC_API_KEY` | Anthropic API key |

### Claude settings

| Variable | Default | Description |
|----------|---------|-------------|
| `ANTHROPIC_MODEL` | `claude-sonnet-4-6` | Claude model |
| `SYSTEM_PROMPT` | *(built-in)* | Custom system prompt |

### Voice settings (all optional)

| Variable | Default | Description |
|----------|---------|-------------|
| `OPENAI_API_KEY` | — | OpenAI API key (Whisper + TTS) |
| `VOICE_MODE` | `full` | `full` = Whisper STT; `text-only` = WeChat built-in only |
| `WHISPER_MODEL` | `whisper-1` | Whisper model |
| `WHISPER_LANGUAGE` | — | Language hint for Whisper (e.g. `zh`, `ja`, `en`) |
| `TTS_MODEL` | `tts-1` | TTS model (`tts-1` or `tts-1-hd`) |
| `TTS_VOICE` | `alloy` | TTS voice: `alloy`, `echo`, `fable`, `onyx`, `nova`, `shimmer` |

Use a `.env` file in the project root:

```
ANTHROPIC_API_KEY=sk-ant-...
OPENAI_API_KEY=sk-...
VOICE_MODE=full
TTS_VOICE=nova
```

## Project Structure

```
src/
├── index.ts      CLI entry, command dispatch, .env loader
├── api.ts        WeChat iLink HTTP API (getUpdates, sendMessage, CDN upload)
├── types.ts      WeChat protocol type definitions
├── login.ts      QR code login flow with terminal QR display
├── config.ts     Credential & state storage (~/.weixin-claude-bridge/)
├── agent.ts      Claude agent (Anthropic SDK, multi-turn memory, voice annotation)
├── loop.ts       Long-poll message loop (backoff, session guard, voice pipeline)
├── media.ts      CDN download + AES-128-ECB decryption (image/voice/video/file)
├── transcode.ts  SILK ↔ WAV conversion via ffmpeg
├── stt.ts        Speech-to-text via OpenAI Whisper API
└── tts.ts        Text-to-speech via OpenAI TTS API
```

## How It Differs from OpenClaw Gateway

This project uses the same underlying WeChat iLink protocol that `@tencent-weixin/openclaw-weixin` implements, but replaces the full OpenClaw Gateway with a standalone message loop. This means:

- **No OpenClaw dependency** — single process, direct API-to-API bridge
- **No OpenClaw gateway/plugin architecture** — simpler to debug, modify, deploy
- **No routing, pairing, multi-agent, group chat** — only the core loop: DMs → Claude → DMs
- **Narrow scope, complete feature** — ~400 LOC of message loop with voice, images, multi-turn chat

## License

MIT
