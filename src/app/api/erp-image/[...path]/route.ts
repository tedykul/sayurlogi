import { NextRequest, NextResponse } from "next/server";
import { verifyAuth } from "@/lib/admin-auth";
import { getErpConfig } from "@/lib/integration-config";
import { validateNotInternalUrl } from "@/lib/erpnext";

// ============================================================
// ERPNext Image Proxy
// ============================================================
// Proxies images stored in ERPNext's /files/ or /private/files/
// folder so they can be served on the SayurLogi storefront
// (same-origin, no CORS).
//
// Reads ERPNext config (URL + API key + secret) from DB
// (IntegrationConfig table) — same source as the admin panel
// settings.
//
// Browser caches the response for 30 days (immutable).
//
// Performance: negative results (403/404/500 from ERPNext) are
// cached in-memory for 5 minutes to prevent CPU spikes when
// customer pages have broken image URLs. Without this cache,
// each page load re-fetches the failing URL → ERPNext returns
// 403 fast but the request overhead + logging fills CPU.
// ============================================================

export const dynamic = "force-dynamic";
export const revalidate = 0;

// ============================================================
// Negative cache — remember URLs that returned 4xx/5xx so we
// don't re-fetch them every request (for 5 minutes).
// ============================================================
// Key: erpUrl
// Value: { status: number, timestamp: number }
//
// On cache hit (within 5 min): return cached status immediately
// without hitting ERPNext. Saves CPU + ERPNext load.
//
// On miss: fetch from ERPNext, cache result if 4xx/5xx.
// ============================================================

interface CachedError {
  status: number;
  timestamp: number;
}

const NEGATIVE_CACHE = new Map<string, CachedError>();
const NEGATIVE_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

// Track which URLs we've already logged about (avoid log spam)
// Reset every hour to allow re-logging (in case issue is fixed)
const LOGGED_URLS = new Set<string>();
let lastLogReset = Date.now();
const LOG_RESET_INTERVAL = 60 * 60 * 1000; // 1 hour

function shouldLog(url: string): boolean {
  const now = Date.now();
  // Reset log tracker every hour
  if (now - lastLogReset > LOG_RESET_INTERVAL) {
    LOGGED_URLS.clear();
    lastLogReset = now;
  }
  if (LOGGED_URLS.has(url)) return false;
  LOGGED_URLS.add(url);
  return true;
}

