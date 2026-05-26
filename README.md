# weixin-claude-bridge

[![License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D22-green.svg)](https://nodejs.org)
[![Author](https://img.shields.io/badge/author-twb1234-orange.svg)](https://github.com/twb1234)

将 Claude / DeepSeek 等 AI 大模型接入微信个人号。基于微信官方 iLink Bot API，不依赖 OpenClaw Gateway。

Connect Claude, DeepSeek, or any Anthropic-compatible LLM to your personal WeChat account — zero OpenClaw dependency.

---

## 架构 / Architecture

```
微信 ↔ iLink API (长轮询) ↔ weixin-claude-bridge
                               ├── Anthropic 兼容 API (文本 + 图片理解)
                               ├── OpenAI Whisper (语音 → 文字)
                               └── OpenAI TTS (文字 → 语音)
```

## 快速开始 / Quick Start

### 前提条件

- **Node.js >= 22**
- 微信账号（需绑定银行卡，微信安全策略要求）
- API Key：
  - 必选：Anthropic 兼容 API（Claude / DeepSeek 等）
  - 可选：OpenAI API（语音转文字 + 语音回复）

### 安装 / Install

```bash
git clone https://github.com/twb1234/weixin-claude-bridge.git
cd weixin-claude-bridge
npm install
npm run build
```

### 连接 / Connect

```bash
# 在项目根目录创建 .env 文件
# Claude 官方：
echo "ANTHROPIC_API_KEY=sk-ant-..." > .env
# DeepSeek（Anthropic 兼容模式）：
echo "ANTHROPIC_AUTH_TOKEN=sk-..." >> .env
echo "ANTHROPIC_BASE_URL=https://api.deepseek.com/anthropic" >> .env
echo "ANTHROPIC_MODEL=deepseek-v4-pro" >> .env

# 扫码连接微信
npm run login    # 生成 PNG 二维码，微信扫码

# 启动消息桥接
npm run dev      # 启动后即可在微信里跟 AI 对话
```

## 命令 / Commands

| 命令 | 说明 |
|------|------|
| `weixin-claude login` | 扫码连接微信账号 / Scan QR to connect |
| `weixin-claude start` | 启动消息桥接 / Start the bridge |
| `weixin-claude list` | 列出已连接账号 / List connected accounts |
| `weixin-claude logout <id>` | 移除账号 / Remove an account |

## 消息支持 / Message Support

| 类型 | 接收 | 发送 |
|------|------|------|
| 文字消息 | ✅ | ✅ |
| 图片消息 | ✅ 自动下载解密，传给 Claude 多模态理解 | ❌ |
| 语音消息 | ✅ 微信内置转文字（免费）+ Whisper STT（可选） | — |
| 语音回复 | — | ✅ `/voice` 命令 → TTS → SILK → 发送 |
| 视频 / 文件 | ❌ | ❌ |

### 聊天内置命令 / In-chat Commands

| 命令 | 说明 |
|------|------|
| `/voice` | 切换到语音回复模式，后续回复转为语音 |
| `/clear` | 清除当前对话历史 |

## 语音处理 / Voice Processing

### 第一级：微信内置（默认，免费）

微信会自动将中文语音转文字（`voice_item.text`），零配置即可使用。

### 第二级：Whisper STT（设置 `VOICE_MODE=full`）

更高准确率，支持非中文语言：

```
微信语音 → CDN 下载加密 SILK → AES-128-ECB 解密 → ffmpeg 转 WAV → Whisper API 转写 → Claude
```

依赖：`ffmpeg` + `OPENAI_API_KEY`

### 第三级：语音回复（`/voice` 命令）

```
Claude 文本回复 → TTS API → WAV → ffmpeg 转 SILK → 加密上传 CDN → 发送语音消息
```

依赖：同上。

## 环境变量 / Environment Variables

### 必选

| 变量 | 说明 |
|------|------|
| `ANTHROPIC_API_KEY` | Anthropic API Key（Claude 官方） |
| 或 `ANTHROPIC_AUTH_TOKEN` | 兼容 API 的 Auth Token（DeepSeek 等） |

### 模型配置

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `ANTHROPIC_BASE_URL` | `https://api.anthropic.com` | 自定义 API 地址（DeepSeek 填 `https://api.deepseek.com/anthropic`） |
| `ANTHROPIC_MODEL` | `claude-sonnet-4-6` | 模型名称 |
| `SYSTEM_PROMPT` | *(内置)* | 自定义系统提示词 |

### 语音配置（可选）

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `OPENAI_API_KEY` | — | OpenAI API Key（Whisper + TTS） |
| `VOICE_MODE` | `full` | `full` = Whisper 转写; `text-only` = 仅用微信内置 |
| `WHISPER_MODEL` | `whisper-1` | Whisper 模型 |
| `WHISPER_LANGUAGE` | — | 语言提示（如 `zh`、`en`） |
| `TTS_MODEL` | `tts-1` | TTS 模型 |
| `TTS_VOICE` | `alloy` | TTS 语音：`alloy`/`echo`/`fable`/`onyx`/`nova`/`shimmer` |

## 项目结构 / Project Structure

```
src/
├── index.ts       CLI 入口，命令分发，.env 加载
├── api.ts         微信 iLink HTTP API（getUpdates, sendMessage, CDN 上传）
├── types.ts       微信协议类型定义
├── login.ts       QR 码扫码登录（生成 PNG + 终端显示）
├── config.ts      凭据存储（~/.weixin-claude-bridge/）
├── agent.ts       AI 代理（Anthropic SDK 兼容，多轮记忆，语音标注）
├── loop.ts        长轮询消息循环（退避重试、session 过期、语音管道）
├── media.ts       CDN 下载 + AES-128-ECB 解密（图片/语音/视频/文件）
├── transcode.ts   SILK ↔ WAV 转码（ffmpeg）
├── stt.ts         语音转文字（OpenAI Whisper）
└── tts.ts         文字转语音（OpenAI TTS）
```

## 与 OpenClaw Gateway 的区别

本项目使用与 `@tencent-weixin/openclaw-weixin` 相同的微信底层协议，但将完整的 OpenClaw Gateway 替换为一个独立的 Node.js 进程：

- **零 OpenClaw 依赖** — 单进程，直接 API 到 API
- **代码简洁** — 消息循环约 400 行，整个项目约 1500 行，易于理解和修改
- **专注核心** — 私聊 → AI → 回复，不做群管理、多 Agent 路由等高级功能
- **支持多种 API** — Claude 官方、DeepSeek、任何 Anthropic 兼容的 API

## 支持的 API 后端

| 后端 | ANTHROPIC_BASE_URL | Key 变量 |
|------|--------------------|----------|
| Claude (Anthropic) | 默认，无需设置 | `ANTHROPIC_API_KEY` |
| DeepSeek | `https://api.deepseek.com/anthropic` | `ANTHROPIC_AUTH_TOKEN` |
| 其他兼容 API | 自定义 | `ANTHROPIC_AUTH_TOKEN` |

## License

MIT
