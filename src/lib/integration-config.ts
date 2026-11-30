import { db } from "@/lib/db";
import crypto from "crypto";

// ============================================================
// Integration Config — DB-backed settings with env fallback.
// ============================================================
// Stores ERPNext connection settings in DB so they can be
// edited via admin UI without restarting the server.
//
// Priority: DB > env vars > empty
// Secrets (isSecret=true) are encrypted with AES-256-GCM
// (C13: migrated from AES-256-CBC; GCM provides authenticated
// encryption — integrity + confidentiality).
// Encryption key: INTEGRATION_ENCRYPTION_KEY env var
//   (fallback: derived from NEXTAUTH_SECRET for dev convenience)
//
// In-memory cache: loaded once, refreshed on save.
// ============================================================

// C13: AES-256-GCM (authenticated encryption).
// - 12-byte IV (GCM standard)
// - 16-byte auth tag (integrity check)
// - Format: iv_hex:auth_tag_hex:ciphertext_hex (3 parts)
// - Legacy CBC values (iv_hex:ciphertext_hex, 2 parts) are still
//   decryptable for migration; new writes always use GCM.
const ALGO = "aes-256-gcm";
const IV_LENGTH = 12; // GCM standard IV length
const TAG_LENGTH = 16;

// Security fix: refuse to use publicly known key in production.
const ENCRYPTION_KEY = (() => {
  const key = process.env.INTEGRATION_ENCRYPTION_KEY || process.env.NEXTAUTH_SECRET;
  if (!key && process.env.NODE_ENV === "production") {
    throw new Error(
      "FATAL: INTEGRATION_ENCRYPTION_KEY or NEXTAUTH_SECRET env var required " +
      "in production for encrypting ERPNext/Midtrans credentials. " +
      "Generate one with: openssl rand -base64 32"
    );
  }
  return key || "dev-encryption-key-change-in-production-32b";
})();

// Pad/truncate key to 32 bytes for AES-256 (SHA-256 derivation).
function getKey(): Buffer {
  return crypto.createHash("sha256").update(ENCRYPTION_KEY).digest();
}

// C13: AES-256-GCM (authenticated encryption) — replaces insecure CBC.
// GCM provides integrity verification: any tampering with ciphertext
// (or auth tag) is detected and decrypt() throws.
export function encrypt(text: string): string {
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGO, getKey(), iv);
  const ct = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  // Format: iv:tag:ciphertext (all hex)
  return [iv, tag, ct].map((b) => b.toString("hex")).join(":");
}

export function decrypt(encryptedText: string): string {
  // C13: No plaintext fallback — if value can't be decrypted, throw.
  // Previous code returnasswlaintext on failure, allowing an attacker
  // with DB write access to overwrite encrypted secret with wlaintext
  // and have the system silently use it.
  const parts = encryptedText.split(":");
  if (parts.length === 3) {
    // GCM format: iv:tag:ct
    const [ivHex, tagHex, ctHex] = parts;
    try {
      const decipher = crypto.createDecipheriv(ALGO, getKey(), Buffer.from(ivHex, "hex"));
      decipher.setAuthTag(Buffer.from(tagHex, "hex"));
      return Buffer.concat([decipher.update(Buffer.from(ctHex, "hex")), decipher.final()]).toString("utf8");
    } catch {
      throw new Error("Decryption failed (GCM): ciphertext may be tampered");
    }
  }
  // Legacy CBC format (iv:ct) — attempt backward-compatible decrypt
  // for migration. Existing DB rows written before C13 use this format.
  if (parts.length === 2) {
    const [ivHex, ctHex] = parts;
    try {
      const decipher = crypto.createDecipheriv("aes-256-cbc", getKey(), Buffer.from(ivHex, "hex"));
      return Buffer.concat([decipher.update(Buffer.from(ctHex, "hex")), decipher.final()]).toString("utf8");
    } catch {
      throw new Error("Decryption failed (legacy CBC): re-configure this integration setting");
    }
  }
  // C13: No plaintext fallback — throw instead of returning raw value.
  throw new Error("Invalid encrypted value format — re-configure this integration setting");
}

