import { randomBytes, createHash } from "node:crypto";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { db } from "@/lib/db";

// ============================================================
// Session — opaque-token server sessions for admin auth.
// ============================================================
// Replaces the legacy "Bearer password" scheme. The login route
// mints a random 32-byte hex token, stores a Session row, and
// sets it as an httpOnly cookie (admin_session). verifyAuth()
// reads the cookie → looks up the Session → returns the linked
// User's real id/email/role.
//
// Cookie: httpOnly + sameSite=lax + path=/ + 7-day maxAge.
// Never expires the cookie later than the Session row's
// expiresAt — the row is the source of truth.
// ============================================================

export const SESSION_COOKIE = "admin_session";
export const CUSTOMER_SESSION_COOKIE = "customer_session";
// Default session TTL: 7 days. Used when caller doesn't specify
// a custom expiry (e.g., admin sessions always use this default).
export const SESSION_TTL_DAYS = 7;
// "Remember me" session TTL: 30 days. Used when customer checks the
// "Remember me" checkbox on login — extends session to 30 days so
// they don't need to re-login on their personal device.
export const SESSION_REMEMBER_ME_DAYS = 30;
const TOKEN_BYTES = 32;

// ============================================================
// C3: Hash session tokens with SHA-256 before storing in DB.
// ============================================================
// SECURITY: The raw token is generated server-side (32 random bytes),
// returned to the caller (for the httpOnly cookie), and NEVER stored
// in the DB. Only a SHA-256 hash of the token is persisted in the
// Session.token column. This matches the resetTokenHash pattern used
// for password resets in customer-auth.ts.
//
// Why: If the DB is compromised (SQL injection, backup leak, read
// replica exposure, dev/staging snapshot), attackers could otherwise
// replay any non-expired raw token to hijack active sessions. With
// hashing, the DB leak reveals only irreversible hashes — the cookie
// (held only by the legitimate client + the in-memory login response)
// is required to use a session.
//
// Trade-off: existing sessions are invalidated on deploy (their stored
// values are raw tokens, not hashes, so lookups will miss). Users must
// re-login once. Acceptable for a security fix.
//
// The DB column is still called `token` for schema compatibility —
// only its semantic meaning changes from "raw token" to "token hash".
// ============================================================

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export interface SessionCreateResult {
  token: string;
  expiresAt: Date;
}

export interface SessionPayload {
  id: string;
  token: string;
  userId: string | null;
  customerId: string | null;
  email: string | null;
  role: string;
  method: string;
  expiresAt: Date;
}

// ============================================================
// Create — mint a new session token + row.
// ============================================================
// userId may be null for the legacy password-gate mode
// (anonymous admin). email + role are snapshotted for display
// and audit when userId is null. customerId is set for
// storefront customer sessions (method='customer').
// ============================================================

export async function createSession(opts: {
  userId?: string | null;
  customerId?: string | null;
  email?: string | null;
  role?: string;
  method?: "nextauth" | "password_gate" | "customer" | "google";
  /** Session TTL in days. Default: 7 days (SESSION_TTL_DAYS).
   *  Set to 30 for "Remember me" customer sessions. */
  ttlDays?: number;
}): Promise<SessionCreateResult> {
  const token = randomBytes(TOKEN_BYTES).toString("hex");
  const days = opts.ttlDays ?? SESSION_TTL_DAYS;
  const expiresAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000);

  // C3: store SHA-256 hash of the token in DB, not the raw token.
  // The raw token is returned to the caller below for the cookie.
  await db.session.create({
    data: {
      token: hashToken(token),
      userId: opts.userId ?? null,
      customerId: opts.customerId ?? null,
      email: opts.email ?? null,
      role: opts.role ?? "viewer",
      method: opts.method ?? "nextauth",
      expiresAt,
    },
  });

  return { token, expiresAt };
}

// ============================================================
// Read — find a non-expired session by its token.
// ============================================================
// Returns the Session row (without the user relation) or null.
// Expired rows are deleted lazily on read to keep the table
// tidy. Callers only need id/userId/email/role/method/expiresAt.
// ============================================================

export async function getSessionByToken(token: string): Promise<SessionPayload | null> {
  // C3: hash the input token before lookup, since the DB stores
  // only the SHA-256 hash (not the raw token).
  const row = await db.session.findUnique({
    where: { token: hashToken(token) },
    select: {
      id: true,
      token: true,
      userId: true,
      customerId: true,
      email: true,
      role: true,
      method: true,
      expiresAt: true,
    },
  });
  if (!row) return null;
  if (row.expiresAt.getTime() < Date.now()) {
    // Expired — clean up. Best-effort, ignore errors.
    await db.session.delete({ where: { id: row.id } }).catch(() => {});
    return null;
  }
  return row;
}

// ============================================================
// Destroy — delete a session row by token (logout).
// ============================================================

export async function destroySessionByToken(token: string): Promise<void> {
  // C3: hash the input token before lookup, since the DB stores
  // only the SHA-256 hash (not the raw token).
  await db.session.deleteMany({ where: { token: hashToken(token) } }).catch(() => {});
}

// ============================================================
// Cookie helpers — read the token from the incoming request
// cookies, and build Set-Cookie options for the response.
// ============================================================

export async function readSessionToken(): Promise<string | null> {
  const store = await cookies();
  return store.get(SESSION_COOKIE)?.value ?? null;
}

// ============================================================
// Customer cookie helpers — separate cookie name so a customer
// can be logged in as customer AND admin at the same time
// (useful for testing/operating both sides).
// ============================================================

export async function readCustomerSessionToken(): Promise<string | null> {
  const store = await cookies();
  return store.get(CUSTOMER_SESSION_COOKIE)?.value ?? null;
}

export function sessionCookieSet(token: string, expiresAt: Date) {
  return {
    name: SESSION_COOKIE,
    value: token,
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    path: "/",
    sameSite: "lax" as const,
    expires: expiresAt,
    maxAge: Math.max(0, Math.floor((expiresAt.getTime() - Date.now()) / 1000)),
  };
}

export function sessionCookieClear() {
  return {
    name: SESSION_COOKIE,
    value: "",
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    path: "/",
    sameSite: "lax" as const,
    maxAge: 0,
  };
}

// ============================================================
// Customer cookie builders (mirror admin helpers, different name)
// ============================================================

export function customerSessionCookieSet(token: string, expiresAt: Date) {
  return {
    name: CUSTOMER_SESSION_COOKIE,
    value: token,
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    path: "/",
    sameSite: "lax" as const,
    expires: expiresAt,
    maxAge: Math.max(0, Math.floor((expiresAt.getTime() - Date.now()) / 1000)),
  };
}

export function customerSessionCookieClear() {
  return {
    name: CUSTOMER_SESSION_COOKIE,
    value: "",
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    path: "/",
    sameSite: "lax" as const,
    maxAge: 0,
  };
}

// ============================================================
// Convenience — attach a Set-Cookie header to a NextResponse.
// ============================================================

export function setSessionCookieOnResponse(
  res: NextResponse,
  token: string,
  expiresAt: Date
): void {
  res.cookies.set(sessionCookieSet(token, expiresAt));
}

export function clearSessionCookieOnResponse(res: NextResponse): void {
  res.cookies.set(sessionCookieClear());
}

export function setCustomerSessionCookieOnResponse(
  res: NextResponse,
  token: string,
  expiresAt: Date
): void {
  res.cookies.set(customerSessionCookieSet(token, expiresAt));
}

export function clearCustomerSessionCookieOnResponse(res: NextResponse): void {
  res.cookies.set(customerSessionCookieClear());
}
