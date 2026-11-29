// Aplicații Utile – primește confirmarea plăților de la Stripe:
// activează abonamentul, emite factura în Oblio și o trimite clientului pe e-mail.
import { createClient } from "jsr:@supabase/supabase-js@2";

const OBLIO_EMAIL = Deno.env.get("OBLIO_EMAIL") ?? "";
const OBLIO_SECRET = Deno.env.get("OBLIO_SECRET") ?? "";
const OBLIO_SERIES = Deno.env.get("OBLIO_SERIES") ?? "APP";
const OBLIO_CIF = Deno.env.get("OBLIO_CIF") ?? "";
const RESEND_KEY = Deno.env.get("RESEND_API_KEY") ?? "";

const APPS: Record<string, { nume: string; url: string; from: string }> = {
  autolazi: { nume: "AutoLaZi", url: "https://auto-la-zi.aplicatii-utile.ro", from: "AutoLaZi <alerte@aplicatii-utile.ro>" },
};

const enc = new TextEncoder();
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");

// verifică semnătura Stripe (fără bibliotecă)
async function verify(payload: string, header: string, secret: string): Promise<boolean> {
  const items = header.split(",");
  const tItem = items.find(p => p.startsWith("t="));
  const t = tItem ? tItem.slice(2) : "";
  const sigs = items.filter(p => p.startsWith("v1=")).map(p => p.slice(3));
  if (!t || !sigs.length) return false;
  if (Math.abs(Date.now() / 1000 - Number(t)) > 600) return false;
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = hex(await crypto.subtle.sign("HMAC", key, enc.encode(`${t}.${payload}`)));
  return sigs.includes(mac);
}

async function oblioToken(): Promise<string> {
  const r = await fetch("https://www.oblio.eu/api/authorize/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: OBLIO_EMAIL, client_secret: OBLIO_SECRET }),
  });
  const j = await r.json();
  if (!r.ok || !j.access_token) throw new Error(`Oblio token ${r.status}: ${JSON.stringify(j).slice(0, 200)}`);
  return j.access_token;
}

async function oblioCif(token: string): Promise<string> {
  if (OBLIO_CIF) return OBLIO_CIF;
  const r = await fetch("https://www.oblio.eu/api/nomenclature/companies", { headers: { Authorization: `Bearer ${token}` } });
  const j = await r.json();
  const cif = j?.data?.[0]?.cif;
  if (!cif) throw new Error(`Oblio: nu găsesc firma (${JSON.stringify(j).slice(0, 200)})`);
  return String(cif);
}