export interface ErpConfig {
  url: string;
  apiKey: string;
  apiSecret: string;
  site: string;
  warehouse: string;
  company: string;
}

// Default config keys
export const ERP_KEYS = {
  URL: "erpnext_url",
  API_KEY: "erpnext_api_key",
  API_SECRET: "erpnext_api_secret",
  SITE: "erpnext_site",
  WAREHOUSE: "erpnext_warehouse",
  COMPANY: "erpnext_company",
} as const;

// ============================================================
// Midtrans config keys — payment gateway integration.
// ============================================================
// environment: "sandbox" | "production"
//   sandbox    → use Snap sandbox URL (app.sandbox.midtrans.com)
//   production → use Snap production URL (app.midtrans.com)
// serverKey  → from Midtrans dashboard (per env). SECRET.
// clientKey  → from Midtrans dashboard (per env). Public (used
//              by Snap.js on the frontend).
// enabled    → "true" | "false". Master toggle. When false,
//              checkout falls back to mock payment flow.
// ============================================================

export const MIDTRANS_KEYS = {
  ENVIRONMENT: "midtrans_environment",
  SERVER_KEY: "midtrans_server_key",
  CLIENT_KEY: "midtrans_client_key",
  ENABLED: "midtrans_enabled",
} as const;

// ============================================================
// WhatsApp gateway config keys — order notifications.
// ============================================================
// provider: "fonnte" | "wablas" | "mock"
//   fonnte → https://api.fonnte.com/send-message
//   wablas → https://console.wablas.com/api/send-message
//   mock   → log to console (dev, no real send)
// apiKey  → provider API token. SECRET.
// sender  → sender phone (Wablas) or token (Fonnte). Provider-specific.
// enabled → master toggle. When false, no WA sent (saves credits).
// ============================================================

export const WA_KEYS = {
  PROVIDER: "wa_provider",
  API_KEY: "wa_api_key",
  SENDER: "wa_sender",
  ENABLED: "wa_enabled",
  /// Admin phone number for order + payment notifications (E.164 format
  /// without "+", e.g. "6281234567890"). Used by notifyAdminNewOrder
  /// + notifyPaymentNeedsVerification. Empty = admin notifications disabled.
  ADMIN_PHONE: "wa_admin_phone",
} as const;

// ============================================================
// Email (SMTP) config keys — for order confirmation + invoice PDF.
// ============================================================
// host: SMTP server (e.g. smtp.gmail.com, smtp.mailgun.org)
// port: 587 (STARTTLS) or 465 (SSL)
// user: SMTP username (e.g. your-email@gmail.com)
// password: SMTP password or app-specific password. SECRET.
// fromName: Display name in From field (e.g. "SayurLogi")
// fromEmail: From email address (e.g. noreply@sayurlogi.id)
// enabled: master toggle. When false, no emails sent.
// ============================================================

export const EMAIL_KEYS = {
  HOST: "email_host",
  PORT: "email_port",
  USER: "email_user",
  PASSWORD: "email_password",
  FROM_NAME: "email_from_name",
  FROM_EMAIL: "email_from_email",
  ENABLED: "email_enabled",
} as const;

const SECRET_KEYS = new Set([
  ERP_KEYS.API_SECRET,
  MIDTRANS_KEYS.SERVER_KEY,
  WA_KEYS.API_KEY,
  EMAIL_KEYS.PASSWORD,
]);

/**
 * C13: Safe wrapper around decrypt() for use in config loaders.
 * On failure (tampered ciphertext, invalid format, bad legacy value),
 * logs a warning and returns "" so a single broken secret doesn't
 * crash the server or break unrelated config keys. Caller then falls
 * back to env / empty as appropriate.
 *
 * Exported so sibling modules (email-service, google-maps, biteship)
 * can share the same safe-decrypt behavior instead of re-implementing
 * try/catch (or worse, falling back to the raw ciphertext).
 */
