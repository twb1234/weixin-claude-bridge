#!/usr/bin/env node
/**
 * weixin-claude-bridge — Connect Claude AI to WeChat.
 *
 * Usage:
 *   weixin-claude login              Scan QR code to connect a WeChat account
 *   weixin-claude start              Start the message bridge
 *   weixin-claude list               List connected accounts
 *   weixin-claude logout <id>        Remove an account
 *
 * Environment variables:
 *   ANTHROPIC_API_KEY    Anthropic API key (required)
 *   ANTHROPIC_MODEL      Model to use (default: claude-sonnet-4-6)
 *   SYSTEM_PROMPT        Custom system prompt for Claude
 */

import { startLogin, waitForLogin } from "./login.js";
import { startLoop } from "./loop.js";
import { saveAccount, loadAccount, listAccounts, removeAccount, loadContextTokens } from "./config.js";
import type { AccountConfig } from "./config.js";

// ─── CLI dispatch ───────────────────────────────────────────────────────

async function main(): Promise<void> {
  const command = process.argv[2] ?? "start";

  switch (command) {
    case "login":
      await cmdLogin();
      break;
    case "start":
      await cmdStart();
      break;
    case "list":
      await cmdList();
      break;
    case "logout":
      await cmdLogout();
      break;
    case "help":
    case "--help":
    case "-h":
      printHelp();
      break;
    default:
      console.error(`Unknown command: ${command}`);
      printHelp();
      process.exit(1);
  }
}

// ─── Commands ───────────────────────────────────────────────────────────

async function cmdLogin(): Promise<void> {
  console.log("🔑 正在启动微信登录...\n");

  // Pass existing tokens so server knows about previously bound bots
  const existingTokens = listAccounts().map((a) => a.token);

  try {
    const { qrcodeUrl, qrcode, sessionKey } = await startLogin(existingTokens);

    console.log("🔑 用手机微信扫码连接：");
    await displayQRCode(qrcodeUrl, qrcode);
    console.log("正在等待扫码...\n");

    const result = await waitForLogin(sessionKey, 480_000);

    if (result.connected && result.account) {
      saveAccount(result.account);
      console.log(`\n✅ ${result.message}`);
      console.log(`   Account: ${result.account.accountId}`);
      console.log(`\n运行 'npm start' 或 'weixin-claude start' 启动消息桥接。`);
    } else if (result.alreadyConnected) {
      console.log(`\n${result.message}`);
    } else {
      console.error(`\n❌ ${result.message}`);
      process.exit(1);
    }
  } catch (err) {
    console.error(`❌ 登录失败: ${String(err)}`);
    process.exit(1);
  }
}

