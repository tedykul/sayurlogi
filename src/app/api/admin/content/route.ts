import { NextRequest, NextResponse } from "next/server";
import { requirePermission, isAuthResult } from "@/lib/permissions";
import { db } from "@/lib/db";
import { verifyAuth } from "@/lib/admin-auth";
import { logAdminAction } from "@/lib/audit";

export const dynamic = "force-dynamic";

// GET /api/admin/content — read singleton site content (no auth needed
// for read since content is public anyway; but kept under /admin for
// consistency with admin UI which always sends auth header).
//
// Cache-Control: no-store — prevents browser/CDN/SW from caching
// the response. This is critical because admin edits must appear
// immediately on the storefront (the Header component fetches this
// endpoint client-side to bypass any SSR cache).
export async function GET() {
  try {
    const row = await db.siteSetting.findUnique({ where: { id: "singleton" } });
    return NextResponse.json(
      { success: true, content: row },
      {
        headers: {
          "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
          "Pragma": "no-cache",
          "Expires": "0",
        },
      }
    );
  } catch (err: any) {
    console.error("[api/admin/content] GET error:", err);
    return NextResponse.json(
      { success: false, message: "Server error." },
      { status: 500 }
    );
  }
}

// POST /api/admin/content — update singleton site content.
// Body: partial SiteSetting fields (only provided fields are updated).
// Requires auth.
export async function POST(req: NextRequest) {
  const auth = await requirePermission("content:write");
  if (!isAuthResult(auth)) return auth;
  try {
    const body = await req.json().catch(() => ({}));
    // Whitelist allowed fields — ignore unknown keys for safety.
    const allowedFields = [
      "heroBadge", "heroTitleA", "heroTitleHighlight", "heroTitleB",
      "heroSubtitle", "heroCtaPrimary", "heroCtaSecondary",
      "heroRating", "heroCustomerCount", "heroDeliveryTime", "heroFreeShipMinOrder",
      "promoId", "promoTitle", "promoDescription",
      "contactPhone", "contactEmail", "contactAddress", "contactHours",
      "aboutBadge", "aboutTitleA", "aboutTitleHighlight", "aboutTitleB",
      "aboutSubtitle", "aboutStoryH3", "aboutStoryP1", "aboutStoryP2",
      "aboutStat1Value", "aboutStat1Label", "aboutStat2Value", "aboutStat2Label",
      "aboutStat3Value", "aboutStat3Label", "aboutStat4Value", "aboutStat4Label",
      "aboutValue1Title", "aboutValue1Desc",
      "aboutValue2Title", "aboutValue2Desc",
      "aboutValue3Title", "aboutValue3Desc",
      "aboutValue4Title", "aboutValue4Desc",
      "footerBrandText", "footerTagline",
      // Branding (Sprint 11)
      "brandName", "metaDescription",
      "socialInstagram", "socialFacebook", "socialTwitter", "socialTiktok", "socialWhatsapp",
      // Sprints 12-24 — favicon, shipping, reward, about image,
      // testimonial, top bar, footer copyright.
      "faviconUrl",
      "aboutImage",
      "testimonialBadge",
      "testimonialTitleA", "testimonialTitleHighlight", "testimonialTitleB",
      "testimonialSubtitle",
      "testimonialStat1Value", "testimonialStat1Label", "testimonialStat1Subtext",
      "testimonialStat2Value", "testimonialStat2Label", "testimonialStat2Subtext",
      "testimonialStat3Value", "testimonialStat3Label", "testimonialStat3Subtext",
      "testimonialStat4Value", "testimonialStat4Label", "testimonialStat4Subtext",
      "topBarShipping", "topBarBadge", "topBarLocation",
      "footerCopyrightText",
      // Welcome Banner
      "welcomeBannerImage",
      "welcomeBannerTitle",
      "welcomeBannerDescription",
      "welcomeBannerCtaText",
      "welcomeBannerCtaLink",
      "welcomeBannerVersion",
      // Google OAuth
      "googleAuthClientId",
      // Service area restriction
      "serviceAreaCities",
    ];
    // Integer fields — parsed as Number, persisted as Int? on SiteSetting.
    const intFields = [
      "freeShippingThreshold",
      "shippingFee",
      "rewardOrderCount",
      "rewardDiscountPercent",
    ];
    // Boolean fields — parsed as boolean, persisted as Boolean on SiteSetting.
    const boolFields = [
      "welcomeBannerEnabled",
      "googleAuthEnabled",
      "serviceAreaRestricted",
      "heroFreeShipEnabled",
    ];

    const data: Record<string, string | number | boolean | null> = {};

    // C10: URL fields must use http: or https: protocol — prevents
    // `javascript:` URI XSS (e.g. welcomeBannerCtaLink =
    // "javascript:fetch('/api/checkout')") which would execute JS
    // in customer browsers when they click the welcome banner CTA.
    // Also covers data: URIs which can embed payloads.
    const urlFields = [
      "welcomeBannerCtaLink", "welcomeBannerImage", "aboutImage", "faviconUrl",
      "socialInstagram", "socialFacebook", "socialTwitter", "socialTiktok", "socialWhatsapp",
    ];

    for (const key of allowedFields) {
      if (key in body) {
        const val = body[key];

        // C10: URL fields — validate protocol is http: or https:
        if (urlFields.includes(key)) {
          if (val === null || val === "") {
            data[key] = null;
          } else {
            try {
              const parsed = new URL(String(val));
              if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
                return NextResponse.json(
                  { success: false, message: `URL untuk ${key} harus menggunakan http: atau https:` },
                  { status: 422 }
                );
              }
              data[key] = String(val);
            } catch {
              return NextResponse.json(
                { success: false, message: `URL tidak valid untuk ${key}` },
                { status: 422 }
              );
            }
          }
          continue; // Skip the generic string handling below
        }

        // Allow null (reset to default) or string
        data[key] = val === null || val === "" ? null : String(val);
      }
    }
    for (const key of intFields) {
      if (key in body) {
        const val = body[key];
        if (val === null || val === "" || val === undefined) {
          data[key] = null;
        } else {
          const n = Number(val);
          data[key] = Number.isFinite(n) ? Math.trunc(n) : null;
        }
      }
    }
    for (const key of boolFields) {
      if (key in body) {
        const val = body[key];
        data[key] = val === true || val === "true" || val === 1 || val === "1";
      }
    }

    if (Object.keys(data).length === 0) {
      return NextResponse.json(
        { success: false, message: "Tidak ada field untuk diupdate." },
        { status: 400 }
      );
    }

    // Upsert: create singleton if not exists
    const updated = await db.siteSetting.upsert({
      where: { id: "singleton" },
      update: data,
      create: { id: "singleton", ...data },
    });

    // Audit log: record which fields were updated
    await logAdminAction({
      action: "update",
      target: `content:${Object.keys(data).join(",")}`,
      success: true,
      userId: auth.userId || undefined,
      userEmail: auth.email,
    });

    return NextResponse.json({
      success: true,
      message: "Konten berhasil disimpan.",
      content: updated,
    });
  } catch (err: any) {
    console.error("[api/admin/content] POST error:", err);
    return NextResponse.json(
      { success: false, message: "Server error." },
      { status: 500 }
    );
  }
}
