import { NextRequest, NextResponse } from "next/server";
import { verifyCustomerAuth } from "@/lib/customer-auth";
import { db } from "@/lib/db";

export const dynamic = "force-dynamic";

// GET /api/orders/history?email=xxx atau ?phone=xxx
// Public endpoint — customer can see their order history by email or phone.
// No auth required (email/phone is the "key" — same as tracking ID pattern).
export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const email = searchParams.get("email")?.trim().toLowerCase();
    const phone = searchParams.get("phone")?.trim();

    if (!email && !phone) {
      return NextResponse.json(
        { success: false, message: "Email atau telepon diperlukan." },
        { status: 400 }
      );
    }

    const where: { OR: Array<Record<string, unknown>> } = { OR: [] };
    // SECURITY: exact match (equals), NOT contains. Previously this
    // used `contains` (substring), which let anyone enumerate other
    // customers' orders by guessing fragments — e.g. querying
    // phone="8123" or email="gmail" returned every matching order
    // with customer name, items, and totals (PII leak). Exact match
    // requires knowing the full email/phone, same security level as
    // the tracking-ID pattern.
    if (email) where.OR.push({ customerEmail: email });
    if (phone) where.OR.push({ customerPhone: phone });

    const auth = await verifyCustomerAuth();
  if (auth) {
    const orders = await db.order.findMany({
      where: { customerId: auth.customerId },
      orderBy: { createdAt: "desc" },
      take: 50,
      select: { id: true, trackingId: true, orderNumber: true, status: true, itemsJson: true, total: true, deliveryMethod: true, paymentMethod: true, createdAt: true, customerName: true, estimatedDelivery: true }
    });
    const parsed = orders.map(o => ({ ...o, items: typeof o.itemsJson === "string" ? JSON.parse(o.itemsJson) : o.itemsJson }));
    return NextResponse.json({ success: true, orders: parsed });
  }
  const trackingId = searchParams.get("trackingId")?.trim();
  if ((!email && !phone) || !trackingId) {
    return NextResponse.json({ success: false, message: "Login diperlukan." }, { status: 401 });
  }
  const proofOrder = await db.order.findFirst({
    where: { trackingId, OR: [{ customerEmail: email }, { customerPhone: phone }] },
    select: { id: true }
  });
  if (!proofOrder) {
    return NextResponse.json({ success: false, message: "Tracking ID tidak valid." }, { status: 401 });
  }
  const orders = await db.order.findMany({
      where,
      orderBy: { createdAt: "desc" },
      take: 50,
      select: {
        id: true,
        trackingId: true,
        customerName: true,
        status: true,
        total: true,
        itemsJson: true,
        deliveryMethod: true,
        paymentMethod: true,
        createdAt: true,
        estimatedDelivery: true,
      },
    });

    if (orders.length === 0) {
      return NextResponse.json({
        success: true,
        orders: [],
        message: "Belum ada pesanan ditemukan dengan data tersebut.",
      });
    }

    // Parse itemsJson for each order
    const parsedOrders = orders.map((o) => ({
      ...o,
      items: JSON.parse(o.itemsJson),
      itemsJson: undefined,
    }));

    return NextResponse.json({
      success: true,
      orders: parsedOrders,
      total: parsedOrders.length,
    });
  } catch (err: any) {
    console.error("[api/orders/history] error:", err);
    return NextResponse.json(
      { success: false, message: "Server error." },
      { status: 500 }
    );
  }
}
