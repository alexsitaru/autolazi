// AutoLaZi – scanare documente cu AI (Gemini)
// Primește o poză de la aplicație (doar utilizatori logați) și întoarce datele citite.
import { createClient } from "jsr:@supabase/supabase-js@2";

const GEMINI_KEY = Deno.env.get("GEMINI_API_KEY") ?? "";
// întâi modelul mai precis; dacă nu e disponibil, cel lite
const MODELS = (Deno.env.get("AUTOLAZI_GEMINI_MODELS") ?? "gemini-3.5-flash,gemini-3.5-flash-lite").split(",").map(x => x.trim()).filter(Boolean);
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

const PROMPT = `Ești expert în documente auto din România. Citește cu atenție poza (poate fi rotită, înclinată sau cu reflexii).
Tipuri posibile: certificat de înmatriculare (talon), poliță RCA, poliță CASCO, dovadă/certificat ITP, rovinietă, licență/copie conformă, verificare tahograf, atestat șofer, extinctor, fișă medicală.

Indicii:
- TALON (Certificat de înmatriculare): nr. înmatriculare la câmpul A; VIN/serie șasiu la câmpul E (17 caractere); marca la D.1, tipul/modelul la D.3. Data următoarei inspecții ITP apare uneori ștampilată („valabil până la”). Categoria J: M1 = autoturism, N1 = dubă, N2/N3 = camion.
- RCA: „Perioada de valabilitate” / „valabilă de la ... până la ...”; data de expirare = data de la „până la”. Seria și numărul poliței (ex. „RO/25/A1/..”). Emitentul = asigurătorul (Allianz-Țiriac, Groupama, Generali, Omniasig, Asirom, Grawe, Hellas, Axeria etc.).
- ITP: data până la care e valabilă inspecția.
- ROVINIETĂ: „valabilă până la” / perioada de valabilitate.
- Datele românești sunt scrise ZZ.LL.AAAA; transformă-le în AAAA-LL-ZZ. Dacă apar două date (început și sfârșit), data_expirare = cea mai târzie.
- Numărul de înmatriculare scrie-l cu spații: „B 123 ABC”, „MH 07 XYZ”.

Răspunde DOAR cu un obiect JSON, fără alt text, cu cheile:
{"tip": unul dintre ${JSON.stringify(DOC_TYPES)},
 "nr_inmatriculare": string sau null,
 "serie_sasiu": string sau null,
 "marca_model": string sau null,
 "data_expirare": "AAAA-LL-ZZ" sau null,
 "numar_document": string sau null,
 "emitent": string sau null,
 "categorie_vehicul": "autoturism" | "duba" | "camion" | null}
Dacă nu poți citi sigur o valoare, pune null. Nu inventa date. Nu include nume de persoane, CNP sau adrese.`;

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
  // deno-lint-ignore no-explicit-any
  let scanResult: any = null;
  try {
    // deno-lint-ignore no-explicit-any
    let result: any = null; let model = "";
    for (const m of MODELS) {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`, {
        method: "POST",
        headers: { "x-goog-api-key": GEMINI_KEY, "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ inline_data: { mime_type: mime, data: image } }, { text: PROMPT }] }],
          generationConfig: { responseMimeType: "application/json", temperature: 0 },
        }),
      });
      const j = await r.json();
      if (r.status === 404 || r.status === 400 && /model/i.test(JSON.stringify(j))) { console.error("model indisponibil", m); continue; }
      if (!r.ok) throw new Error(`Gemini ${m} ${r.status}: ${JSON.stringify(j).slice(0, 300)}`);
      // deno-lint-ignore no-explicit-any
      const text = (j?.candidates?.[0]?.content?.parts ?? []).map((p: any) => p.text ?? "").join("");
      const mm = text.match(/\{[\s\S]*\}/);
      result = mm ? JSON.parse(mm[0]) : null; model = m;
      break;
    }
    if (!result || typeof result !== "object") throw new Error("Răspuns AI fără date");
    scanResult = { ...result, model };
    ok = true;
    return json({ result });
  } catch (e) {
    console.error("autolazi-scan", String(e));
    return json({ error: "Nu am putut citi documentul." }, 502);
  } finally {
    await sb.from("autolazi_scan_log").insert({ user_id: userId, vehicle_id: vehicleId || null, ok, result: scanResult });
  }
});
