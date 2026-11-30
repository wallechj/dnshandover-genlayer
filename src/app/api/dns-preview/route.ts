import { NextRequest, NextResponse } from "next/server";

export async function GET(req: NextRequest) {
  const domain = (req.nextUrl.searchParams.get("domain") || "github.com").trim().toLowerCase();
  const rtype = (req.nextUrl.searchParams.get("type") || "TXT").trim().toUpperCase();
  const token = (req.nextUrl.searchParams.get("token") || "").trim();

  if (!/^[a-z0-9._-]+\.[a-z]{2,24}$/.test(domain)) {
    return NextResponse.json({ error: "Invalid domain" }, { status: 400 });
  }
  if (!["TXT", "NS", "A", "CNAME"].includes(rtype)) {
    return NextResponse.json({ error: "Invalid record type" }, { status: 400 });
  }

  async function fetchDoh(url: string) {
    try {
      const r = await fetch(url, { cache: "no-store" });
      if (!r.ok) return { ok: false, status: r.status, answers: [] as string[] };
      const j = (await r.json()) as { Status?: number; Answer?: Array<{ data?: string }> };
      const answers = (j.Answer || []).map((a) => String(a.data || "").replace(/^"|"$/g, ""));
      return { ok: true, status: 200, answers };
    } catch (e) {
      return { ok: false, status: 0, error: e instanceof Error ? e.message : "fetch failed", answers: [] as string[] };
    }
  }

  const [google, alidns] = await Promise.all([
    fetchDoh(`https://dns.google/resolve?name=${encodeURIComponent(domain)}&type=${rtype}`),
    fetchDoh(`https://dns.alidns.com/resolve?name=${encodeURIComponent(domain)}&type=${rtype}`),
  ]);

  const gHit = token ? google.answers.some((a) => a.includes(token)) : false;
  const aHit = token ? alidns.answers.some((a) => a.includes(token)) : false;

  return NextResponse.json({
    domain,
    record_type: rtype,
    expected_token: token,
    google_doh: { ...google, matched: gHit },
    alidns_doh: { ...alidns, matched: aHit },
  });
}
