// AutoLaZi – alerte zilnice pe e-mail + notificări pe telefon
// Rulează în fiecare dimineață (pg_cron). Se poate testa fără trimitere: ?dry=1
import { createClient } from "jsr:@supabase/supabase-js@2";
import webpush from "npm:web-push@3.6.7";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const RESEND_KEY = Deno.env.get("RESEND_API_KEY") ?? "";
const FROM = Deno.env.get("AUTOLAZI_FROM") ?? "AutoLaZi <alerte@aplicatii-utile.ro>";
const APP_URL = "https://auto-la-zi.aplicatii-utile.ro";

const LUNI = ["ianuarie","februarie","martie","aprilie","mai","iunie","iulie","august","septembrie","octombrie","noiembrie","decembrie"];
const isKmDoc = (t: string) => /Revizie|ulei|distribuție|anvelope/i.test(t);

// ----- date (ora României) -----
function todayRo(): Date {
  const s = new Date().toLocaleDateString("en-CA", { timeZone: "Europe/Bucharest" }); // YYYY-MM-DD
  const [y, m, d] = s.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}
function pd(s?: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s ?? "");
  return m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])) : null;
}
const diffDays = (a: Date, b: Date) => Math.round((b.getTime() - a.getTime()) / 86400000);
const addDays = (d: Date, n: number) => new Date(d.getTime() + n * 86400000);
const fmt = (d: Date) => `${String(d.getUTCDate()).padStart(2, "0")}.${String(d.getUTCMonth() + 1).padStart(2, "0")}.${d.getUTCFullYear()}`;
const nf = (n: number) => Math.round(n).toLocaleString("ro-RO");
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));

// ----- kilometraj estimat (aceeași logică ca în aplicație) -----
// deno-lint-ignore no-explicit-any
function kmInfo(v: any, t0: Date) {
  // deno-lint-ignore no-explicit-any
  const rs = (v.kmReadings ?? []).filter((r: any) => pd(r.date) && r.km).sort((a: any, b: any) => a.date < b.date ? -1 : 1);
  const last = rs.length ? rs[rs.length - 1] : (v.km ? { date: v.kmDate ?? null, km: Number(v.km) } : null);
  let rate = Number(v.kmPerMonth) || 0;
  if (rs.length >= 2) {
    const f = rs[0], dd = diffDays(pd(f.date)!, pd(last.date)!);
    if (dd >= 14 && last.km > f.km) rate = (last.km - f.km) / dd * 30.4;
  }
  const lastDate = last && pd(last.date) ? pd(last.date)! : t0;
  const est = last ? last.km + rate * Math.max(0, diffDays(lastDate, t0)) / 30.4 : null;
  return { rate, est };
}

type Item = { key: string; text: string; urgent: boolean; vehicleId: string };

// deno-lint-ignore no-explicit-any
function alertsFor(data: any, t0: Date): { admin: Item[]; byVehicle: Map<string, Item[]> } {
  const thresholds: number[] = (data?.settings?.thresholds ?? [30, 14, 7, 2]).map(Number);
  const admin: Item[] = [];
  const byVehicle = new Map<string, Item[]>();
  const push = (it: Item) => { admin.push(it); const a = byVehicle.get(it.vehicleId) ?? []; a.push(it); byVehicle.set(it.vehicleId, a); };

  for (const v of data?.vehicles ?? []) {
    for (const d of v.docs ?? []) {
      const e = pd(d.expiry);
      if (e) {
        const days = diffDays(t0, e);
        if (thresholds.includes(days) || days === 0 || days === -1) {
          const when = days === 0 ? "expiră <b>azi</b>" : days === -1 ? "<b>a expirat ieri</b>" : `expiră pe <b>${fmt(e)}</b> (în ${days} ${days === 1 ? "zi" : "zile"})`;
          push({
            key: `${d.id}:${d.expiry}:${days}`,
            vehicleId: v.id,
            urgent: days <= 7,
            text: `<b>${esc(d.type)}</b> – ${esc(v.plate)} ${when}.${isKmDoc(d.type) ? " Programează-te la service." : ""}`,
          });
        }
      }
      // întreținere după km: o alertă pe 1 ale lunii în care e estimat pragul
      if (d.expiryKm && t0.getUTCDate() === 1) {
        const k = kmInfo(v, t0);
        if (k.est != null && k.rate > 0) {
          const left = Number(d.expiryKm) - k.est;
          const estDate = addDays(t0, Math.round(left / k.rate * 30.4));
          const sameOrPast = estDate.getUTCFullYear() < t0.getUTCFullYear() ||
            (estDate.getUTCFullYear() === t0.getUTCFullYear() && estDate.getUTCMonth() <= t0.getUTCMonth());
          if (sameOrPast) {
            push({
              key: `${d.id}:km:${d.expiryKm}:${t0.getUTCFullYear()}-${t0.getUTCMonth() + 1}`,
              vehicleId: v.id,
              urgent: false,
              text: `🔧 <b>${esc(d.type)}</b> – ${esc(v.plate)} e estimat(ă) luna aceasta (${LUNI[t0.getUTCMonth()]}): acum ~${nf(k.est)} km, prag ${nf(Number(d.expiryKm))} km. Verifică kilometrajul la bord.`,
            });
          }
        }
      }
    }
  }
  // memento lunar pentru kilometraj
  // deno-lint-ignore no-explicit-any
  const kmV = (data?.vehicles ?? []).filter((v: any) => (v.docs ?? []).some((d: any) => d.expiryKm));
  if (t0.getUTCDate() === 1 && kmV.length) {
    admin.push({
      key: `kmreminder:${t0.getUTCFullYear()}-${t0.getUTCMonth() + 1}`,
      vehicleId: "",
      urgent: false,
      // deno-lint-ignore no-explicit-any
      text: `🔢 Actualizează kilometrajul pentru ${kmV.map((v: any) => esc(v.plate)).join(", ")}, ca să știm când vin uleiul, distribuția și revizia.`,
    });
  }
  return { admin, byVehicle };
}

