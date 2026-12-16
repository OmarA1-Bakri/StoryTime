import { NextResponse } from "next/server";

export async function GET() {
  return NextResponse.json(
    { ok: false, code: "demo_export_unavailable" },
    { status: 503, headers: { "Cache-Control": "no-store" } },
  );
}
