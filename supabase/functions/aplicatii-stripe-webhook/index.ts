// Aplicații Utile – primește confirmarea plăților de la Stripe:
// activează abonamentul și trimite confirmarea pe e-mail.
// Factura NU se emite aici: o emite automat integrarea Oblio–Stripe (evităm facturi duble).
// Aplicație nouă = o linie nouă în APPS. Perioade acceptate: luna, 3luni, an.
// ATENȚIE: funcție comună (AutoLaZi, Caietul Meseriaș) – la modificare păstrați toate aplicațiile.
import { createClient } from "jsr:@supabase/supabase-js@2";

const RESEND_KEY = Deno.env.get("RESEND_API_KEY") ?? "";

const APPS: Record<string, { nume: string; url: string; from: string; icon: string; culoare: string }> = {
  autolazi: { nume: "AutoLaZi", url: "https://auto-la-zi.aplicatii-utile.ro", from: "AutoLaZi <alerte@aplicatii-utile.ro>", icon: "🚗", culoare: "#0f3d5e" },
  caietul: { nume: "Caietul Meseriaș", url: "https://caietul-meserias.aplicatii-utile.ro", from: "Caietul Meseriaș <notificari@aplicatii-utile.ro>", icon: "📒", culoare: "#1f4e79" },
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

// deno-lint-ignore no-explicit-any
async function trimiteMail(app: { nume: string; url: string; from: string; icon: string; culoare: string }, to: string, row: any, inv: { series: string; number: string; link: string } | null) {
  if (!RESEND_KEY || !to) return;
  const pana = row.valid_until ? new Date(row.valid_until).toLocaleDateString("ro-RO", { timeZone: "Europe/Bucharest" }) : "";
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;margin:0 auto;color:#16202a">
  <div style="background:${app.culoare};color:#fff;padding:16px 20px;border-radius:12px 12px 0 0"><b style="font-size:18px">${app.icon} ${app.nume}</b></div>
  <div style="border:1px solid #e2e6eb;border-top:0;padding:18px 20px;border-radius:0 0 12px 12px">
    <p>Mulțumim! Plata pentru <b>${row.label}</b> (${(row.amount_bani / 100).toFixed(2)} lei) a fost primită.</p>
    <p>Abonamentul e activ${pana ? ` până pe <b>${pana}</b>` : ""}. Nu se reînnoiește singur; te anunțăm înainte să expire.</p>
    ${inv?.link ? `<p><a href="${inv.link}" style="display:inline-block;background:#1b6aa0;color:#fff;text-decoration:none;padding:11px 18px;border-radius:10px;font-weight:bold">Descarcă factura ${inv.series} ${inv.number}</a></p>` : `<p>Factura fiscală se emite automat. Dacă nu o primești în 24 de ore, răspunde la acest e-mail.</p>`}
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
  // secretele de semnare: din Vault (test/live) + din Supabase Secrets (STRIPE_WEBHOOK_SECRET, STRIPE_WEBHOOK_SECRET_LIVE)
  const lista = [secrets?.test, secrets?.live, Deno.env.get("STRIPE_WEBHOOK_SECRET"), Deno.env.get("STRIPE_WEBHOOK_SECRET_LIVE")].filter(Boolean) as string[];
  let ok = false;
  for (const sec of lista) { if (await verify(payload, sig, sec)) { ok = true; break; } }
  if (!ok) { console.error("semnătură invalidă"); return new Response("semnătură invalidă", { status: 400 }); }

  // deno-lint-ignore no-explicit-any
  const event: any = JSON.parse(payload);
  if (!["checkout.session.completed", "checkout.session.async_payment_succeeded"].includes(event.type)) return new Response("ignorat");
  const s = event.data.object;
  if (s.payment_status !== "paid") return new Response("neplătit încă");

  const md = s.metadata ?? {};
  const app = APPS[md.app];
  if (!app || !md.user_id || !md.plan) return new Response("fără date de aplicație");
  // datele de facturare introduse pe pagina Stripe (doar pentru evidență)
  const cd = s.customer_details ?? {};
  const billing = { nume: cd.name ?? "", firma: cd.business_name ?? "", tax_ids: cd.tax_ids ?? [], adresa: cd.address ?? {} };

  // o singură dată pe plată
  const row = {
    stripe_session_id: s.id, user_id: md.user_id, app: md.app, plan: md.plan,
    period: ["an", "3luni"].includes(md.period) ? md.period : "luna",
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

  const email = s.customer_details?.email ?? s.customer_email ?? "";
  await sb.from("app_payments").update({ invoice_error: "factura e emisă de integrarea Oblio–Stripe" }).eq("stripe_session_id", s.id);
  try { await trimiteMail(app, email, { ...row, valid_until: valid }, null); } catch (e) { console.error("mail", String(e)); }

  return new Response("ok");
});
