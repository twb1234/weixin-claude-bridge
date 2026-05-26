/**
 * Configuration and credential management.
 * Stores tokens and config in ~/.weixin-claude-bridge/
 */

import { mkdirSync, readFileSync, writeFileSync, existsSync, unlinkSync } from "node:fs";
import { resolve } from "node:path";
import { homedir } from "node:os";

import { DEFAULT_BASE_URL } from "./api.js";

// ─── State directory ────────────────────────────────────────────────────

function stateDir(): string {
  return resolve(homedir(), ".weixin-claude-bridge");
}

function accountsDir(): string {
  return resolve(stateDir(), "accounts");
}

function accountIndexPath(): string {
  return resolve(stateDir(), "accounts.json");
}

function accountFilePath(accountId: string): string {
  return resolve(accountsDir(), `${accountId}.json`);
}

function syncBufPath(accountId: string): string {
  return resolve(stateDir(), `${accountId}.sync`);
}

function contextTokensPath(accountId: string): string {
  return resolve(stateDir(), `${accountId}.context-tokens.json`);
}

// ─── Types ──────────────────────────────────────────────────────────────

export interface AccountConfig {
  accountId: string;
  token: string;
  baseUrl: string;
  userId?: string;
}

interface AccountStoreEntry {
  token: string;
  savedAt: string;
  baseUrl: string;
  userId?: string;
}

// ─── Account storage ────────────────────────────────────────────────────

function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true });
}

export function saveAccount(account: AccountConfig): void {
  const dir = accountsDir();
  ensureDir(dir);

  const entry: AccountStoreEntry = {
    token: account.token,
    savedAt: new Date().toISOString(),
    baseUrl: account.baseUrl || DEFAULT_BASE_URL,
  };
  if (account.userId) {
    entry.userId = account.userId;
  }

  writeFileSync(accountFilePath(account.accountId), JSON.stringify(entry, null, 2), "utf-8");

  // Update index
  const existing = listAccountIds();
  if (!existing.includes(account.accountId)) {
    existing.push(account.accountId);
    ensureDir(stateDir());
    writeFileSync(accountIndexPath(), JSON.stringify(existing, null, 2), "utf-8");
  }
}

export function loadAccount(accountId: string): AccountConfig | null {
  try {
    const filePath = accountFilePath(accountId);
    if (!existsSync(filePath)) return null;
    const raw = readFileSync(filePath, "utf-8");
    const entry = JSON.parse(raw) as AccountStoreEntry;
    return {
      accountId,
      token: entry.token,
      baseUrl: entry.baseUrl || DEFAULT_BASE_URL,
      userId: entry.userId,
    };
  } catch {
    return null;
  }
}

export function listAccountIds(): string[] {
  try {
    const filePath = accountIndexPath();
    if (!existsSync(filePath)) return [];
    const raw = readFileSync(filePath, "utf-8");
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((id: unknown): id is string => typeof id === "string");
  } catch {
    return [];
  }
}

export function listAccounts(): AccountConfig[] {
  return listAccountIds()
    .map((id) => loadAccount(id))
    .filter((a): a is AccountConfig => a !== null);
}

export function listTokens(): string[] {
  return listAccounts()
    .map((a) => a.token)
    .filter(Boolean);
}

export function removeAccount(accountId: string): void {
  try {
    const filePath = accountFilePath(accountId);
    if (existsSync(filePath)) unlinkSync(filePath);
    try { unlinkSync(syncBufPath(accountId)); } catch { /* ok */ }
    try { unlinkSync(contextTokensPath(accountId)); } catch { /* ok */ }

    const ids = listAccountIds().filter((id) => id !== accountId);
    writeFileSync(accountIndexPath(), JSON.stringify(ids, null, 2), "utf-8");
  } catch { /* best effort */ }
}

// ─── Sync buf (for getUpdates resume) ───────────────────────────────────

export function loadSyncBuf(accountId: string): string {
  try {
    const filePath = syncBufPath(accountId);
    if (!existsSync(filePath)) return "";
    return readFileSync(filePath, "utf-8");
  } catch {
    return "";
  }
}

export function saveSyncBuf(accountId: string, buf: string): void {
  try {
    ensureDir(stateDir());
    writeFileSync(syncBufPath(accountId), buf, "utf-8");
  } catch { /* best effort */ }
}

// ─── Context tokens ─────────────────────────────────────────────────────

const contextTokenCache = new Map<string, string>();

function ctxKey(accountId: string, userId: string): string {
  return `${accountId}:${userId}`;
}

export function loadContextTokens(accountId: string): void {
  try {
    const filePath = contextTokensPath(accountId);
    if (!existsSync(filePath)) return;
    const tokens = JSON.parse(readFileSync(filePath, "utf-8")) as Record<string, string>;
    for (const [userId, token] of Object.entries(tokens)) {
      if (typeof token === "string" && token) {
        contextTokenCache.set(ctxKey(accountId, userId), token);
      }
    }
  } catch { /* best effort */ }
}

function persistContextTokens(accountId: string): void {
  try {
    const prefix = `${accountId}:`;
    const tokens: Record<string, string> = {};
    for (const [k, v] of contextTokenCache) {
      if (k.startsWith(prefix)) tokens[k.slice(prefix.length)] = v;
    }
    ensureDir(stateDir());
    writeFileSync(contextTokensPath(accountId), JSON.stringify(tokens, null, 0), "utf-8");
  } catch { /* best effort */ }
}

export function setContextToken(accountId: string, userId: string, token: string): void {
  contextTokenCache.set(ctxKey(accountId, userId), token);
  persistContextTokens(accountId);
}

export function getContextToken(accountId: string, userId: string): string | undefined {
  return contextTokenCache.get(ctxKey(accountId, userId));
}
