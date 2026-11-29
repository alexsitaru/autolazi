// AutoLaZi – pornește plata unui abonament (Stripe Checkout, plată unică)
import { createClient } from "jsr:@supabase/supabase-js@2";

const STRIPE_KEY = Deno.env.get("STRIPE_SECRET_KEY") ?? "";
const APP_URL = "https://auto-la-zi.aplicatii-utile.ro";

// prețuri în bani (1 leu = 100 bani)
const PRETURI: Record<string, { nume: string; luna: number; an: number }> = {
  family: { nume: "Family", luna: 599, an: 4900 },
  small: { nume: "Small Business", luna: 4900, an: 49000 },
  business: { nume: "Business", luna: 12900, an: 129000 },
};

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...CORS, "Content-Type": "application/json" } });
const clip = (s: unknown, n: number) => String(s ?? "").trim().slice(0, n);

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Metodă nepermisă" }, 405);
  if (!STRIPE_KEY) return json({ error: "Plățile nu sunt configurate încă." }, 503);

  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
  const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  const { data: u, error: ue } = await sb.auth.getUser(jwt);
  if (ue || !u?.user) return json({ error: "Trebuie să fii logat." }, 401);

  // deno-lint-ignore no-explicit-any
  let body: any;
  try { body = await req.json(); } catch { return json({ error: "Cerere invalidă" }, 400); }
  const plan = String(body?.plan ?? "");
  const period = body?.period === "an" ? "an" : "luna";
  const p = PRETURI[plan];
  if (!p) return json({ error: "Plan necunoscut" }, 400);

  // datele pentru factură
  const b = body?.billing ?? {};
  const billing = {
    tip: b.tip === "pj" ? "pj" : "pf",
    nume: clip(b.nume, 120),
    cui: clip(b.cui, 20).toUpperCase().replace(/\s/g, ""),
    judet: clip(b.judet, 40),
    oras: clip(b.oras, 60),
    adresa: clip(b.adresa, 150),
  };
  if (!billing.nume) return json({ error: "Completează numele pentru factură." }, 400);
  if (billing.tip === "pj" && !billing.cui) return json({ error: "Completează CUI-ul firmei." }, 400);

  const amount = p[period];
  const label = `AutoLaZi ${p.nume} – ${period === "an" ? "1 an" : "1 lună"}`;
  const f = new URLSearchParams();
  f.set("mode", "payment");
  f.set("locale", "ro");
  f.set("success_url", `${APP_URL}/?plata=ok`);
  f.set("cancel_url", `${APP_URL}/?plata=anulat`);
  f.set("client_reference_id", u.user.id);
  if (u.user.email) f.set("customer_email", u.user.email);
  f.set("line_items[0][quantity]", "1");
  f.set("line_items[0][price_data][currency]", "ron");
  f.set("line_items[0][price_data][unit_amount]", String(amount));
  f.set("line_items[0][price_data][product_data][name]", label);
  f.set("metadata[app]", "autolazi");
  f.set("metadata[plan]", plan);
  f.set("metadata[period]", period);
  f.set("metadata[user_id]", u.user.id);
  f.set("metadata[label]", label);
  f.set("metadata[billing]", JSON.stringify(billing).slice(0, 500));
  f.set("payment_intent_data[description]", label);

  const r = await fetch("https://api.stripe.com/v1/checkout/sessions", {
    method: "POST",
    headers: { Authorization: `Bearer ${STRIPE_KEY}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: f,
  });
  const s = await r.json();
  if (!r.ok) {
    console.error("stripe", JSON.stringify(s).slice(0, 500));
    return json({ error: "Nu am putut porni plata. Încearcă din nou." }, 502);
  }
  return json({ url: s.url });
});