async function cmdStart(): Promise<void> {
  const accounts = listAccounts();

  if (accounts.length === 0) {
    console.error("❌ 没有已连接的账号。");
    console.error("   请先运行: weixin-claude login");
    process.exit(1);
  }

  // Check API key (supports both ANTHROPIC_API_KEY and ANTHROPIC_AUTH_TOKEN)
  if (!process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN) {
    // Try loading .env file
    try {
      const { readFileSync, existsSync } = await import("node:fs");
      const { resolve, dirname } = await import("node:path");
      const { fileURLToPath } = await import("node:url");

      const __filename = fileURLToPath(import.meta.url);
      const __dirname = dirname(__filename);

      // Walk up to find .env
      let dir = __dirname;
      const root = resolve("/");
      let envLoaded = false;
      while (dir && dir !== root) {
        const envPath = resolve(dir, ".env");
        if (existsSync(envPath)) {
          const envContent = readFileSync(envPath, "utf-8");
          for (const line of envContent.split("\n")) {
            const trimmed = line.trim();
            if (trimmed && !trimmed.startsWith("#")) {
              const eqIdx = trimmed.indexOf("=");
              if (eqIdx > 0) {
                const key = trimmed.slice(0, eqIdx).trim();
                const value = trimmed.slice(eqIdx + 1).trim();
                if (!process.env[key]) {
                  process.env[key] = value;
                }
              }
            }
          }
          envLoaded = true;
          break;
        }
        dir = resolve(dir, "..");
      }

      if (!envLoaded || (!process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN)) {
        console.error("❌ ANTHROPIC_API_KEY 或 ANTHROPIC_AUTH_TOKEN 环境变量未设置。");
        console.error("   在项目目录新建 .env 文件写入 API key 即可。");
        process.exit(1);
      }
    } catch {
      console.error("❌ ANTHROPIC_API_KEY 或 ANTHROPIC_AUTH_TOKEN 环境变量未设置。");
      process.exit(1);
    }
  }

  console.log(`🤖 WeChat ←→ Claude Bridge`);
  console.log(`   Model: ${process.env.ANTHROPIC_MODEL ?? "claude-sonnet-4-6"}`);
  console.log(`   Accounts: ${accounts.length}\n`);

  // Load context tokens for resume
  for (const account of accounts) {
    loadContextTokens(account.accountId);
  }

  // Graceful shutdown
  const abortController = new AbortController();

  const shutdown = () => {
    console.log("\n🛑 Shutting down...");
    abortController.abort();
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  // Start a loop for each account
  const loops = accounts.map((account) => startLoop(account, abortController.signal));

  try {
    await Promise.all(loops);
  } catch (err) {
    console.error(`Fatal error: ${String(err)}`);
    process.exit(1);
  }

  console.log("Goodbye!");
}

async function cmdList(): Promise<void> {
  const accounts = listAccounts();

  if (accounts.length === 0) {
    console.log("没有已连接的账号。");
    console.log("运行 'weixin-claude login' 添加账号。");
    return;
  }

  console.log(`已连接 ${accounts.length} 个账号:\n`);
  for (const account of accounts) {
    console.log(`  ${account.accountId}`);
    console.log(`    baseUrl: ${account.baseUrl}`);
    if (account.userId) {
      console.log(`    userId: ${account.userId}`);
    }
    console.log();
  }
}

async function cmdLogout(): Promise<void> {
  const accountId = process.argv[3];

  if (!accountId) {
    console.error("用法: weixin-claude logout <accountId>");
    console.error("先用 'weixin-claude list' 查看已连接的账号。");
    process.exit(1);
  }

  const account = loadAccount(accountId);
  if (!account) {
    console.error(`账号 '${accountId}' 不存在。`);
    process.exit(1);
  }

  removeAccount(accountId);
  console.log(`✅ 已移除账号: ${accountId}`);
}

// ─── Help ───────────────────────────────────────────────────────────────

function printHelp(): void {
  console.log(`
weixin-claude-bridge — 将 Claude AI 接入微信个人号

用法:
  weixin-claude login              扫码连接微信账号
  weixin-claude start              启动消息桥接
  weixin-claude list               列出已连接的账号
  weixin-claude logout <id>        移除账号

环境变量:
  ANTHROPIC_API_KEY    Anthropic API Key (必需)
  ANTHROPIC_MODEL      使用的模型 (默认: claude-sonnet-4-6)
  SYSTEM_PROMPT        自定义系统提示词

快速开始:
  export ANTHROPIC_API_KEY=sk-ant-...
  weixin-claude login
  weixin-claude start
`.trim());
}

// ─── QR display helper ──────────────────────────────────────────────────

async function displayQRCode(qrcodeUrl: string, _qrCode: string): Promise<void> {
  console.log("");
  console.log("═".repeat(55));

  // Generate PNG QR code — encode the URL, not the raw code
  let pngPath: string | null = null;
  try {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const QRCode = await import("qrcode");
    const qrDir = resolve(process.cwd(), "qr-codes");
    mkdirSync(qrDir, { recursive: true });
    pngPath = resolve(qrDir, `wechat-login-${Date.now()}.png`);
    await QRCode.toFile(pngPath, qrcodeUrl, {
      type: "png",
      width: 400,
      margin: 2,
      color: { dark: "#000000", light: "#FFFFFF" },
    });
  } catch (err) {
    console.log("⚠️  QR PNG generation failed:", String(err));
  }

  if (pngPath) {
    console.log("📱 QR code saved as PNG:");
    console.log(`   ${pngPath}`);
    // Try auto-open
    try {
      const { exec } = await import("node:child_process");
      const cmd = process.platform === "win32"
        ? `start "" "${pngPath}"`
        : process.platform === "darwin"
        ? `open "${pngPath}"`
        : `xdg-open "${pngPath}"`;
      exec(cmd, () => {});
      console.log("   (attempted to auto-open the image)");
    } catch { /* ok */ }
  }

  console.log("");
  console.log("🔗 Or open this link in browser:");
  console.log(`   ${qrcodeUrl}`);
  console.log("");
  console.log("Then scan with WeChat on your phone");
  console.log("═".repeat(55));
  console.log("");

  // Also try terminal QR as bonus
  try {
    const qrterm = await import("qrcode-terminal");
    qrterm.default.generate(qrcodeUrl, { small: true });
  } catch { /* ok */ }
}

// ─── Entry ──────────────────────────────────────────────────────────────

main().catch((err) => {
  console.error(`Fatal: ${String(err)}`);
  process.exit(1);
});
