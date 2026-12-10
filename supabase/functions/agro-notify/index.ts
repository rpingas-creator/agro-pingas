// Agro-Pingas · notificações no telemóvel (Web Push), mesmo com a app fechada. v1
// De hora a hora (GitHub Actions): trabalhos de hoje às 8h, resumo do dia às 21h, relógio esquecido.
import { createClient } from "npm:@supabase/supabase-js@2";
import { newVapid, sendPush, type Sub, type Vapid } from "./webpush.ts";

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const db = createClient(SB_URL, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const TZ = "Europe/Lisbon";
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type", "Access-Control-Allow-Methods": "GET, POST, OPTIONS" };
const J = (d: unknown, st = 200) => Response.json(d, { status: st, headers: CORS });
const eur = (n: number) => n.toLocaleString("pt-PT", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " €";
const hm = (m: number) => { m = Math.round(m); const h = Math.floor(m / 60), r = m % 60; return h ? h + "h" + String(r).padStart(2, "0") : r + " min"; };
function lis(t = Date.now()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", weekday: "short" }).formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, h: +p.hour, mi: +p.minute, clk: `${p.hour}:${p.minute}`, wd: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(p.weekday) };
}
const addDays = (iso: string, n: number) => { const d = new Date(iso + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
// ---------- dados (mesmo formato da app) ----------
type S = Record<string, any>;
async function load(user: string): Promise<{ S: S; main: S }> {
  const { data } = await db.from("agro_docs").select("key,data").eq("user_id", user).or("key.eq.timesheet,key.like.e-%");
  const rows = data ?? [];
  const main = (rows.find((r) => r.key === "timesheet")?.data ?? {}) as S;
  let entries: any[] = Array.isArray(main.entries) ? main.entries.slice() : [];
  rows.filter((r) => r.key.startsWith("e-")).forEach((r) => { if (Array.isArray(r.data?.entries)) entries = entries.concat(r.data.entries); });
  const s: S = { ...main, entries };
  for (const k of ["projects", "clients", "jobs", "terrains", "goods"]) if (!Array.isArray(s[k])) s[k] = [];
  return { S: s, main };
}
const C = (s: S) => {
  const proj = (id: string) => s.projects.find((p: S) => p.id === id) || {};
  const own = (n: string) => !!(n && (s.clients.find((c: S) => c.name === n) || {}).own);
  const hourly = (id: string) => (proj(id).unit || "hora") === "hora";
  const val = (e: S) => !own(e.client) && hourly(e.project) ? e.mins / 60 * (+proj(e.project).rate || 0) : 0;
  const itemsVal = (j: S) => (j.items || []).reduce((a: number, i: S) => a + (+i.qty || 0) * (+i.price || 0), 0);
  const entRate = (e: S, j: S) => e.project === j.service && +j.price ? +j.price : +proj(e.project).rate || 0;
  const hrsBreak = (j: S) => { const by: S = {}; s.entries.forEach((e: S) => { if (e.job === j.id && hourly(e.project)) { by[e.project] = by[e.project] || { mins: 0, rate: entRate(e, j) }; by[e.project].mins += e.mins; } }); return by; };
  const workVal = (j: S) => { const b = hrsBreak(j); const ks = Object.keys(b); if (ks.length) return ks.reduce((a, k) => a + b[k].mins / 60 * b[k].rate, 0) + (j.service && !hourly(j.service) ? (+j.qty || 0) * (+j.price || 0) : 0); return (+j.qty || 0) * (+j.price || 0); };
  const grossVal = (j: S) => workVal(j) + (+j.cons || 0) + itemsVal(j);
  const dscVal = (j: S) => { const d = +j.dsc || 0; if (!d) return 0; const g = grossVal(j); return Math.min(g, j.dscT === "%" ? g * d / 100 : d); };
  const jobVal = (j: S) => own(j.client) ? 0 : grossVal(j) - dscVal(j);
  const recv = (j: S) => own(j.client) ? 0 : j.pago ? jobVal(j) : Math.min(+j.paid || 0, jobVal(j));
  const falta = (j: S) => Math.max(0, jobVal(j) - recv(j));
  const isDone = (j: S) => j.estado === "Concluído";
  const svcName = (j: S) => j.tipo || proj(j.service).name || "Trabalho";
  const terr = (id: string) => s.terrains.find((t: S) => t.id === id);
  return { proj, own, hourly, val, jobVal, falta, isDone, svcName, terr };
};

// ---------- conteúdo das notificações ----------
// meteorologia (Open-Meteo) para o sítio do trabalho
const wxIco = (c: number) => c === 0 ? "☀️" : c <= 2 ? "🌤" : c === 3 ? "☁️" : c <= 48 ? "🌫" : c <= 57 ? "🌦" : c <= 67 ? "🌧" : c <= 77 ? "🌨" : c <= 82 ? "🌧" : c <= 86 ? "🌨" : "⛈";
const wxMem: Record<string, any> = {};
async function wxDay(s: S, j: S, date: string) {
  let ll: number[] | null = null;
  for (const id of j.terrains || []) { const t = s.terrains.find((x: S) => x.id === id); if (t?.lat && t?.lng) { ll = [+t.lat, +t.lng]; break; } const r = t?.coords || []; if (r.length) { ll = [r.reduce((a: number, p: number[]) => a + p[1], 0) / r.length, r.reduce((a: number, p: number[]) => a + p[0], 0) / r.length]; break; } }
  if (!ll) { const ts = s.terrains.filter((t: S) => t.lat && t.lng); if (ts.length) ll = [ts.reduce((a: number, t: S) => a + +t.lat, 0) / ts.length, ts.reduce((a: number, t: S) => a + +t.lng, 0) / ts.length]; }
  if (!ll) return "";
  const k = ll[0].toFixed(2) + "," + ll[1].toFixed(2);
  try {
    if (!wxMem[k]) { const r = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${ll[0].toFixed(3)}&longitude=${ll[1].toFixed(3)}&daily=weather_code,precipitation_sum,precipitation_probability_max,wind_speed_10m_max&timezone=Europe%2FLisbon&forecast_days=3`, { signal: AbortSignal.timeout(8000) }); wxMem[k] = (await r.json()).daily; }
    const D = wxMem[k], i = (D?.time || []).indexOf(date); if (i < 0) return "";
    const pp = D.precipitation_probability_max[i] || 0, w = D.wind_speed_10m_max[i] || 0, mm = D.precipitation_sum[i] || 0;
    const bad = (pp >= 60 && mm >= 2) || w >= 40 || D.weather_code[i] >= 95;
    return ` ${bad ? "⚠️" : ""}${wxIco(D.weather_code[i])}${pp >= 30 ? " " + Math.round(pp) + "%" : ""}${w >= 30 ? " 💨" + Math.round(w) : ""}`;
  } catch (_) { return ""; }
}
const tsName = (c: S, j: S) => (j.terrains || []).map(c.terr).filter(Boolean).map((x: S) => x.name)[0];
async function morning(s: S) { // 8h: trabalhos marcados para hoje
  const c = C(s), t = lis().date;
  const open = s.jobs.filter((j: S) => !c.isDone(j)), today = open.filter((j: S) => j.date === t), late = open.filter((j: S) => j.date && j.date < t);
  if (!today.length && !late.length) return null;
  const line = (j: S) => `${c.svcName(j)} — ${j.client || "?"}${tsName(c, j) ? " (" + tsName(c, j) + ")" : ""}`;
  const wx: Record<string, string> = {}; for (const j of today.slice(0, 4)) wx[j.id] = await wxDay(s, j, t);
  const body = [today.length ? today.slice(0, 4).map((j: S) => line(j) + (wx[j.id] || "")).join(" · ") + (today.length > 4 ? ` (+${today.length - 4})` : "") : "Nada marcado para hoje", late.length ? `⚠️ ${late.length} ${late.length === 1 ? "atrasada" : "atrasadas"}: ${late.slice(0, 2).map(line).join(" · ")}` : ""].filter(Boolean).join("\n");
  return { title: today.length ? `Bom dia! Hoje: ${today.length} ${today.length === 1 ? "trabalho" : "trabalhos"} 🚜` : "Bom dia! ☀️", body, tag: "manha" };
}
async function evening(s: S) { // 21h: resumo do dia + o que há amanhã
  const c = C(s), t = lis().date, tm = addDays(t, 1);
  const es = s.entries.filter((e: S) => e.date === t), mins = es.reduce((a: number, e: S) => a + e.mins, 0);
  const v = es.reduce((a: number, e: S) => a + c.val(e), 0), ha = es.reduce((a: number, e: S) => a + (+e.ha || 0), 0);
  const by: S = {}; es.forEach((e: S) => { const n = c.proj(e.project).name || "Sem serviço"; by[n] = (by[n] || 0) + e.mins; });
  const done = s.jobs.filter((j: S) => c.isDone(j) && j.date === t).length;
  const tmj = s.jobs.filter((j: S) => !c.isDone(j) && j.date === tm);
  const parts = [mins ? `Hoje: ${hm(mins)}${Object.keys(by).length > 1 ? " (" + Object.entries(by).sort((a: any, b: any) => b[1] - a[1]).map(([n, m]) => n + " " + hm(m as number)).join(", ") + ")" : " · " + Object.keys(by)[0]}${ha ? " · " + ha.toLocaleString("pt-PT", { maximumFractionDigits: 2 }) + " ha" : ""}${v ? " · " + eur(v) : ""}` : "Hoje não registaste horas.", done ? `${done} ${done === 1 ? "trabalho concluído" : "trabalhos concluídos"}` : "", tmj.length ? `Amanhã: ${(await Promise.all(tmj.slice(0, 3).map(async (j: S) => c.svcName(j) + " — " + (j.client || "?") + await wxDay(s, j, tm)))).join(" · ")}${tmj.length > 3 ? ` (+${tmj.length - 3})` : ""}` : "Amanhã: nada marcado"].filter(Boolean);
  return { title: "Resumo do dia 🌙", body: parts.join("\n"), tag: "noite" };
}

// ---------- chaves e subscrições ----------
async function userOf(req: Request) { const t = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, ""); const { data } = await db.auth.getUser(t); return data?.user?.id || null; }
async function getDoc(user: string, key: string) { const { data } = await db.from("agro_docs").select("data").eq("user_id", user).eq("key", key).maybeSingle(); return data?.data ?? null; }
async function putDoc(user: string, key: string, d: unknown) { await db.from("agro_docs").upsert({ user_id: user, key, data: d, updated_at: new Date().toISOString() }); }
async function vapidOf(user: string): Promise<Vapid> { let v = await getDoc(user, "push-keys") as Vapid | null; if (!v) { v = await newVapid("https://rpingas-creator.github.io/agro-pingas/"); await putDoc(user, "push-keys", v); } return v; }
async function pushAll(user: string, P: S, data: S) {
  const v = await vapidOf(user); let ok = 0; const keep: Sub[] = [];
  const log: unknown[] = [];
  for (const sub of (P.subs || []) as Sub[]) { try { const { status: st, txt } = await sendPush(sub, v, data); log.push({ st, txt, ep: sub.endpoint.slice(8, 30) }); if (st === 404 || st === 410) continue; if (st < 300) ok++; keep.push(sub); } catch (e) { log.push({ err: String(e) }); keep.push(sub); } }
  P.last = { at: new Date().toISOString(), tag: (data as S).tag, log }; console.log(JSON.stringify(P.last));
  if (keep.length !== (P.subs || []).length) P.subs = keep;
  return ok;
}

async function tick() {
  const { data } = await db.from("agro_docs").select("user_id,data").eq("key", "push");
  const L = lis(); let n = 0;
  for (const row of data ?? []) {
    const P = row.data as S, pr = P.prefs || {}; if (!(P.subs || []).length) continue;
    try {
      const { S: s } = await load(row.user_id); let ch = false;
      if (pr.manha !== false && L.h >= 8 && L.h < 12 && P.morning !== L.date) { const m = await morning(s); if (m) n += await pushAll(row.user_id, P, m); P.morning = L.date; ch = true; }
      if (pr.amanha !== false && L.h >= 21 && P.eve !== L.date) { n += await pushAll(row.user_id, P, await evening(s)); P.eve = L.date; ch = true; }
      const r = s.running;
      if (pr.relogio !== false && r && Date.now() - r.t0 > 10 * 3600e3 && P.warnRun !== r.t0) { n += await pushAll(row.user_id, P, { title: "O relógio ainda está a contar ⏱", body: `Já vai em ${hm((Date.now() - r.t0) / 60000)}. Esqueceste-te de o parar?`, tag: "relogio" }); P.warnRun = r.t0; ch = true; }
      if (ch) await putDoc(row.user_id, "push", P);
    } catch (e) { console.error(e); }
  }
  return n;
}

Deno.serve(async (req) => {
  const url = new URL(req.url);
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    if (url.searchParams.has("tick")) return J({ sent: await tick() });
    const user = await userOf(req); if (!user) return J({ error: "sem sessão" }, 401);
    if (url.searchParams.has("vapid")) return J({ key: (await vapidOf(user)).pub });
    const b = await req.json().catch(() => ({})) as S;
    const P = (await getDoc(user, "push") || { subs: [], prefs: {} }) as S;
    if (url.searchParams.has("subscribe")) {
      if (b.sub?.endpoint) { P.subs = (P.subs || []).filter((x: Sub) => x.endpoint !== b.sub.endpoint); P.subs.push(b.sub); }
      if (b.prefs) P.prefs = { ...(P.prefs || {}), ...b.prefs };
      if (!P.morning) P.morning = lis().date; if (!P.eve && lis().h >= 22) P.eve = lis().date;
      await putDoc(user, "push", P); return J({ ok: true, devices: P.subs.length });
    }
    if (url.searchParams.has("unsubscribe")) { P.subs = (P.subs || []).filter((x: Sub) => x.endpoint !== b.endpoint); await putDoc(user, "push", P); return J({ ok: true }); }
    if (url.searchParams.has("test")) { const n = await pushAll(user, P, { title: "Agro-Pingas 🔔", body: "As notificações estão a funcionar.", tag: "teste" }); await putDoc(user, "push", P); return J({ ok: n > 0, sent: n }); }
    if (url.searchParams.has("prefs")) return J({ prefs: P.prefs || {}, devices: (P.subs || []).length });
    return J({ error: "?" }, 400);
  } catch (e) { console.error(e); return J({ error: String(e) }, 500); }
});
