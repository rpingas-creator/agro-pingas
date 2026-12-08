// Agro-Pingas · notificações no telemóvel (Web Push), mesmo com a app fechada. v1
// De hora a hora (GitHub Actions): resumo das 8h, folhas de amanhã às 20h, relógio esquecido.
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
function morning(s: S) {
  const L = lis(), c = C(s), t = L.date;
  const open = s.jobs.filter((j: S) => !c.isDone(j)), late = open.filter((j: S) => j.date && j.date < t).length, today = open.filter((j: S) => j.date === t);
  const w = (L.wd + 6) % 7, a = addDays(t, -w), wm = s.entries.filter((e: S) => e.date >= a && e.date <= t).reduce((x: number, e: S) => x + e.mins, 0);
  let due = 0; s.jobs.forEach((j: S) => { if (c.isDone(j) && !c.own(j.client)) due += c.falta(j); });
  const parts = [today.length ? `Hoje: ${today.map((j: S) => c.svcName(j) + " — " + (j.client || "?")).slice(0, 2).join("; ")}${today.length > 2 ? " (+" + (today.length - 2) + ")" : ""}` : "Sem folhas marcadas para hoje", late ? `${late} ${late === 1 ? "folha atrasada" : "folhas atrasadas"}` : "", wm ? `semana: ${hm(wm)}` : "", due > 0.005 ? `por receber: ${eur(due)}` : ""].filter(Boolean);
  return { title: "Bom dia! ☀️", body: parts.join(" · "), tag: "manha" };
}
function tomorrow(s: S) {
  const c = C(s), tm = addDays(lis().date, 1);
  const js = s.jobs.filter((j: S) => !c.isDone(j) && j.date === tm);
  if (!js.length) return null;
  const ts = (j: S) => (j.terrains || []).map(c.terr).filter(Boolean).map((x: S) => x.name)[0];
  return { title: `Amanhã: ${js.length} ${js.length === 1 ? "trabalho" : "trabalhos"} 🚜`, body: js.slice(0, 3).map((j: S) => `${c.svcName(j)} — ${j.client || "?"}${ts(j) ? " (" + ts(j) + ")" : ""}`).join(" · ") + (js.length > 3 ? ` (+${js.length - 3})` : ""), tag: "amanha" };
}

// ---------- chaves e subscrições ----------
async function userOf(req: Request) { const t = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, ""); const { data } = await db.auth.getUser(t); return data?.user?.id || null; }
async function getDoc(user: string, key: string) { const { data } = await db.from("agro_docs").select("data").eq("user_id", user).eq("key", key).maybeSingle(); return data?.data ?? null; }
async function putDoc(user: string, key: string, d: unknown) { await db.from("agro_docs").upsert({ user_id: user, key, data: d, updated_at: new Date().toISOString() }); }
async function vapidOf(user: string): Promise<Vapid> { let v = await getDoc(user, "push-keys") as Vapid | null; if (!v) { v = await newVapid("https://rpingas-creator.github.io/agro-pingas/"); await putDoc(user, "push-keys", v); } return v; }
async function pushAll(user: string, P: S, data: S) {
  const v = await vapidOf(user); let ok = 0; const keep: Sub[] = [];
  for (const sub of (P.subs || []) as Sub[]) { try { const st = await sendPush(sub, v, data); if (st === 404 || st === 410) continue; if (st < 300) ok++; keep.push(sub); } catch (_) { keep.push(sub); } }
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
      if (pr.manha !== false && L.h >= 8 && L.h < 12 && P.morning !== L.date) { n += await pushAll(row.user_id, P, morning(s)); P.morning = L.date; ch = true; }
      if (pr.amanha !== false && L.h >= 20 && P.eve !== L.date) { const t = tomorrow(s); if (t) n += await pushAll(row.user_id, P, t); P.eve = L.date; ch = true; }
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
      if (!P.morning) P.morning = lis().date; if (!P.eve && lis().h >= 20) P.eve = lis().date;
      await putDoc(user, "push", P); return J({ ok: true, devices: P.subs.length });
    }
    if (url.searchParams.has("unsubscribe")) { P.subs = (P.subs || []).filter((x: Sub) => x.endpoint !== b.endpoint); await putDoc(user, "push", P); return J({ ok: true }); }
    if (url.searchParams.has("test")) { const n = await pushAll(user, P, { title: "Agro-Pingas 🔔", body: "As notificações estão a funcionar.", tag: "teste" }); await putDoc(user, "push", P); return J({ ok: n > 0, sent: n }); }
    if (url.searchParams.has("prefs")) return J({ prefs: P.prefs || {}, devices: (P.subs || []).length });
    return J({ error: "?" }, 400);
  } catch (e) { console.error(e); return J({ error: String(e) }, 500); }
});