// 1x1 transparent PNG (placeholder for broken images)
// Browser displays this instead of broken image icon — cleaner UX
const PLACEHOLDER_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64"
);

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ path: string[] }> }
) {
  const { path: segments } = await params;
  if (!segments || segments.length === 0) {
    return new NextResponse("Not found", { status: 404 });
  }

  const imagePath = segments.join("/");

  // ============================================================
  // C7: Path segment validation — block path traversal + dangerous chars.
  // ============================================================
  // Path segments come from the URL path and are decoded by Next.js
  // before reaching this handler. Without validation, an attacker
  // could supply `..` segments to escape /files/ and read arbitrary
  // paths on the ERPNext server, or supply control characters /
  // shell metacharacters to confuse downstream systems.
  //
  // Allowed: letters, digits, dots, dashes, slashes, underscores,
  // spaces, parentheses — covers typical ERPNext filenames
  // ("Apple Fuji.jpg", "Bayam (1).png") while blocking path
  // traversal (`..`) and high-risk characters.
  // ============================================================
  const SAFE_SEGMENT_RE = /^[A-Za-z0-9._\-/() ]+$/;
  for (const seg of segments) {
    if (seg.includes("..")) {
      return new NextResponse("Not found", { status: 404 });
    }
    if (!SAFE_SEGMENT_RE.test(seg)) {
      return new NextResponse("Not found", { status: 404 });
    }
  }
  // Also reject path-level `..` after joining
  if (imagePath.includes("..")) {
    return new NextResponse("Not found", { status: 404 });
  }

  // Read ERPNext config from DB (admin panel config), not env
  const config = await getErpConfig();
  if (!config.url) {
    return new NextResponse(PLACEHOLDER_PNG, {
      status: 200, // return 200 with placeholder so browser doesn't retry
      headers: {
        "Content-Type": "image/png",
        "Cache-Control": "public, max-age=300", // 5 min
        "X-Content-Type-Options": "nosniff",
        "X-ERP-Image-Status": "not-configured",
      },
    });
  }

  const erpBaseUrl = config.url.replace(/\/$/, "");

  // ============================================================
  // Determine the correct ERPNext URL based on path.
  // ============================================================
  // Each segment is encodeURIComponent'd then joined with "/".
  // ERPNext filenames frequently contain spaces, parentheses, and
  // unicode (e.g. "Apple Fuji.jpg", "Bayam (1).png") — without
  // encoding, fetch() builds a malformed URL and ERPNext returns
  // 404 / 400. encodeURIComponent on each segment (not the whole
  // path) preserves the "/" separators.
  const encodeSeg = (s: string) => encodeURIComponent(s);

  let erpUrl: string;

  // Reconstruct the path as ERPNext expects it
  if (segments[0] === "private" && segments[1] === "files") {
      // H5: Private files require admin auth
      const auth = await verifyAuth();
      if (!auth) {
        return new NextResponse(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64"), {
          status: 401,
          headers: { "Content-Type": "image/png", "X-ERP-Image-Status": "auth-required" }
        });
      }

    // Private file: /private/files/xxx.jpg
    erpUrl = `${erpBaseUrl}/private/files/${segments.slice(2).map(encodeSeg).join("/")}`;
  } else if (segments[0] === "files") {
    // Public file: /files/xxx.jpg
    erpUrl = `${erpBaseUrl}/files/${segments.slice(1).map(encodeSeg).join("/")}`;
  } else {
    // Fallback: treat as public file directly
    erpUrl = `${erpBaseUrl}/files/${segments.map(encodeSeg).join("/")}`;
  }

  // ============================================================
  // Check negative cache first — if this URL recently failed,
  // return placeholder immediately without hitting ERPNext.
  // ============================================================
  const cached = NEGATIVE_CACHE.get(erpUrl);
  if (cached) {
    const age = Date.now() - cached.timestamp;
    if (age < NEGATIVE_CACHE_TTL_MS) {
      // Still fresh — return placeholder (200 OK, browser caches)
      return new NextResponse(PLACEHOLDER_PNG, {
        status: 200,
        headers: {
          "Content-Type": "image/png",
          "Cache-Control": "public, max-age=300", // 5 min browser cache
          "X-Content-Type-Options": "nosniff",
          "X-ERP-Image-Status": `cached-${cached.status}`,
        },
      });
    } else {
      // Stale — remove from cache so next request re-fetches
      NEGATIVE_CACHE.delete(erpUrl);
    }
  }

  // ============================================================
  // Fetch from ERPNext.
  // ============================================================
  try {
    // C7: SSRF protection — verify the admin-configured ERPNext
    // URL doesn't point at an internal service before fetching.
    // validateNotInternalUrl throws on internal IPs / localhost.
    try {
      validateNotInternalUrl(erpUrl);
    } catch (ssrfErr: any) {
      console.error("[erp-image] SSRF blocked:", ssrfErr.message, "URL:", erpUrl);
      return new NextResponse(PLACEHOLDER_PNG, {
        status: 200,
        headers: {
          "Content-Type": "image/png",
          "Cache-Control": "public, max-age=300",
          "X-Content-Type-Options": "nosniff",
          "X-ERP-Image-Status": "ssrf-blocked",
        },
      });
    }

    const res = await fetch(erpUrl, {
      headers: {
        Authorization: `token ${config.apiKey}:${config.apiSecret}`,
        Accept: "image/*",
      },
      signal: AbortSignal.timeout(10000),
    });

    if (!res.ok) {
      // Cache negative result (4xx/5xx) to prevent re-fetching
      NEGATIVE_CACHE.set(erpUrl, { status: res.status, timestamp: Date.now() });

      // Capture ERPNext's error body (first 500 chars) so admin can
      // see the ACTUAL reason (permission denied / not found / etc).
      // Frappe's 403 typically returns HTML with a human message or
      // plain text "Forbidden"; capturing it turns a vague "403"
      // into an actionable diagnosis.
      let errorBody = "";
      try {
        errorBody = (await res.text()).slice(0, 500);
      } catch {
        // body already consumed or not readable
      }

      // Log only once per URL per hour (avoid disk spam)
      if (shouldLog(erpUrl)) {
        console.error(
          `[erp-image] fetch failed: ${res.status} for ${erpUrl}` +
            (res.status === 403
              ? " (Frappe permission check failed — API key user lacks 'File: read' role permission. Fix: ERPNext → User List → API key user → add 'File Manager' role OR add File:read to user's role via Role Permissions Manager)"
              : res.status === 404
                ? " (file tidak ada di ERPNext — kemungkinan sudah dihapus)"
                : "") +
            (errorBody ? ` | body: ${errorBody.replace(/\s+/g, " ").slice(0, 200)}` : "")
        );
      }

      // Return placeholder image (200 OK) so browser doesn't retry
      // aggressively. Browser caches for 5 min via Cache-Control.
      // X-ERP-Image-Error-Body lets admin inspect the actual Frappe
      // error via devtools Network tab (without re-running the
      // request from the diagnostic endpoint).
      return new NextResponse(PLACEHOLDER_PNG, {
        status: 200,
        headers: {
          "Content-Type": "image/png",
          "Cache-Control": "public, max-age=300", // 5 min
          "X-Content-Type-Options": "nosniff",
          "X-ERP-Image-Status": `error-${res.status}`,
          // Sanitize body for header (strip newlines, limit length).
          // HTTP headers can't contain \r\n — collapse whitespace.
          ...(errorBody
            ? { "X-ERP-Image-Error-Body": errorBody.replace(/[\r\n]+/g, " ").slice(0, 300) }
            : {}),
        },
      });
    }

    const contentType = res.headers.get("content-type") || "image/png";
    const buffer = await res.arrayBuffer();

    return new NextResponse(buffer, {
      headers: {
        "Content-Type": contentType,
        "Cache-Control": "public, max-age=2592000, immutable", // 30 days
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (err: any) {
    // Network error / timeout — cache negative result
    NEGATIVE_CACHE.set(erpUrl, { status: 0, timestamp: Date.now() });

    if (shouldLog(erpUrl)) {
      console.error("[erp-image] error:", err.message, "URL:", erpUrl);
    }

    return new NextResponse(PLACEHOLDER_PNG, {
      status: 200,
      headers: {
        "Content-Type": "image/png",
        "Cache-Control": "public, max-age=300", // 5 min
        "X-Content-Type-Options": "nosniff",
        "X-ERP-Image-Status": "fetch-error",
      },
    });
  }
}
