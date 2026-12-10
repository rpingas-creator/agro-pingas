// Agro-Pingas · vegetação por satélite (Sentinel-2 NDVI, Copernicus Data Space — grátis dentro da quota).
// ?stats → NDVI médio por data (sem nuvens) · ?image → imagem NDVI colorida recortada pelo terreno.
import { createClient } from "npm:@supabase/supabase-js@2";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
let CID = Deno.env.get("CDSE_CLIENT_ID") ?? "", CSEC = Deno.env.get("CDSE_CLIENT_SECRET") ?? "";
// as chaves podem estar guardadas na tabela privada agro_config (só o servidor a lê)
async function creds() { if (CID && CSEC) return; const { data } = await db.from("agro_config").select("k,v").in("k", ["CDSE_CLIENT_ID", "CDSE_CLIENT_SECRET"]); for (const r of data ?? []) { if (r.k === "CDSE_CLIENT_ID") CID = r.v; if (r.k === "CDSE_CLIENT_SECRET") CSEC = r.v; } }
const SH = "https://sh.dataspace.copernicus.eu/api/v1";
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const J = (d: unknown, st = 200) => Response.json(d, { status: st, headers: CORS });

let tok = "", tokExp = 0;
async function token() {
  if (tok && Date.now() < tokExp - 60000) return tok;
  const r = await fetch("https://identity.dataspace.copernicus.eu/auth/realms/CDSE/protocol/openid-connect/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "client_credentials", client_id: CID, client_secret: CSEC }) });
  if (!r.ok) throw new Error("Copernicus: login falhou (" + r.status + "). Confirma o CDSE_CLIENT_ID e o CDSE_CLIENT_SECRET.");
  const j = await r.json(); tok = j.access_token; tokExp = Date.now() + (j.expires_in || 600) * 1000; return tok;
}
const CLOUD = "[3,8,9,10,11]"; // sombra, nuvens, cirros, neve (SCL)
const EV_STATS = `//VERSION=3
function setup(){return{input:[{bands:["B04","B08","SCL","dataMask"]}],output:[{id:"ndvi",bands:1,sampleType:"FLOAT32"},{id:"dataMask",bands:1}]}}
function evaluatePixel(s){const n=(s.B08-s.B04)/(s.B08+s.B04+1e-6);const ok=s.dataMask&&${CLOUD}.indexOf(s.SCL)<0;return{ndvi:[n],dataMask:[ok?1:0]}}`;
const EV_IMG = `//VERSION=3
function setup(){return{input:["B04","B08","SCL","dataMask"],output:{bands:4}}}
const viz=new ColorRampVisualizer([[-0.1,0xa50026],[0.1,0xd73027],[0.2,0xf46d43],[0.3,0xfdae61],[0.4,0xfee08b],[0.5,0xd9ef8b],[0.6,0xa6d96a],[0.7,0x66bd63],[0.8,0x1a9850],[0.9,0x006837]]);
function evaluatePixel(s){const n=(s.B08-s.B04)/(s.B08+s.B04+1e-6);const ok=s.dataMask&&${CLOUD}.indexOf(s.SCL)<0;const c=viz.process(n);return[c[0],c[1],c[2],ok?1:0]}`;
const geom = (ring: number[][]) => ({ geometry: { type: "Polygon", coordinates: [ring] }, properties: { crs: "http://www.opengis.net/def/crs/OGC/1.3/CRS84" } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    await creds();
    if (new URL(req.url).searchParams.has("ping")) { try { await token(); return J({ ok: true }); } catch (e) { return J({ ok: false, error: String((e as Error).message) }); } }
    const t = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    const { data: u } = await db.auth.getUser(t); if (!u?.user) return J({ error: "sem sessão" }, 401);
    if (!CID || !CSEC) return J({ error: "Falta configurar o Copernicus (CDSE_CLIENT_ID / CDSE_CLIENT_SECRET)." }, 503);
    const url = new URL(req.url), b = await req.json();
    const ring: number[][] = (b.coords || []).map((p: number[]) => [+p[0], +p[1]]);
    if (ring.length < 4) return J({ error: "terreno sem contorno" }, 400);
    const xs = ring.map((p) => p[0]), ys = ring.map((p) => p[1]);
    if (url.searchParams.has("stats")) {
      const to = b.to || new Date().toISOString().slice(0, 10), from = b.from || new Date(Date.now() - 120 * 864e5).toISOString().slice(0, 10);
      const r = await fetch(SH + "/statistics", { method: "POST", headers: { "content-type": "application/json", Authorization: "Bearer " + await token() }, body: JSON.stringify({
        input: { bounds: geom(ring), data: [{ type: "sentinel-2-l2a", dataFilter: { mosaickingOrder: "leastCC" } }] },
        aggregation: { timeRange: { from: from + "T00:00:00Z", to: to + "T23:59:59Z" }, aggregationInterval: { of: "P1D" }, evalscript: EV_STATS, resx: 0.0001, resy: 0.0001 },
      }) });
      if (!r.ok) return J({ error: "Copernicus " + r.status + ": " + (await r.text()).slice(0, 200) }, 502);
      const d = await r.json();
      const out = (d.data || []).map((x: any) => { const st = x.outputs?.ndvi?.bands?.B0?.stats || {}; const n = st.sampleCount || 0, nd = st.noDataCount || 0; return { date: String(x.interval?.from || "").slice(0, 10), mean: st.mean, min: st.min, max: st.max, valid: n ? (n - nd) / n : 0 }; })
        .filter((x: any) => typeof x.mean === "number" && isFinite(x.mean) && x.valid >= 0.6);
      return J({ series: out });
    }
    if (url.searchParams.has("image")) {
      const date = String(b.date || new Date().toISOString().slice(0, 10));
      const midLat = (Math.min(...ys) + Math.max(...ys)) / 2, wm = (Math.max(...xs) - Math.min(...xs)) * 111320 * Math.cos(midLat * Math.PI / 180), hm = (Math.max(...ys) - Math.min(...ys)) * 110540;
      const sc = Math.min(4, 600 / Math.max(wm / 10, hm / 10, 1)), W = Math.max(16, Math.round(wm / 10 * sc)), H = Math.max(16, Math.round(hm / 10 * sc));
      const r = await fetch(SH + "/process", { method: "POST", headers: { "content-type": "application/json", Accept: "image/png", Authorization: "Bearer " + await token() }, body: JSON.stringify({
        input: { bounds: geom(ring), data: [{ type: "sentinel-2-l2a", dataFilter: { timeRange: { from: date + "T00:00:00Z", to: date + "T23:59:59Z" }, mosaickingOrder: "leastCC" }, processing: { upsampling: "BILINEAR" } }] },
        output: { width: W, height: H, responses: [{ identifier: "default", format: { type: "image/png" } }] }, evalscript: EV_IMG,
      }) });
      if (!r.ok) return J({ error: "Copernicus " + r.status + ": " + (await r.text()).slice(0, 200) }, 502);
      return new Response(await r.arrayBuffer(), { headers: { ...CORS, "content-type": "image/png", "x-bbox": [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)].join(","), "Access-Control-Expose-Headers": "x-bbox" } });
    }
    return J({ error: "?" }, 400);
  } catch (e) { return J({ error: String((e as Error).message || e) }, 500); }
});
