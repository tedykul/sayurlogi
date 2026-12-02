import { NextRequest, NextResponse } from "next/server";
import { createSalesOrder } from "@/lib/erpnext";
import { createOrder } from "@/lib/orders";
import { createPayment } from "@/lib/payments";
import { estimateDelivery } from "@/lib/delivery";
import { syncAllFromErpnext } from "@/lib/erpnext-sync";
import { validateCoupon, redeemCoupon } from "@/lib/coupons";
import { verifyCustomerAuth } from "@/lib/customer-auth";
import { notifyOrderCreated, notifyAdminNewOrder } from "@/lib/wa-notification";
import { sendOrderConfirmationEmail } from "@/lib/email-service";
import { saveAbandonedCart, markCartConverted } from "@/lib/abandoned-cart";
import { db } from "@/lib/db";
import { calculateShipping } from "@/lib/delivery-zones";
import { bookSlot, isSchedulingEnabled } from "@/lib/delivery-slots";
import { maskEmail, maskPhone, phoneVariants } from "@/lib/pii-mask";
import type { CheckoutPayload } from "@/types/grocery";

export const dynamic = "force-dynamic";

// ============================================================
// POST /api/checkout
// ============================================================
// Creates Sales Order in ERPNext (or mock) + Order record in
// Prisma for tracking. Optional couponCode is validated server-
// side; on success the discount is applied and the coupon is
// redeemed (usage incremented) AFTER the order is created.
// Returns trackingId for customer.
// ============================================================