// deno-lint-ignore no-explicit-any
async function emiteFactura(row: any, email: string) {
  const token = await oblioToken();
  const cif = await oblioCif(token);
  const b = row.billing ?? {};
  const client = b.tip === "pj"
    ? { cif: b.cui, name: b.nume, state: b.judet, city: b.oras, address: b.adresa, country: "Romania", email, save: 1 }
    : { name: b.nume, state: b.judet, city: b.oras, address: b.adresa, country: "Romania", email, save: 1 };
  const data = {
    cif,
    client,
    issueDate: new Date().toISOString().slice(0, 10),
    seriesName: OBLIO_SERIES,
    language: "RO",
    precision: 2,
    currency: "RON",
    products: [{
      name: row.label,
      price: (row.amount_bani / 100).toFixed(2),
      measuringUnit: "buc",
      currency: "RON",
      quantity: 1,
      productType: "Serviciu",
      vatIncluded: 1,
    }],
    collect: { type: "Card", documentNumber: String(row.stripe_session_id).slice(-12), value: (row.amount_bani / 100).toFixed(2) },
    mentions: `Plată online cu cardul (Stripe). Abonament ${row.label}.`,
  };
  const r = await fetch("https://www.oblio.eu/api/docs/invoice", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
  const j = await r.json();
  if (!r.ok || j?.status !== 200) throw new Error(`Oblio factură ${r.status}: ${JSON.stringify(j).slice(0, 300)}`);
  return { series: j.data?.seriesName as string, number: String(j.data?.number ?? ""), link: j.data?.link as string };
}

// deno-lint-ignore no-explicit-any
async function trimiteMail(app: { nume: string; url: string; from: string }, to: string, row: any, inv: { series: string; number: string; link: string } | null) {
  if (!RESEND_KEY || !to) return;
  const pana = row.valid_until ? new Date(row.valid_until).toLocaleDateString("ro-RO", { timeZone: "Europe/Bucharest" }) : "";
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;margin:0 auto;color:#16202a">
  <div style="background:#0f3d5e;color:#fff;padding:16px 20px;border-radius:12px 12px 0 0"><b style="font-size:18px">🚗 ${app.nume}</b></div>
  <div style="border:1px solid #e2e6eb;border-top:0;padding:18px 20px;border-radius:0 0 12px 12px">
    <p>Mulțumim! Plata pentru <b>${row.label}</b> (${(row.amount_bani / 100).toFixed(2)} lei) a fost primită.</p>
    <p>Abonamentul e activ${pana ? ` până pe <b>${pana}</b>` : ""}.</p>
    ${inv?.link ? `<p><a href="${inv.link}" style="display:inline-block;background:#1b6aa0;color:#fff;text-decoration:none;padding:11px 18px;border-radius:10px;font-weight:bold">Descarcă factura ${inv.series} ${inv.number}</a></p>` : `<p>Factura îți va fi trimisă în curând.</p>`}
    <p><a href="${app.url}">Deschide ${app.nume}</a></p>
    <p style="font-size:12px;color:#64707d">aplicatii-utile.ro · ASE FOOTBALL MANAGEMENT SRL</p>
  </div></div>`;
  await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${RESEND_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: app.from, to: [to], subject: `${app.nume}: plata a fost primită${inv ? ` – factura ${inv.series} ${inv.number}` : ""}`, html }),
  });
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("ok");
  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });

  const payload = await req.text();
  const sig = req.headers.get("stripe-signature") ?? "";
  const { data: secrets } = await sb.rpc("_stripe_webhook_secrets");
  const okTest = secrets?.test ? await verify(payload, sig, secrets.test) : false;
  const okLive = !okTest && secrets?.live ? await verify(payload, sig, secrets.live) : false;
  if (!okTest && !okLive) return new Response("semnătură invalidă", { status: 400 });

  // deno-lint-ignore no-explicit-any
  const event: any = JSON.parse(payload);
  if (!["checkout.session.completed", "checkout.session.async_payment_succeeded"].includes(event.type)) return new Response("ignorat");
  const s = event.data.object;
  if (s.payment_status !== "paid") return new Response("neplătit încă");

  const md = s.metadata ?? {};
  const app = APPS[md.app];
  if (!app || !md.user_id || !md.plan) return new Response("fără date de aplicație");
  // deno-lint-ignore no-explicit-any
  let billing: any = {};
  try { billing = JSON.parse(md.billing ?? "{}"); } catch { /* gol */ }

  // o singură dată pe plată
  const row = {
    stripe_session_id: s.id, user_id: md.user_id, app: md.app, plan: md.plan, period: md.period === "an" ? "an" : "luna",
    amount_bani: s.amount_total, currency: s.currency, billing, livemode: !!event.livemode, label: md.label ?? "",
  };
  const { error: insErr } = await sb.from("app_payments").insert({ ...row, label: undefined });
  if (insErr) {
    if (insErr.code === "23505") return new Response("deja procesat");
    console.error("insert", insErr.message);
    return new Response("eroare bază de date", { status: 500 });
  }

  // activăm abonamentul
  const { data: valid } = await sb.rpc("_app_prelungeste", { p_user: row.user_id, p_app: row.app, p_plan: row.plan, p_period: row.period });
  await sb.from("app_payments").update({ valid_until: valid }).eq("stripe_session_id", s.id);

  // factura + e-mail
  const email = s.customer_details?.email ?? s.customer_email ?? "";
  let inv: { series: string; number: string; link: string } | null = null;
  // facturi reale doar pentru plăți reale (în modul test Oblio nu emite nimic, decât dacă OBLIO_IN_TEST=1)
  const facturez = !!event.livemode || Deno.env.get("OBLIO_IN_TEST") === "1";
  if (OBLIO_EMAIL && OBLIO_SECRET && facturez) {
    try {
      inv = await emiteFactura({ ...row }, email);
      await sb.from("app_payments").update({ invoice_series: inv.series, invoice_number: inv.number, invoice_link: inv.link }).eq("stripe_session_id", s.id);
    } catch (e) {
      console.error("oblio", String(e));
      await sb.from("app_payments").update({ invoice_error: String(e).slice(0, 500) }).eq("stripe_session_id", s.id);
    }
  } else {
    await sb.from("app_payments").update({ invoice_error: facturez ? "Oblio neconfigurat" : "plată de test, fără factură" }).eq("stripe_session_id", s.id);
  }
  try { await trimiteMail(app, email, { ...row, valid_until: valid }, inv); } catch (e) { console.error("mail", String(e)); }

  return new Response("ok");
});