export function safeDecrypt(key: string, encryptedValue: string): string {
  try {
    return decrypt(encryptedValue);
  } catch (err) {
    console.warn(
      `[integration-config] Failed to decrypt key "${key}" — treating as empty. ` +
      `Admin should re-save this integration setting to re-encrypt with AES-256-GCM. ` +
      `Cause:`,
      err instanceof Error ? err.message : err
    );
    return "";
  }
}

// In-memory cache
let cachedConfig: ErpConfig | null = null;
let cacheLoaded = false;

/**
 * Get ERPNext config from DB (with env fallback).
 * Uses in-memory cache for sync access after first load.
 * Call refreshConfig() after saving new config.
 */
export function getErpConfig(): ErpConfig {
  if (cacheLoaded && cachedConfig) {
    return cachedConfig;
  }
  // Return env-based config as fallback (sync, for first call before cache loads)
  return {
    url: process.env.ERPNEXT_URL || "",
    apiKey: process.env.ERPNEXT_API_KEY || "",
    apiSecret: process.env.ERPNEXT_API_SECRET || "",
    site: process.env.ERPNEXT_SITE || "",
    warehouse: process.env.ERPNEXT_WAREHOUSE || "Stores - S",
    company: process.env.ERPNEXT_COMPANY || "SayurLogi",
  };
}

/**
 * Load config from DB into cache (async, call on startup or after save).
 * Falls back to env vars if DB is empty.
 */
export async function loadErpConfig(): Promise<ErpConfig> {
  try {
    const rows = await db.integrationConfig.findMany();
    const configMap: Record<string, string> = {};
    rows.forEach((row) => {
      // C13: safeDecrypt so one bad secret doesn't abort entire config load
      configMap[row.key] = row.isSecret ? safeDecrypt(row.key, row.value) : row.value;
    });

    cachedConfig = {
      url: configMap[ERP_KEYS.URL] || process.env.ERPNEXT_URL || "",
      apiKey: configMap[ERP_KEYS.API_KEY] || process.env.ERPNEXT_API_KEY || "",
      apiSecret: configMap[ERP_KEYS.API_SECRET] || process.env.ERPNEXT_API_SECRET || "",
      site: configMap[ERP_KEYS.SITE] || process.env.ERPNEXT_SITE || "",
      warehouse: configMap[ERP_KEYS.WAREHOUSE] || process.env.ERPNEXT_WAREHOUSE || "Stores - S",
      company: configMap[ERP_KEYS.COMPANY] || process.env.ERPNEXT_COMPANY || "SayurLogi",
    };
    cacheLoaded = true;
    return cachedConfig;
  } catch (err) {
    console.warn("[integration-config] Failed to load from DB, using env:", err);
    // Fallback to env
    cachedConfig = {
      url: process.env.ERPNEXT_URL || "",
      apiKey: process.env.ERPNEXT_API_KEY || "",
      apiSecret: process.env.ERPNEXT_API_SECRET || "",
      site: process.env.ERPNEXT_SITE || "",
      warehouse: process.env.ERPNEXT_WAREHOUSE || "Stores - S",
      company: process.env.ERPNEXT_COMPANY || "SayurLogi",
    };
    cacheLoaded = true;
    return cachedConfig;
  }
}

/**
 * Refresh cache (call after saving new config).
 */
export async function refreshConfig(): Promise<ErpConfig> {
  cacheLoaded = false;
  return loadErpConfig();
}

/**
 * Save a config value to DB.
 * If isSecret, encrypts the value before saving.
 */
export async function setConfigValue(key: string, value: string, isSecret = false): Promise<void> {
  const storedValue = isSecret ? encrypt(value) : value;
  await db.integrationConfig.upsert({
    where: { key },
    create: { key, value: storedValue, isSecret },
    update: { value: storedValue, isSecret },
  });
}

/**
 * Get all config values for display (masks secrets).
 */