export async function POST(req: NextRequest) {
  try {
    const payload: CheckoutPayload = await req.json().catch(() => ({}));

    // Phase 2: input validation with length caps (prevent oversized payload DoS)
    const MAX_NAME = 200;
    const MAX_PHONE = 20;
    const MAX_ADDRESS = 500;
    const MAX_CITY = 100;
    const MAX_EMAIL = 200;
    const MAX_NOTES = 1000;

    if (!payload.customer?.name || !payload.customer?.phone || !payload.customer?.address) {
      return NextResponse.json(
        { success: false, message: "Nama, telepon, dan alamat wajib diisi." },
        { status: 400 }
      );
    }
    // Length caps — reject oversized input
    if (payload.customer.name.length > MAX_NAME ||
        payload.customer.phone.length > MAX_PHONE ||
        payload.customer.address.length > MAX_ADDRESS ||
        (payload.customer.city && payload.customer.city.length > MAX_CITY) ||
        (payload.customer.email && payload.customer.email.length > MAX_EMAIL) ||
        (payload.customer.notes && payload.customer.notes.length > MAX_NOTES)) {
      return NextResponse.json(
        { success: false, message: "Input melebihi batas panjang yang diizinkan." },
        { status: 400 }
      );
    }
    if (!payload.items?.length) {
      return NextResponse.json(
        { success: false, message: "Keranjang belanja kosong." },
        { status: 400 }
      );
    }
    // C14: Validate quantity is a positive integer.
    for (const i of payload.items) {
      if (!Number.isInteger(i.quantity) || i.quantity <= 0 || i.quantity > 9999) {
        return NextResponse.json(
          { success: false, message: "Kuantitas item tidak valid." },
          { status: 400 }
        );
      }
    }

    // ============================================================
    // Soft dedup check (Solusi C) — detect guest checkout using
    // email/phone that matches an existing Customer account.
    // ============================================================
    // Behavior:
    //   - If customer is logged in → skip (use logged-in Customer).
    //   - If guest + payload.allowGuestOverride === true → skip
    //     (user already acknowledged the warning on frontend).
    //   - Otherwise: lookup Customer by email OR phone variants.
    //     If match found → return 409 with code "EXISTING_CUSTOMER"
    //     + masked identifiers. Frontend prompts login vs guest.
    //
    // Backward compat:
    //   - Old clients don't send `allowGuestOverride` → defaults to
    //     false → dedup runs. Old client just shows `message` field
    //     (still functional, just less UX polish).
    //   - Old clients that re-submit on error will work if frontend
    //     catches the message and lets user retry. New clients
    //     catch `code === "EXISTING_CUSTOMER"` → show dialog →
    //     re-submit with allowGuestOverride=true.
    // ============================================================
    const customerAuth = await verifyCustomerAuth();
    const allowOverride = payload.allowGuestOverride === true;

    if (!customerAuth && !allowOverride) {
      const email = payload.customer.email?.trim().toLowerCase() || "";
      const phone = payload.customer.phone.trim();
      const phoneOpts = phoneVariants(phone);

      // Build OR clause: match by email (if provided) OR any phone variant
      const orClauses: Array<{ email: string } | { phone: { in: string[] } }> = [];
      if (email) orClauses.push({ email });
      if (phoneOpts.length > 0) orClauses.push({ phone: { in: phoneOpts } });

      if (orClauses.length > 0) {
        const existing = await db.customer.findFirst({
          where: { OR: orClauses },
          select: { email: true, phone: true, active: true },
        });

        if (existing) {
          // Match found — block guest checkout, ask user to choose.
          // Return masked identifiers so user can recognize their
          // own account without leaking full PII.
          const matchedByEmail = email && existing.email === email;
          return NextResponse.json(
            {
              success: false,
              code: "EXISTING_CUSTOMER",
              message:
                "Email atau nomor telepon Anda sudah terdaftar. " +
                "Login untuk melihat riwayat pesanan & checkout lebih cepat, " +
                "atau lanjut sebagai guest.",
              existingEmail: maskEmail(existing.email),
              existingPhone: maskPhone(existing.phone),
              matchedByEmail,
            },
            { status: 409 }
          );
        }
      }
    }

    // 0. Validate cart items against DB — remove stale/unpublished
    //    products (e.g. items deleted from ERPNext but still in cart).
    //    This prevents "Item not found" errors from ERPNext during
    //    Sales Order creation. Recalculate subtotal from valid items only.
    //    Also save cart snapshot for abandoned cart recovery tracking.
    saveAbandonedCart({
      customerName: payload.customer.name,
      customerPhone: payload.customer.phone,
      customerEmail: payload.customer.email,
      items: payload.items.map((i) => ({
        productId: i.product.id,
        name: i.product.name,
        price: i.product.price,
        quantity: i.quantity,
      })),
      total: payload.total,
    }).catch(() => {}); // non-blocking, best-effort

    const cartItemCodes = payload.items.map((i) => i.product.itemCode).filter(Boolean);
    const validProducts = cartItemCodes.length > 0
      ? await db.product.findMany({
          // Filter published + NOT deletedFromErp — block checkout of
          // items that were removed from ERPNext (deletedFromErp=true).
          where: { itemCode: { in: cartItemCodes }, published: true, deletedFromErp: false },
          select: { itemCode: true, price: true, name: true, id: true, stock: true },
        })
      : [];
    const validProductMap = new Map(validProducts.map((p) => [p.itemCode, p]));

    // Phase: Product Variants — validate variant exists + override price/stock
    const cartVariantSkus = payload.items
      .map((i) => i.variant?.sku)
      .filter(Boolean) as string[];
    const validVariants = cartVariantSkus.length > 0
      ? await db.productVariant.findMany({
          where: { sku: { in: cartVariantSkus } },
          select: { sku: true, price: true, stock: true, name: true, productId: true },
        })
      : [];
    const validVariantMap = new Map(validVariants.map((v) => [v.sku, v]));

    // Filter payload.items: keep only those that exist + are published in DB
    const originalItemCount = payload.items.length;
    payload.items = payload.items.filter((i) => {
      const dbProduct = validProductMap.get(i.product.itemCode);
      if (!dbProduct) return false;
      i.product.price = dbProduct.price;
      if (i.variant?.sku) {
        const dbVariant = validVariantMap.get(i.variant.sku);
        if (!dbVariant) return false;
        i.variant.price = dbVariant.price;
        i.variant.stock = dbVariant.stock;
      }
      return true;
    });

    if (payload.items.length === 0) {
      return NextResponse.json(
        { success: false, message: "Produk di keranjang tidak tersedia lagi. Silakan refresh halaman dan pilih produk lain." },

        { status: 400 }
      );
    }
    if (payload.items.length > 200) { return NextResponse.json({ success: false, message: "Terlalu banyak item (maks 200)." }, { status: 400 }); }
    // H4: Stock check — prevent overselling
    for (const i of payload.items) {
      const dbProduct = validProductMap.get(i.product.itemCode);
      if (!dbProduct) continue;
      const availableStock = i.variant?.sku
        ? validVariantMap.get(i.variant.sku)?.stock ?? 0
        : dbProduct.stock ?? 0;
      if (i.quantity > availableStock) {
        return NextResponse.json(
          { success: false, message: `Stok tidak cukup untuk ${i.product.name}. Tersisa ${availableStock}.` },
          { status: 400 }
        );
      }
    }


    // Reject items with invalid price (0 or undefined)
    const invalidPriceItems = payload.items.filter((i) => !i.product.price || i.product.price <= 0);
    if (invalidPriceItems.length > 0) {
      return NextResponse.json(
        { success: false, message: "Ada produk dengan harga tidak valid (Rp 0). Hapus dari keranjang dan coba lagi." },
        { status: 400 }
      );
    }

    const removedCount = originalItemCount - payload.items.length;
    const removedWarning = removedCount > 0
      ? ` (${removedCount} produk tidak tersedia telah dihapus dari pesanan)`
      : "";

    // Phase 3: check service area restriction before checkout
    const setting = await db.siteSetting.findUnique({ where: { id: "singleton" } });
    if (setting?.serviceAreaRestricted && payload.customer.city) {
      const allowedCities = (setting.serviceAreaCities || "Makassar")
        .split(",")
        .map((c) => c.trim().toLowerCase())
        .filter(Boolean);
      const customerCity = payload.customer.city.trim().toLowerCase();
      if (allowedCities.length > 0 && !allowedCities.includes(customerCity)) {
        const cityList = (setting.serviceAreaCities || "Makassar")
          .split(",")
          .map((c) => c.trim())
          .join(", ");
        return NextResponse.json(
          {
            success: false,
            message: `Mohon maaf, saat ini kami baru melayani area: ${cityList}.`,
            code: "SERVICE_AREA_RESTRICTED",
            allowedCities: cityList,
          },
          { status: 400 }
        );
      }
    }

    // 1. Calculate subtotal + shipping
    const subtotal = payload.items.reduce(
      (sum, i) => sum + i.product.price * i.quantity,
      0
    );
    const FREE_SHIPPING_THRESHOLD = 50000;
    // Shipping calculation: use zone-based for "delivery", 0 for pickup/gojek
    const baseFreeShipping =
      subtotal >= FREE_SHIPPING_THRESHOLD || payload.deliveryMethod === "pickup";
    const baseShipping = baseFreeShipping ? 0 : 9000;

    // 2. Validate coupon (if provided). Re-run server-side even
    //    though the UI already validated — never trust the client.
    let discount = 0;
    let couponCode: string | null = null;
    let couponId: string | null = null;
    let freeShipping = baseFreeShipping;

    if (payload.couponCode) {
      const result = await validateCoupon(payload.couponCode, {
        subtotal,
        email: payload.customer.email || null,
        phone: payload.customer.phone || null,
        items: payload.items.map((i) => ({
          itemCode: i.product.itemCode,
          category: i.product.category,
        })),
      });
      if (!result.valid) {
        return NextResponse.json(
          { success: false, message: `Kupon tidak valid: ${result.message}` },
          { status: 400 }
        );
      }
      discount = result.discountAmount;
      freeShipping = baseFreeShipping || result.freeShipping;
      couponCode = result.coupon?.code ?? payload.couponCode.toUpperCase();
      couponId = result.coupon?.id ?? null;
    }

    // Calculate shipping: zone-based for delivery, 0 for pickup/gojek
    const shipping = await calculateShipping({
      method: payload.deliveryMethod,
      zoneId: payload.deliveryZoneId,
      subtotal,
      defaultFee: baseShipping,
    });
    // Apply coupon free shipping if applicable
    const finalShipping = freeShipping ? 0 : shipping;
    const total = Math.max(0, subtotal - discount + finalShipping);

    // 3. Create Sales Order in ERPNext (or mock). Pass discount
    //    so ERPNext SO carries the reduced grand total.
    //    Phase 2 fix: pass erpCustomerId if customer already linked,
    //    so ensureCustomer can skip lookup (prevent duplicate).
    const erpResult = await createSalesOrder({
      customerName: payload.customer.name,
      email: payload.customer.email,
      phone: payload.customer.phone,
      address: payload.customer.address,
      city: payload.customer.city,
      notes: payload.customer.notes,
      // Phase 2: pass existing ERPNext customer ID if linked
      erpCustomerId: payload.customer.erpCustomerId || undefined,
      items: payload.items.map((i) => ({
        // Phase: Product Variants — send variant SKU to ERPNext if set
        itemCode: i.variant?.sku || i.product.itemCode,
        qty: i.quantity,
        rate: i.variant?.price ?? i.product.price,
      })),
      deliveryMethod: payload.deliveryMethod,
      paymentMethod: payload.paymentMethod,
      discount,
    });

    if (!erpResult.success) {
      return NextResponse.json(erpResult, { status: 500 });
    }

    // 4. Estimate delivery time (default fallback)
    const estimate = estimateDelivery(payload.deliveryMethod);

    // 5. Customer account resolved earlier (Phase 2 dedup check).
    //    customerAuth is non-null when logged in, null for guest.
    //    Guest checkout still works (customerId stays null on Order).

    // 5b. Book delivery slot (if scheduling enabled + slot provided).
    //     Pickup orders don't need a slot. Falls back to default
    //     estimate if scheduling disabled or no slot selected.
    let deliverySlotId: string | null = null;
    let deliverySlotLabel: string | null = null;
    let estimatedDelivery = estimate.earliestDate.toISOString();

    if (payload.deliveryMethod === "delivery" && payload.deliverySlotId) {
      const schedulingEnabled = await isSchedulingEnabled();
      if (schedulingEnabled) {
        try {
          const slot = await bookSlot(payload.deliverySlotId);
          deliverySlotId = slot.id;
          deliverySlotLabel = slot.displayLabel;
          // Override estimatedDelivery with slot's end hour on slot's date
          const slotDate = new Date(slot.date + "T00:00:00");
          slotDate.setHours(slot.endHour, 0, 0, 0);
          estimatedDelivery = slotDate.toISOString();
        } catch (err: any) {
          return NextResponse.json(
            { success: false, message: `Slot tidak valid: ${err.message}` },
            { status: 400 }
          );
        }
      }
    }

    // 6. Create Order record in Prisma for tracking
    //    For Gojek orders, prefix customerNotes with [GOJEK] so admin
    //    can identify instant-delivery orders at a glance. (Previously
    //    customerNotes was set twice in this object — the second
    //    assignment silently overwrote the first, which worked but
    //    was confusing and triggered no-dupe-keys lint in strict mode.)
    const gojekPrefix =
      payload.deliveryMethod === "gojek" && payload.customer.notes
        ? `[GOJEK] ${payload.customer.notes}`
        : payload.customer.notes;

    const order = await createOrder({
      customerName: payload.customer.name,
      customerEmail: payload.customer.email,
      customerPhone: payload.customer.phone,
      customerAddress: payload.customer.address,
      customerCity: payload.customer.city,
      customerNotes: gojekPrefix,
      items: payload.items,
      subtotal,
      shipping: finalShipping,
      discount,
      couponCode,
      total,
      deliveryMethod: payload.deliveryMethod,
      paymentMethod: payload.paymentMethod,
      erpSalesOrderName: erpResult.salesOrderName,
      estimatedDelivery,
      customerId: customerAuth?.customerId,
      deliverySlotId,
      deliverySlotLabel,
    });

    // Mark abandoned cart as converted (order completed successfully)
    markCartConverted(payload.customer.phone).catch(() => {});

    // 7. Redeem coupon (best-effort, after order success).
    //    Increments usedCount + inserts CouponUsage for anti-abuse.
    if (couponId && couponCode) {
      redeemCoupon({
        couponId,
        code: couponCode,
        orderId: order.id,
        email: payload.customer.email || null,
        phone: payload.customer.phone || null,
        discount,
      }).catch((err) => {
        console.warn("[checkout] redeemCoupon failed (non-blocking):", err.message);
      });
    }

    // 7. Create payment record (mock gateway)
    const payment = await createPayment(
      order.id,
      order.trackingId,
      payload.paymentMethod,
      total
    );

    // 8. WhatsApp notification (best-effort, non-blocking). Sends
    //    order-created message to customer if WA enabled.
    notifyOrderCreated(order.id).catch((err) => {
      console.warn("[checkout] WA notifyOrderCreated failed (non-blocking):", err.message);
    });

    // 8b. WhatsApp notification to admin (best-effort, non-blocking).
    //     Fires only if admin phone configured (IntegrationConfig.wa_admin_phone).
    notifyAdminNewOrder(order.id).catch((err) => {
      console.warn("[checkout] WA notifyAdminNewOrder failed (non-blocking):", err.message);
    });

    // 8c. Email confirmation + invoice PDF (best-effort, non-blocking).
    //     Only sends if email is configured + customer provided email.
    if (payload.customer.email) {
      sendOrderConfirmationEmail({
        to: payload.customer.email,
        order: {
          trackingId: order.trackingId,
          customerName: payload.customer.name,
          customerEmail: payload.customer.email,
          customerPhone: payload.customer.phone,
          customerAddress: payload.customer.address,
          customerCity: payload.customer.city,
          items: order.items,
          subtotal: order.subtotal,
          shipping: order.shipping,
          discount: order.discount,
          total: order.total,
          couponCode: order.couponCode,
          createdAt: order.createdAt,
        },
      }).catch((err) => {
        console.warn("[checkout] Email confirmation failed (non-blocking):", err.message);
      });
    }

    // 9. Sync product stock from ERPNext (non-blocking, background)
    if (!erpResult.mock) {
      syncAllFromErpnext()
        .then((result) => {
          console.log(`[checkout] Post-checkout sync: ${result.synced} products updated`);
        })
        .catch((err) => {
          console.warn("[checkout] Post-checkout sync failed (non-blocking):", err.message);
        });
    }

    return NextResponse.json({
      success: true,
      message: erpResult.message + removedWarning,
      salesOrderName: erpResult.salesOrderName,
      trackingId: order.trackingId,
      orderId: order.id,
      paymentId: payment.success ? payment.paymentId : undefined,
      payment: payment.success ? {
        method: payment.method,
        status: payment.status,
        amount: payment.amount,
        vaNumber: payment.vaNumber,
        vaBank: payment.vaBank,
        paymentUrl: payment.paymentUrl,
        ewalletProvider: payment.ewalletProvider,
        message: payment.message,
      } : undefined,
      mock: erpResult.mock,
      pricing: {
        subtotal,
        discount,
        shipping,
        total,
        couponCode,
      },
      estimatedDelivery: {
        dateLabel: estimate.dateLabel,
        timeWindow: estimate.timeWindow,
        sameDay: estimate.sameDay,
      },
    });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, message: "Terjadi kesalahan. Coba lagi." },
      { status: 500 }
    );
  }
}