function emailHtml(company: string, items: Item[], forDriver: boolean) {
  const lis = items.map(i => `<li style="margin:0 0 10px">${i.text}</li>`).join("");
  return `<div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;margin:0 auto;color:#16202a">
  <div style="background:#0f3d5e;color:#fff;padding:16px 20px;border-radius:12px 12px 0 0"><b style="font-size:18px">🚗 AutoLaZi</b><br><span style="font-size:13px;opacity:.85">Mașina ta, cu actele la zi!</span></div>
  <div style="border:1px solid #e2e6eb;border-top:0;padding:18px 20px;border-radius:0 0 12px 12px">
    <p style="margin:0 0 12px">${company ? esc(company) + ", " : ""}${forDriver ? "pentru mașina pe care o conduci:" : "ai termene care se apropie:"}</p>
    <ul style="padding-left:18px;margin:0 0 16px">${lis}</ul>
    <a href="${APP_URL}" style="display:inline-block;background:#1b6aa0;color:#fff;text-decoration:none;padding:11px 18px;border-radius:10px;font-weight:bold">Deschide AutoLaZi</a>
    <p style="font-size:12px;color:#64707d;margin:18px 0 0">Primești acest e-mail pentru că ai alerte active în AutoLaZi. Le poți schimba din aplicație, la Alerte.<br>aplicatii-utile.ro · ASE FOOTBALL MANAGEMENT SRL</p>
  </div></div>`;
}

