// Aplicații Utile – trimite clientului factura emisă de integrarea Oblio–Stripe.
// NU emite facturi: doar caută în Oblio factura care are în mențiuni „Comanda Stripe #<id plată>”
// și îi salvează linkul. Factura o trimite pe e-mail Oblio („Trimite email la generare factura”).
// E-mailul nostru cu factura e OPRIT implicit (ca să nu vină de două ori); se pornește cu secretul FACTURI_EMAIL=1.
// Rulează la câteva minute (pg_cron), protejată cu token.
import { createClient } from "jsr:@supabase/supabase-js@2";

const RESEND_KEY = Deno.env.get("RESEND_API_KEY") ?? "";
const STRIPE_KEY = Deno.env.get("STRIPE_SECRET_KEY") ?? "";
const OBLIO_EMAIL = Deno.env.get("OBLIO_EMAIL") ?? "";
const OBLIO_SECRET = Deno.env.get("OBLIO_SECRET") ?? "";
const TRIMITE_EMAIL = Deno.env.get("FACTURI_EMAIL") === "1";

// aceleași aplicații ca în aplicatii-stripe-webhook
const APPS: Record<string, { nume: string; url: string; from: string; icon: string; culoare: string }> = {
  autolazi: { nume: "AutoLaZi", url: "https://auto-la-zi.aplicatii-utile.ro", from: "AutoLaZi <alerte@aplicatii-utile.ro>", icon: "🚗", culoare: "#0f3d5e" },
  caietul: { nume: "Caietul Meseriaș", url: "https://caietul-meserias.aplicatii-utile.ro", from: "Caietul Meseriaș <notificari@aplicatii-utile.ro>", icon: "📒", culoare: "#1f4e79" },
};

async function stripeCharge(sessionId: string): Promise<{ charge: string; email: string }> {
  const r = await fetch(`https://api.stripe.com/v1/checkout/sessions/${sessionId}?expand[]=payment_intent`, { headers: { Authorization: `Bearer ${STRIPE_KEY}` } });
  const s = await r.json();
  if (!r.ok) throw new Error(`stripe ${r.status}`);
  return { charge: s.payment_intent?.latest_charge ?? "", email: s.customer_details?.email ?? s.customer_email ?? "" };
}

Deno.serve(async (req) => {
  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
  const { data: tok } = await sb.rpc("_autolazi_cron_token");
  if (new URL(req.url).searchParams.get("t") !== tok) return new Response("nu", { status: 403 });
  if (!OBLIO_EMAIL || !OBLIO_SECRET || !STRIPE_KEY) return new Response("neconfigurat");

  // plăți din ultimele 7 zile fără factură trimisă
  const { data: plati } = await sb.from("app_payments").select("*").is("invoice_sent_at", null)
    .gte("paid_at", new Date(Date.now() - 7 * 864e5).toISOString()).limit(50);
  if (!plati?.length) return new Response("nimic");

  // Oblio: token + ultimele facturi
  const tr = await fetch("https://www.oblio.eu/api/authorize/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: OBLIO_EMAIL, client_secret: OBLIO_SECRET }) });
  const tj = await tr.json();
  if (!tj.access_token) return new Response("oblio token", { status: 502 });
  const h = { Authorization: `Bearer ${tj.access_token}` };
  const cj = await (await fetch("https://www.oblio.eu/api/nomenclature/companies", { headers: h })).json();
  const cif = String(cj?.data?.[0]?.cif ?? "");
  const q = new URLSearchParams({ cif, limitPerPage: "100", orderBy: "id", orderDir: "DESC" });
  const lj = await (await fetch(`https://www.oblio.eu/api/docs/invoice/list?${q}`, { headers: h })).json();
  // deno-lint-ignore no-explicit-any
  const facturi: any[] = (lj?.data ?? []).filter((f: any) => f.canceled !== "1" && f.storno !== "1");

  let trimise = 0;
  for (const p of plati) {
    const app = APPS[p.app];
    if (!app) continue;
    try {
      let charge = p.stripe_charge_id as string | null;
      let email = "";
      if (!charge) {
        const s = await stripeCharge(p.stripe_session_id);
        charge = s.charge; email = s.email;
        if (charge) await sb.from("app_payments").update({ stripe_charge_id: charge }).eq("stripe_session_id", p.stripe_session_id);
      }
      if (!charge) continue;
      const f = facturi.find(x => String(x.mentions ?? "").includes(charge!));
      if (!f) continue; // Oblio n-a emis-o încă; încercăm la următoarea rulare
      if (!TRIMITE_EMAIL) {
        await sb.from("app_payments").update({ invoice_series: f.seriesName, invoice_number: f.number, invoice_link: f.link, invoice_sent_at: new Date().toISOString(), invoice_error: "trimisă de Oblio" }).eq("stripe_session_id", p.stripe_session_id);
        trimise++; continue;
      }
      if (!email) email = (await stripeCharge(p.stripe_session_id)).email;
      const to = email || f.client?.email || "";
      if (!to || !RESEND_KEY) continue;
      const html = `<div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;margin:0 auto;color:#16202a">
  <div style="background:${app.culoare};color:#fff;padding:16px 20px;border-radius:12px 12px 0 0"><b style="font-size:18px">${app.icon} ${app.nume}</b></div>
  <div style="border:1px solid #e2e6eb;border-top:0;padding:18px 20px;border-radius:0 0 12px 12px">
    <p>Factura pentru plata de ${(p.amount_bani / 100).toFixed(2)} lei este gata.</p>
    <p><a href="${f.link}" style="display:inline-block;background:#1b6aa0;color:#fff;text-decoration:none;padding:11px 18px;border-radius:10px;font-weight:bold">Descarcă factura ${f.seriesName} ${f.number}</a></p>
    <p><a href="${app.url}">Deschide ${app.nume}</a></p>
    <p style="font-size:12px;color:#64707d">aplicatii-utile.ro · ASE FOOTBALL MANAGEMENT SRL</p>
  </div></div>`;
      const r = await fetch("https://api.resend.com/emails", {
        method: "POST", headers: { Authorization: `Bearer ${RESEND_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({ from: app.from, to: [to], subject: `${app.nume}: factura ${f.seriesName} ${f.number}`, html }),
      });
      if (!r.ok) { console.error("resend", r.status, await r.text()); continue; }
      await sb.from("app_payments").update({ invoice_series: f.seriesName, invoice_number: f.number, invoice_link: f.link, invoice_sent_at: new Date().toISOString(), invoice_error: null }).eq("stripe_session_id", p.stripe_session_id);
      trimise++;
    } catch (e) { console.error("factura", p.stripe_session_id, String(e)); }
  }
  return new Response(`facturi gasite ${trimise}`);
});
