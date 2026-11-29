// AutoLaZi – scanare documente cu AI (Gemini)
// Primește o poză de la aplicație (doar utilizatori logați) și întoarce datele citite.
import { createClient } from "jsr:@supabase/supabase-js@2";

const GEMINI_KEY = Deno.env.get("GEMINI_API_KEY") ?? "";
const MODEL = Deno.env.get("AUTOLAZI_GEMINI_MODEL") ?? "gemini-3.5-flash-lite";
const LIMITA_LUNA = 100;      // scanări pe cont pe lună
const LIMITA_VEHICUL = 17;    // scanări pe mașină pe an (maximul pe Business)

const DOC_TYPES = ["RCA", "ITP", "Rovinietă", "CASCO", "Revizie", "Schimb ulei + filtre", "Kit distribuție", "Schimb anvelope",
  "Verificare tahograf", "Copie conformă / Licență transport", "Atestat profesional șofer", "Extinctor", "Trusă medicală",
  "Fișă medicală / Aviz psihologic", "Talon"];

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...CORS, "Content-Type": "application/json" } });

const PROMPT = `Citește acest document auto din România (poate fi: certificat de înmatriculare/talon, poliță RCA, poliță CASCO, dovadă ITP, rovinietă, licență/copie conformă, verificare tahograf, atestat șofer, alt document).
Răspunde DOAR cu un obiect JSON, fără alt text, cu cheile:
{"tip": unul dintre ${JSON.stringify(DOC_TYPES)},
 "nr_inmatriculare": string sau null (format ca "B 123 ABC"),
 "serie_sasiu": string sau null,
 "marca_model": string sau null,
 "data_expirare": "YYYY-MM-DD" sau null (pentru RCA/CASCO = sfârșitul valabilității; pentru talon = data următoarei inspecții ITP dacă apare),
 "numar_document": string sau null,
 "emitent": string sau null (asigurător / emitent),
 "categorie_vehicul": "autoturism" | "duba" | "camion" | null}
Dacă nu poți citi o valoare, pune null. Nu inventa date. Nu include nume de persoane, CNP sau adrese.`;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Metodă nepermisă" }, 405);

  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });

  // cine scanează
  const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  const { data: u, error: ue } = await sb.auth.getUser(jwt);
  if (ue || !u?.user) return json({ error: "Trebuie să fii logat." }, 401);
  const userId = u.user.id;

  // deno-lint-ignore no-explicit-any
  let body: any;
  try { body = await req.json(); } catch { return json({ error: "Cerere invalidă" }, 400); }
  const image = String(body?.image ?? "");
  const mime = /^image\/(jpeg|png|webp|heic|heif)$/.test(body?.mime ?? "") ? body.mime : "image/jpeg";
  const vehicleId = String(body?.vehicleId ?? "").slice(0, 64);
  if (!image || image.length > 7_000_000) return json({ error: "Poza lipsește sau e prea mare." }, 400);

  // limite
  const now = new Date();
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
  const { count: luna } = await sb.from("autolazi_scan_log").select("id", { count: "exact", head: true })
    .eq("user_id", userId).gte("created_at", monthStart);
  if ((luna ?? 0) >= LIMITA_LUNA) return json({ error: `Ai atins limita de ${LIMITA_LUNA} scanări pe lună.`, code: "limita_luna" }, 429);
  if (vehicleId) {
    const yearStart = new Date(Date.UTC(now.getUTCFullYear(), 0, 1)).toISOString();
    const { count: an } = await sb.from("autolazi_scan_log").select("id", { count: "exact", head: true })
      .eq("user_id", userId).eq("vehicle_id", vehicleId).gte("created_at", yearStart);
    if ((an ?? 0) >= LIMITA_VEHICUL) return json({ error: "Ai folosit toate scanările pentru această mașină anul acesta.", code: "limita_vehicul" }, 429);
  }

  if (!GEMINI_KEY) return json({ error: "Scanarea nu e configurată încă." }, 503);

  // întrebăm AI-ul
  let ok = false;
  try {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`, {
      method: "POST",
      headers: { "x-goog-api-key": GEMINI_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ inline_data: { mime_type: mime, data: image } }, { text: PROMPT }] }],
        generationConfig: { responseMimeType: "application/json" },
      }),
    });
    const j = await r.json();
    if (!r.ok) throw new Error(`Gemini ${r.status}: ${JSON.stringify(j).slice(0, 300)}`);
    // deno-lint-ignore no-explicit-any
    const text = (j?.candidates?.[0]?.content?.parts ?? []).map((p: any) => p.text ?? "").join("");
    const m = text.match(/\{[\s\S]*\}/);
    const result = m ? JSON.parse(m[0]) : null;
    if (!result || typeof result !== "object") throw new Error("Răspuns AI fără date");
    ok = true;
    return json({ result });
  } catch (e) {
    console.error("autolazi-scan", String(e));
    return json({ error: "Nu am putut citi documentul." }, 502);
  } finally {
    await sb.from("autolazi_scan_log").insert({ user_id: userId, vehicle_id: vehicleId || null, ok });
  }
});