async function sendEmail(to: string, subject: string, html: string) {
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { "Authorization": `Bearer ${RESEND_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: FROM, to: [to], subject, html }),
  });
  if (!r.ok) throw new Error(`Resend ${r.status}: ${await r.text()}`);
}

const strip = (h: string) => h.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'");

// trimite notificarea pe toate telefoanele unui cont; întoarce câte au primit
// deno-lint-ignore no-explicit-any
async function pushToUser(sb: any, userId: string, title: string, body: string): Promise<number> {
  const { data: subs } = await sb.from("autolazi_push_subs").select("endpoint, p256dh, auth").eq("user_id", userId);
  let ok = 0;
  for (const s of subs ?? []) {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
        JSON.stringify({ title, body, url: APP_URL }), { TTL: 60 * 60 * 24 });
      ok++;
    } catch (e) {
      // deno-lint-ignore no-explicit-any
      const code = (e as any)?.statusCode;
      if (code === 404 || code === 410) await sb.from("autolazi_push_subs").delete().eq("endpoint", s.endpoint);
    }
  }
  return ok;
}

Deno.serve(async (req) => {
  const sb = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });

  // doar apelul programat (cu tokenul din Vault) are voie să ruleze funcția
  const { data: token } = await sb.rpc("_autolazi_cron_token");
  if (!token || req.headers.get("x-cron-token") !== token) {
    return new Response(JSON.stringify({ error: "nepermis" }), { status: 401 });
  }

  const url = new URL(req.url);

  // cheile pentru notificări
  const { data: vapid } = await sb.rpc("_autolazi_vapid");
  const pushOn = !!(vapid?.pub && vapid?.priv);
  if (pushOn) webpush.setVapidDetails("mailto:alerte@aplicatii-utile.ro", vapid.pub, vapid.priv);

  // notificare de test pe toate telefoanele înscrise: ?pushtest=1
  if (url.searchParams.get("pushtest") === "1") {
    const { data: users } = await sb.from("autolazi_push_subs").select("user_id");
    let n = 0;
    for (const uid of new Set((users ?? []).map((u: { user_id: string }) => u.user_id))) {
      n += await pushToUser(sb, uid as string, "AutoLaZi", "✅ Notificările merg! Așa vei primi alertele pentru mașini.");
    }
    return new Response(JSON.stringify({ pushtest: n }), { headers: { "Content-Type": "application/json" } });
  }

  // e-mail de test, cu alerte de exemplu: ?test=adresa@exemplu.ro
  const testTo = url.searchParams.get("test");
  if (testTo) {
    const t = todayRo();
    const sample: Item[] = [
      { key: "t1", vehicleId: "", urgent: true, text: `<b>RCA</b> – B 123 ABC expiră pe <b>${fmt(addDays(t, 7))}</b> (în 7 zile).` },
      { key: "t2", vehicleId: "", urgent: true, text: `<b>ITP</b> – B 123 ABC expiră pe <b>${fmt(addDays(t, 2))}</b> (în 2 zile).` },
      { key: "t3", vehicleId: "", urgent: false, text: `🔧 <b>Kit distribuție</b> – B 123 ABC e estimat(ă) luna aceasta: acum ~118.400 km, prag 120.000 km. Verifică kilometrajul la bord.` },
    ];
    try {
      await sendEmail(testTo, "⚠️ AutoLaZi: e-mail de test (exemplu de alertă)", emailHtml("", sample, false));
      return new Response(JSON.stringify({ test: "trimis", to: testTo }), { headers: { "Content-Type": "application/json" } });
    } catch (e) {
      return new Response(JSON.stringify({ test: "eroare", error: String(e) }), { status: 500 });
    }
  }

  const dry = url.searchParams.get("dry") === "1";
  const dateParam = url.searchParams.get("date"); // doar pentru test: YYYY-MM-DD
  const t0 = (dry && pd(dateParam ?? "")) || todayRo();

  // e-mailurile conturilor (dacă nu au completat altă adresă la Alerte)
  const emails = new Map<string, string>();
  for (let page = 1; page < 50; page++) {
    const { data, error } = await sb.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) break;
    for (const u of data.users) if (u.email) emails.set(u.id, u.email);
    if (data.users.length < 1000) break;
  }

  const { data: rows, error } = await sb.from("autolazi_data").select("user_id, data");
  if (error) return new Response(JSON.stringify({ error: error.message }), { status: 500 });

  const report: unknown[] = [];
  let sent = 0, failed = 0;

  for (const row of rows ?? []) {
    const data = row.data ?? {};
    const { admin, byVehicle } = alertsFor(data, t0);
    const contact = String(data?.settings?.contact ?? "").trim() || emails.get(row.user_id) || "";
    const company = String(data?.settings?.company ?? "").trim();

    // destinatari: administratorul + șoferii bifați
    const batches: { to: string; items: Item[]; driver: boolean }[] = [];
    if (contact && admin.length) batches.push({ to: contact, items: admin, driver: false });
    for (const v of data?.vehicles ?? []) {
      const dEmail = String(v?.driver?.email ?? "").trim();
      const its = byVehicle.get(v.id);
      if (v?.driver?.notify && dEmail && its?.length && dEmail !== contact) batches.push({ to: dEmail, items: its, driver: true });
    }

    for (const b of batches) {
      // scoatem ce s-a trimis deja
      const keys = b.items.map(i => i.key);
      const { data: done } = await sb.from("autolazi_alert_log").select("alert_key")
        .eq("user_id", row.user_id).eq("recipient", b.to).in("alert_key", keys);
      const doneSet = new Set((done ?? []).map((d: { alert_key: string }) => d.alert_key));
      const fresh = b.items.filter(i => !doneSet.has(i.key));
      if (!fresh.length) continue;

      const n = fresh.length;
      const subject = fresh.some(i => i.urgent)
        ? `⚠️ AutoLaZi: ${n} ${n === 1 ? "termen urgent" : "termene, unele urgente"}`
        : `AutoLaZi: ${n} ${n === 1 ? "termen se apropie" : "termene se apropie"}`;

      if (dry) { report.push({ to: b.to, subject, items: fresh.map(i => i.key) }); continue; }

      // notificare pe telefon (doar pentru contul administratorului)
      let pushed = 0;
      if (!b.driver && pushOn) {
        const first = strip(fresh[0].text);
        const body = n === 1 ? first : `${first} (+${n - 1} ${n - 1 === 1 ? "alt termen" : "alte termene"})`;
        pushed = await pushToUser(sb, row.user_id, subject, body);
      }
      let mailed = false;
      try {
        await sendEmail(b.to, subject, emailHtml(company, fresh, b.driver));
        mailed = true;
        sent++;
      } catch (e) {
        failed++;
        report.push({ to: b.to, error: String(e) });
      }
      if (mailed || pushed > 0) {
        await sb.from("autolazi_alert_log").upsert(fresh.map(i => ({ user_id: row.user_id, alert_key: i.key, recipient: b.to })));
      }
    }
  }

  return new Response(JSON.stringify({ date: t0.toISOString().slice(0, 10), dry, accounts: rows?.length ?? 0, sent, failed, report }), {
    headers: { "Content-Type": "application/json" },
  });
});