export async function getAllConfigForDisplay(): Promise<Record<string, { value: string; isSecret: boolean }>> {
  const rows = await db.integrationConfig.findMany();
  const result: Record<string, { value: string; isSecret: boolean }> = {};
  rows.forEach((row) => {
    result[row.key] = {
      // C13: safeDecrypt — show empty string in admin UI on decrypt failure
      value: row.isSecret ? safeDecrypt(row.key, row.value) : row.value,
      isSecret: row.isSecret,
    };
  });
  return result;
}

/**
 * Check if ERPNext is configured (has URL + API key + API secret).
 */
export function isConfigured(): boolean {
  const c = getErpConfig();
  return Boolean(c.url && c.apiKey && c.apiSecret);
}

// ============================================================
// Midtrans config — read from DB on demand (no in-memory cache,
// payment config changes are infrequent + we want fresh values).
// ============================================================

export interface MidtransConfig {
  environment: "sandbox" | "production";
  serverKey: string;
  clientKey: string;
  enabled: boolean;
}

export async function getMidtransConfig(): Promise<MidtransConfig> {
  const rows = await db.integrationConfig.findMany({
    where: { key: { startsWith: "midtrans_" } },
  });
  const map: Record<string, string> = {};
  rows.forEach((r) => {
    map[r.key] = r.isSecret ? safeDecrypt(r.key, r.value) : r.value;
  });
  const environment = (map[MIDTRANS_KEYS.ENVIRONMENT] === "production" ? "production" : "sandbox") as
    | "sandbox"
    | "production";
  return {
    environment,
    serverKey: map[MIDTRANS_KEYS.SERVER_KEY] || "",
    clientKey: map[MIDTRANS_KEYS.CLIENT_KEY] || "",
    enabled: map[MIDTRANS_KEYS.ENABLED] === "true",
  };
}

/** Snap base URL based on environment. */
export function midtransSnapBaseUrl(env: "sandbox" | "production"): string {
  return env === "production"
    ? "https://app.midtrans.com/snap/v1/transactions"
    : "https://app.sandbox.midtrans.com/snap/v1/transactions";
}

/** Is Midtrans enabled AND configured (has serverKey)? */
export async function isMidtransEnabled(): Promise<boolean> {
  const c = await getMidtransConfig();
  return c.enabled && Boolean(c.serverKey);
}

// ============================================================
// WhatsApp gateway config
// ============================================================

export interface WaConfig {
  provider: "fonnte" | "wablas" | "mock";
  apiKey: string;
  sender: string;
  enabled: boolean;
  /// Admin phone for order/payment notifications (E.164, no "+").
  /// Empty = admin notifications disabled.
  adminPhone: string;
}

export async function getWaConfig(): Promise<WaConfig> {
  const rows = await db.integrationConfig.findMany({
    where: { key: { startsWith: "wa_" } },
  });
  const map: Record<string, string> = {};
  rows.forEach((r) => {
    map[r.key] = r.isSecret ? safeDecrypt(r.key, r.value) : r.value;
  });
  const providerRaw = map[WA_KEYS.PROVIDER] || "mock";
  const provider = (
    providerRaw === "fonnte" || providerRaw === "wablas" ? providerRaw : "mock"
  ) as "fonnte" | "wablas" | "mock";
  return {
    provider,
    apiKey: map[WA_KEYS.API_KEY] || "",
    sender: map[WA_KEYS.SENDER] || "",
    enabled: map[WA_KEYS.ENABLED] === "true",
    adminPhone: map[WA_KEYS.ADMIN_PHONE] || "",
  };
}

/** Is WA enabled AND configured (has apiKey + provider != mock)? */
export async function isWaEnabled(): Promise<boolean> {
  const c = await getWaConfig();
  return c.enabled && c.provider !== "mock" && Boolean(c.apiKey);
}

/**
 * Get admin phone for notifications. Returns empty string if not set
 * or WA disabled. Used by notifyAdminNewOrder + notifyPaymentNeedsVerification.
 */
export async function getAdminPhone(): Promise<string> {
  const c = await getWaConfig();
  if (!c.enabled) return "";
  return c.adminPhone;
}
