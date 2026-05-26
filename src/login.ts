/**
 * QR code login flow for WeChat iLink Bot.
 * Generates a PNG QR code image saved to disk + prints the URL.
 * Handles QR display, polling, and token retrieval.
 */

import { randomUUID } from "node:crypto";
import { writeFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { exec } from "node:child_process";
import { fetchQRCode, pollQRStatus, DEFAULT_BASE_URL } from "./api.js";
import type { AccountConfig } from "./config.js";

// ─── Constants ──────────────────────────────────────────────────────────

const FIXED_BASE_URL = "https://ilinkai.weixin.qq.com";
const DEFAULT_BOT_TYPE = "3";
const ACTIVE_LOGIN_TTL_MS = 5 * 60_000;
const MAX_QR_REFRESH_COUNT = 3;

// ─── Types ──────────────────────────────────────────────────────────────

type ActiveLogin = {
  sessionKey: string;
  qrcode: string;
  qrcodeUrl: string;
  startedAt: number;
  currentApiBaseUrl?: string;
  pendingVerifyCode?: string;
};

type LoginResult = {
  connected: boolean;
  alreadyConnected?: boolean;
  account?: AccountConfig;
  message: string;
};

// ─── State ──────────────────────────────────────────────────────────────

const activeLogins = new Map<string, ActiveLogin>();

// ─── Helpers ────────────────────────────────────────────────────────────

function isLoginFresh(login: ActiveLogin): boolean {
  return Date.now() - login.startedAt < ACTIVE_LOGIN_TTL_MS;
}

function purgeExpiredLogins(): void {
  for (const [id, login] of activeLogins) {
    if (!isLoginFresh(login)) activeLogins.delete(id);
  }
}

async function readVerifyCodeFromStdin(prompt: string): Promise<string> {
  process.stdout.write(prompt);
  return new Promise((resolve) => {
    let input = "";
    const onData = (chunk: Buffer | string) => {
      const str = chunk.toString();
      input += str;
      if (input.includes("\n")) {
        process.stdin.removeListener("data", onData);
        process.stdin.pause();
        resolve(input.trim());
      }
    };
    process.stdin.resume();
    process.stdin.setEncoding("utf-8");
    process.stdin.on("data", onData);
  });
}

// ─── QR code display (PNG file + URL) ───────────────────────────────────

/**
 * Generate a PNG QR code file, print the path clearly,
 * and try to open it with the system image viewer.
 */
async function displayQRCode(qrcodeUrl: string, _qrCode: string): Promise<void> {
  console.log("");
  console.log("═".repeat(55));

  // Generate PNG QR code to file — encode the URL, not the raw code
  let pngPath: string | null = null;
  try {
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
    console.log("⚠️  生成 PNG 二维码失败:", String(err));
  }

  if (pngPath) {
    console.log("📱 二维码已保存为 PNG 图片:");
    console.log(`   ${pngPath}`);
    console.log("");

    // Try to open the PNG automatically
    try {
      const platform = process.platform;
      const cmd = platform === "win32"
        ? `start "" "${pngPath}"`
        : platform === "darwin"
        ? `open "${pngPath}"`
        : `xdg-open "${pngPath}"`;
      exec(cmd, () => { /* ignore errors */ });
      console.log("   (已尝试自动打开图片，如未弹出请手动打开)");
    } catch {
      // ignore
    }
  }

  // URL as fallback
  console.log("");
  console.log("🔗 或在浏览器中打开以下链接:");
  console.log(`   ${qrcodeUrl}`);
  console.log("");
  console.log("然后用手机微信扫码");
  console.log("═".repeat(55));
  console.log("");
}

async function refreshQRCode(
  activeLogin: ActiveLogin,
  botType: string,
  refreshCount: number,
): Promise<boolean> {
  console.log(`\n⏳ 正在刷新二维码...(${refreshCount}/${MAX_QR_REFRESH_COUNT})`);
  try {
    const qrResponse = await fetchQRCode(FIXED_BASE_URL, botType, []);
    activeLogin.qrcode = qrResponse.qrcode;
    activeLogin.qrcodeUrl = qrResponse.qrcode_img_content;
    activeLogin.startedAt = Date.now();
    console.log("🔄 二维码已更新，请重新扫描。");
    await displayQRCode(qrResponse.qrcode_img_content, qrResponse.qrcode);
    return true;
  } catch (err) {
    console.log(`刷新失败: ${String(err)}`);
    return false;
  }
}

// ─── Public API ─────────────────────────────────────────────────────────

export async function startLogin(
  existingTokenList: string[],
): Promise<{ qrcodeUrl: string; qrcode: string; sessionKey: string }> {
  purgeExpiredLogins();
  const sessionKey = randomUUID();

  const qrResponse = await fetchQRCode(FIXED_BASE_URL, DEFAULT_BOT_TYPE, existingTokenList);

  activeLogins.set(sessionKey, {
    sessionKey,
    qrcode: qrResponse.qrcode,
    qrcodeUrl: qrResponse.qrcode_img_content,
    startedAt: Date.now(),
  });

  return {
    qrcodeUrl: qrResponse.qrcode_img_content,
    qrcode: qrResponse.qrcode,
    sessionKey,
  };
}

export async function waitForLogin(
  sessionKey: string,
  timeoutMs: number = 480_000,
): Promise<LoginResult> {
  const activeLogin = activeLogins.get(sessionKey);
  if (!activeLogin) {
    return { connected: false, message: "当前没有进行中的登录，请先发起登录。" };
  }

  if (!isLoginFresh(activeLogin)) {
    activeLogins.delete(sessionKey);
    return { connected: false, message: "二维码已过期，请重新生成。" };
  }

  const deadline = Date.now() + Math.max(timeoutMs, 1000);
  let scannedPrinted = false;
  let qrRefreshCount = 1;

  activeLogin.currentApiBaseUrl = FIXED_BASE_URL;

  while (Date.now() < deadline) {
    try {
      const currentBaseUrl = activeLogin.currentApiBaseUrl ?? FIXED_BASE_URL;
      const statusResponse = await pollQRStatus(
        currentBaseUrl,
        activeLogin.qrcode,
        activeLogin.pendingVerifyCode,
      );

      switch (statusResponse.status) {
        case "wait":
          break;

        case "scaned":
          if (activeLogin.pendingVerifyCode) {
            activeLogin.pendingVerifyCode = undefined;
          }
          if (!scannedPrinted) {
            console.log("\n✅ 已扫码，正在验证...");
            scannedPrinted = true;
          }
          break;

        case "need_verifycode": {
          const prompt = activeLogin.pendingVerifyCode
            ? "❌ 你输入的数字不匹配，请重新输入："
            : "输入手机微信显示的数字，以继续连接：";
          const code = await readVerifyCodeFromStdin(prompt);
          activeLogin.pendingVerifyCode = code;
          continue;
        }

        case "expired":
          qrRefreshCount++;
          if (qrRefreshCount > MAX_QR_REFRESH_COUNT) {
            activeLogins.delete(sessionKey);
            return { connected: false, message: "二维码多次失效，请稍后再试。" };
          }
          console.log("\n⏳ 二维码已过期，正在刷新...");
          if (!await refreshQRCode(activeLogin, DEFAULT_BOT_TYPE, qrRefreshCount)) {
            activeLogins.delete(sessionKey);
            return { connected: false, message: "刷新二维码失败。" };
          }
          scannedPrinted = false;
          break;

        case "verify_code_blocked":
          console.log("\n⛔ 多次输入错误，请稍后再试。");
          activeLogin.pendingVerifyCode = undefined;
          qrRefreshCount++;
          if (qrRefreshCount > MAX_QR_REFRESH_COUNT) {
            activeLogins.delete(sessionKey);
            return { connected: false, message: "多次输入错误，连接流程已停止。" };
          }
          if (!await refreshQRCode(activeLogin, DEFAULT_BOT_TYPE, qrRefreshCount)) {
            activeLogins.delete(sessionKey);
            return { connected: false, message: "刷新二维码失败。" };
          }
          scannedPrinted = false;
          break;

        case "binded_redirect":
          console.log("\n✅ 已连接过，无需重复连接。");
          activeLogins.delete(sessionKey);
          return { connected: false, alreadyConnected: true, message: "已连接过此 Bridge，无需重复连接。" };

        case "scaned_but_redirect":
          if (statusResponse.redirect_host) {
            activeLogin.currentApiBaseUrl = `https://${statusResponse.redirect_host}`;
          }
          break;

        case "confirmed": {
          if (!statusResponse.ilink_bot_id) {
            activeLogins.delete(sessionKey);
            return { connected: false, message: "登录失败：服务器未返回 ilink_bot_id。" };
          }

          const token = statusResponse.bot_token;
          const accountId = statusResponse.ilink_bot_id;
          const baseUrl = statusResponse.baseurl || DEFAULT_BASE_URL;
          const userId = statusResponse.ilink_user_id;

          activeLogins.delete(sessionKey);

          if (!token) {
            return { connected: false, message: "登录失败：服务器未返回 bot_token。" };
          }

          return {
            connected: true,
            account: { accountId, token, baseUrl, userId },
            message: "已连接！",
          };
        }
      }
    } catch (err) {
      activeLogins.delete(sessionKey);
      return { connected: false, message: `登录失败: ${String(err)}` };
    }

    await new Promise((r) => setTimeout(r, 1000));
  }

  activeLogins.delete(sessionKey);
  return { connected: false, message: "登录超时，请重试。" };
}
