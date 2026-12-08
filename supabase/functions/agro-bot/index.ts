// Agro-Pingas · assistente no Telegram (v1)
// Recebe as mensagens do bot (webhook), responde a perguntas, inicia/para o relógio,
// manda o resumo da manhã e avisos (chamado de hora a hora pelo cron e pela app).
import { createClient } from "npm:@supabase/supabase-js@2";

const TG = Deno.env.get("TELEGRAM_TOKEN") ?? "";
const SB_URL = Deno.env.get("SUPABASE_URL")!;
const db = createClient(SB_URL, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const FN_URL = SB_URL + "/functions/v1/agro-bot";
const TZ = "Europe/Lisbon";
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type", "Access-Control-Allow-Methods": "GET, POST, OPTIONS" };

// ---------- utilidades ----------
async function hookSecret() {
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("agro-pingas:" + TG));
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 48);
}
async function tg(method: string, body: unknown) {
  const r = await fetch(`https://api.telegram.org/bot${TG}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return r.json();
}
const KB = { keyboard: [[{ text: "📋 Resumo" }, { text: "🗂 Folhas" }, { text: "💶 Quem me deve" }], [{ text: "▶️ Começar" }, { text: "⏹ Parar" }, { text: "⏱ Horas" }]], resize_keyboard: true, is_persistent: true };
const send = (chat: number | string, text: string, extra: Record<string, unknown> = {}) => tg("sendMessage", { chat_id: chat, text, parse_mode: "HTML", disable_web_page_preview: true, reply_markup: KB, ...extra });
const esc = (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const norm = (s: unknown) => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
const nf = (n: number, d = 2) => (Math.round(n * 10 ** d) / 10 ** d).toLocaleString("pt-PT", { maximumFractionDigits: d });
const eur = (n: number) => n.toLocaleString("pt-PT", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " €";
const hm = (m: number) => { m = Math.round(m); const h = Math.floor(m / 60), r = m % 60; return h ? h + "h" + String(r).padStart(2, "0") : r + " min"; };
const MN = ["jan", "fev", "mar", "abr", "mai", "jun", "jul", "ago", "set", "out", "nov", "dez"];
const DN = ["Domingo", "Segunda", "Terça", "Quarta", "Quinta", "Sexta", "Sábado"];
function lis(t = Date.now()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", weekday: "short" }).formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, h: +p.hour, mi: +p.minute, clk: `${p.hour}:${p.minute}`, wd: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(p.weekday) };
}
const addDays = (iso: string, n: number) => { const d = new Date(iso + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const fdate = (iso: string) => { const d = new Date(iso + "T12:00:00Z"); return d.getUTCDate() + " " + MN[d.getUTCMonth()]; };
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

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
async function saveMain(user: string, main: S) {
  main.updatedAt = Date.now();
  await db.from("agro_docs").upsert({ user_id: user, key: "timesheet", data: main, updated_at: new Date().toISOString() });
}
async function addEntry(user: string, main: S, ent: S) {
  const k = ent.date.slice(0, 7);
  const { data } = await db.from("agro_docs").select("data").eq("user_id", user).eq("key", "e-" + k).maybeSingle();
  const entries = Array.isArray(data?.data?.entries) ? data!.data.entries : [];
  entries.push(ent);
  await db.from("agro_docs").upsert({ user_id: user, key: "e-" + k, data: { entries }, updated_at: new Date().toISOString() });
  main.months = [...new Set([...(main.months || []), k])].sort();
}
// cálculos iguais aos da app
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

// ---------- respostas ----------
function period(q: string) {
  const t = lis().date;
  if (/\bontem\b/.test(q)) { const y = addDays(t, -1); return { a: y, b: y, lbl: "ontem" }; }
  if (/semana passada/.test(q)) { const w = (lis().wd + 6) % 7, a = addDays(t, -w - 7); return { a, b: addDays(a, 6), lbl: "na semana passada" }; }
  if (/semana/.test(q)) { const w = (lis().wd + 6) % 7; return { a: addDays(t, -w), b: t, lbl: "esta semana" }; }
  if (/mes passado/.test(q)) { const d = new Date(t.slice(0, 7) + "-01T12:00:00Z"); d.setUTCMonth(d.getUTCMonth() - 1); const a = d.toISOString().slice(0, 7) + "-01"; return { a, b: addDays(t.slice(0, 7) + "-01", -1), lbl: "no mês passado" }; }
  if (/\bmes\b/.test(q)) return { a: t.slice(0, 7) + "-01", b: t, lbl: "este mês" };
  if (/\bano\b/.test(q)) return { a: t.slice(0, 4) + "-01-01", b: t, lbl: "este ano" };
  if (/campanha/.test(q)) { const y = +t.slice(0, 4), m = +t.slice(5, 7), ys = m >= 8 ? y : y - 1; return { a: ys + "-08-01", b: t, lbl: "nesta campanha" }; }
  return { a: t, b: t, lbl: "hoje" };
}
function hoursTxt(s: S, q: string) {
  const c = C(s), p = period(q);
  const es = s.entries.filter((e: S) => e.date >= p.a && e.date <= p.b);
  const mins = es.reduce((a: number, e: S) => a + e.mins, 0), v = es.reduce((a: number, e: S) => a + c.val(e), 0);
  const ha = es.reduce((a: number, e: S) => a + (+e.ha || 0), 0);
  const by: S = {}; es.forEach((e: S) => { const n = c.proj(e.project).name || "Sem serviço"; by[n] = (by[n] || 0) + e.mins; });
  const det = Object.entries(by).sort((a: any, b: any) => b[1] - a[1]).map(([n, m]) => `• ${esc(n)}: ${hm(m as number)}`).join("\n");
  return `⏱ <b>${hm(mins)}</b> ${p.lbl}${v ? " · " + eur(v) + " em horas" : ""}${ha ? " · " + nf(ha) + " ha" : ""}${det ? "\n" + det : ""}`;
}
function billTxt(s: S, q: string) {
  const c = C(s), p = period(q);
  const es = s.entries.filter((e: S) => e.date >= p.a && e.date <= p.b), vh = es.reduce((a: number, e: S) => a + c.val(e), 0);
  const js = s.jobs.filter((j: S) => c.isDone(j) && j.date && j.date >= p.a && j.date <= p.b), vj = js.reduce((a: number, j: S) => a + c.jobVal(j), 0);
  return `💶 ${p.lbl[0].toUpperCase() + p.lbl.slice(1)}:\n• Trabalhos concluídos: <b>${eur(vj)}</b> (${js.length})\n• Valor das horas registadas: ${eur(vh)}`;
}
function dueTxt(s: S, who?: string) {
  const c = C(s); const by: S = {};
  s.jobs.forEach((j: S) => { if (!c.isDone(j) || c.own(j.client)) return; const f = c.falta(j); if (f <= 0.005) return; by[j.client] = (by[j.client] || 0) + f; });
  if (who) { const k = Object.keys(by).find((n) => norm(n).includes(who) || who.includes(norm(n))); return k ? `💶 ${esc(k)} deve-te <b>${eur(by[k])}</b>.` : "Esse cliente não te deve nada (ou não o encontrei)."; }
  const L = Object.entries(by).sort((a: any, b: any) => b[1] - a[1]);
  if (!L.length) return "💶 Ninguém te deve nada. 👍";
  const tot = L.reduce((a, x: any) => a + x[1], 0);
  return `💶 Por receber: <b>${eur(tot)}</b>\n` + L.slice(0, 15).map(([n, v]: any) => `• ${esc(n || "Sem proprietário")}: ${eur(v)}`).join("\n");
}
function folhasTxt(s: S, only?: "hoje" | "amanha") {
  const c = C(s), t = lis().date, tm = addDays(t, 1);
  const open = s.jobs.filter((j: S) => !c.isDone(j));
  const line = (j: S) => { const ts = (j.terrains || []).map(c.terr).filter(Boolean).map((x: S) => x.name); return `• ${esc(j.client || "Sem proprietário")} — ${esc(c.svcName(j))}${ts.length ? " · " + esc(ts.join(", ")) : j.local ? " · " + esc(j.local) : ""}`; };
  const G: [string, (j: S) => boolean][] = [["⚠️ Atrasadas", (j) => j.date && j.date < t], ["📅 Hoje", (j) => j.date === t], ["Amanhã", (j) => j.date === tm], ["Mais tarde", (j) => j.date > tm], ["Sem data", (j) => !j.date]];
  const sel = only === "hoje" ? G.slice(0, 2) : only === "amanha" ? [G[2]] : G;
  const out = sel.map(([n, f]) => { const xs = open.filter(f); return xs.length ? `<b>${n}</b> (${xs.length})\n` + xs.slice(0, 12).map(line).join("\n") : ""; }).filter(Boolean).join("\n\n");
  return out || (only ? "Nada marcado." : "🗂 Não tens folhas de obra por fazer.");
}
function runTxt(s: S) {
  const r = s.running; if (!r) return "⏹ O relógio está parado.";
  const c = C(s), m = (Date.now() - r.t0) / 60000;
  return `▶️ Relógio a contar há <b>${hm(m)}</b> (desde ${lis(r.t0).clk})${r.project ? " · " + esc(c.proj(r.project).name) : ""}${r.client ? " · " + esc(r.client) : ""}${r.gps ? " · GPS ligado" : ""}`;
}
function resumo(s: S, nome?: string) {
  const L = lis(), c = C(s), h = L.h;
  const ola = (h < 13 ? "Bom dia" : h < 20 ? "Boa tarde" : "Boa noite") + (nome ? ", " + esc(nome) : "") + "!";
  const w = (L.wd + 6) % 7, a = addDays(L.date, -w);
  const wk = s.entries.filter((e: S) => e.date >= a && e.date <= L.date), wm = wk.reduce((x: number, e: S) => x + e.mins, 0), wv = wk.reduce((x: number, e: S) => x + c.val(e), 0);
  const td = s.entries.filter((e: S) => e.date === L.date).reduce((x: number, e: S) => x + e.mins, 0);
  let due = 0; s.jobs.forEach((j: S) => { if (c.isDone(j) && !c.own(j.client)) due += c.falta(j); });
  const fl = folhasTxt(s, "hoje");
  return `${ola} ${DN[(L.wd + 7) % 7]}, ${fdate(L.date)}.\n\n${runTxt(s)}\n⏱ Hoje: ${hm(td)} · Esta semana: <b>${hm(wm)}</b>${wv ? " (" + eur(wv) + ")" : ""}\n💶 Por receber: ${eur(due)}\n\n<b>Para hoje</b>\n${fl}`;
}
function fardosTxt(s: S) {
  const c = C(s), t = lis().date, y = +t.slice(0, 4), m = +t.slice(5, 7), ys = m >= 8 ? y : y - 1, a = ys + "-08-01";
  const names = ["enfardacao", "enfardar e carregar", "enfardar"];
  const js = s.jobs.filter((j: S) => names.includes(norm(c.svcName(j))) && (j.date || "") >= a);
  const n = js.reduce((x: number, j: S) => x + (+j.qty || 0), 0);
  return `🌾 Fardos nesta campanha (desde 1 ago ${ys}): <b>${nf(n, 0)}</b> em ${js.length} trabalhos.`;
}
const HELP = `Sou o assistente da Agro-Pingas. Podes escrever (ou ditar com o microfone do teclado):
• <b>resumo</b> — o teu dia
• <b>horas</b> hoje / ontem / esta semana / este mês
• <b>quanto faturei</b> este mês / este ano
• <b>quem me deve</b> · <b>quanto deve o João</b>
• <b>o João pagou 350€ com desconto de 10€</b>
• <b>folhas</b> · <b>o que tenho amanhã</b>
• <b>começa grade no Toi Ramalho</b> · <b>pára</b>
• <b>qual a largura do escarificador</b> · <b>preço da grade</b>\n• <b>a largura do escarificador é 3 m</b>\n• <b>estado</b> do relógio · <b>fardos</b>
• <b>chama-me Rui</b>
Todas as manhãs às 8h mando-te o resumo do dia.`;

// encontrar serviço / cliente / terreno / folha no texto
function bestMatch<T>(q: string, items: T[], name: (x: T) => string): T | null {
  let best: T | null = null, bl = 0;
  for (const x of items) { const n = norm(name(x)); if (n.length < 3) continue; if ((" " + q + " ").includes(" " + n + " ") && n.length > bl) { best = x; bl = n.length; } }
  if (best) return best;
  for (const x of items) { const ws = norm(name(x)).split(" ").filter((w) => w.length >= 4); if (ws.length && ws.every((w) => q.includes(w)) && ws.join(" ").length > bl) { best = x; bl = ws.join(" ").length; } }
  return best;
}
async function startClock(user: string, chat: number, main: S, s: S, q: string, jobId?: string) {
  if (s.running) return send(chat, "O relógio já está a contar.\n" + runTxt(s) + "\nEscreve <b>pára</b> para parar.");
  const c = C(s); const open = s.jobs.filter((j: S) => !c.isDone(j));
  let job: S | undefined = jobId ? s.jobs.find((j: S) => j.id === jobId) : undefined;
  const p = bestMatch(q, s.projects, (x: S) => x.name) as S | null;
  const cl = bestMatch(q, s.clients, (x: S) => x.name) as S | null;
  const te = bestMatch(q, s.terrains, (x: S) => x.name) as S | null;
  if (!job) { const cands = open.filter((j: S) => (te && (j.terrains || []).includes(te.id)) || (cl && j.client === cl.name)).filter((j: S) => !p || j.service === p.id || norm(j.tipo) === norm(p.name)); if (cands.length === 1) job = cands[0]; }
  if (!job && !p && !cl && !te) {
    const list = open.slice().sort((a: S, b: S) => String(a.date || "9").localeCompare(String(b.date || "9"))).slice(0, 10);
    const kb = list.map((j: S) => { const ts = (j.terrains || []).map(c.terr).filter(Boolean).map((x: S) => x.name); return [{ text: `${j.client || "—"} · ${c.svcName(j)}${ts.length ? " · " + ts[0] : ""}${j.date ? " · " + fdate(j.date) : ""}`.slice(0, 64), callback_data: "start:" + j.id }]; });
    kb.push([{ text: "Sem folha (só o relógio)", callback_data: "start:-" }]);
    return send(chat, "Em que trabalho vais começar?", { reply_markup: { inline_keyboard: kb } });
  }
  const cli = job ? job.client : te && te.client && (!cl || norm(cl.name) === norm(te.name)) ? te.client : cl ? cl.name : "";
  const r: S = { t0: Date.now(), client: cli, project: p ? p.id : job ? job.service || "" : "", desc: job && job.local ? job.local : te ? te.name : "", gps: false };
  if (job) r.job = job.id;
  main.running = r; await saveMain(user, main);
  return send(chat, `▶️ Relógio iniciado às ${lis(r.t0).clk}${r.project ? " · " + esc(c.proj(r.project).name) : ""}${r.client ? " · " + esc(r.client) : ""}${job ? "\n🗂 Folha: " + esc(c.svcName(job)) : ""}\n\nPara medir com GPS, abre a app e liga o GPS no relógio.`);
}
async function stopClock(user: string, chat: number, main: S, s: S) {
  const r = main.running; if (!r) return send(chat, "⏹ O relógio já estava parado.");
  const now = Date.now(), m = (now - r.t0) / 60000, c = C(s);
  main.running = null;
  if (m < 1) { await saveMain(user, main); return send(chat, "Parei o relógio. Menos de 1 minuto — não registei."); }
  const L0 = lis(r.t0), L1 = lis(now);
  const ent: S = { id: uid(), date: L0.date, start: L0.clk, end: L1.clk, pause: 0, mins: Math.round(m), project: r.project || "", client: r.client || "", desc: r.desc || "" };
  if (r.job) { ent.job = r.job; const jb = s.jobs.find((x: S) => x.id === r.job); if (jb?.terrains?.length) ent.terrains = jb.terrains.slice(); }
  if (r.trk && r.trk.length > 1) ent.note = "Percurso GPS: para o guardar com hectares, pára o relógio na app.";
  await addEntry(user, main, ent); await saveMain(user, main);
  const v = c.val(ent);
  return send(chat, `⏹ Registado: <b>${hm(ent.mins)}</b> (${ent.start}–${ent.end})${ent.project ? " · " + esc(c.proj(ent.project).name) : ""}${ent.client ? " · " + esc(ent.client) : ""}${v ? " · " + eur(v) : ""}`);
}

// ---------- pagamentos: "o Toi Ramalho pagou 350€ com desconto de 10€" ----------
const money = (t: string) => +t.replace(/\./g, "").replace(",", ".");
function parsePay(text: string) {
  const t = text.toLowerCase();
  const dm = t.match(/desconto(?: de)?\s*(\d+(?:[.,]\d+)?)\s*(%|€|eur|euros)?/);
  const rest = dm ? t.replace(dm[0], " ") : t;
  const am = rest.match(/(\d+(?:[.,]\d+)?)\s*(€|eur|euros)/) || rest.match(/pag(?:ou|aram|ou-me|ou me)\s+(\d+(?:[.,]\d+)?)/);
  return { amount: am ? money(am[1]) : null as number | null, dsc: dm ? money(dm[1]) : 0, dscT: dm && dm[2] === "%" ? "%" : "€" };
}
function payPlan(s: S, client: string, amount: number | null, dsc: number, dscT: string) {
  const c = C(s);
  const js = s.jobs.filter((j: S) => j.client === client && c.isDone(j) && c.falta(j) > 0.005).sort((a: S, b: S) => String(a.date || "").localeCompare(String(b.date || "")));
  const due = js.reduce((a: number, j: S) => a + c.falta(j), 0);
  return { js, due };
}
function applyPay(main: S, s: S, client: string, amount: number | null, dsc: number, dscT: string) {
  const c = C(s); const { js } = payPlan(s, client, amount, dsc, dscT);
  const byId = (id: string) => main.jobs.find((x: S) => x.id === id);
  if (dsc > 0 && js.length) { // desconto no trabalho mais recente por pagar
    const j = byId(js[js.length - 1].id);
    if (!+j.dsc) { j.dsc = dsc; j.dscT = dscT; } else if ((j.dscT || "€") === dscT) j.dsc = +j.dsc + dsc; else { j.dsc = dsc; j.dscT = dscT; }
  }
  const s2 = { ...s, jobs: main.jobs }; const c2 = C(s2);
  let left = amount == null ? Infinity : amount, paidTot = 0;
  for (const o of js) { const j = byId(o.id); const f = c2.falta(j); if (left <= 0.005 || f <= 0.005) continue;
    const x = Math.min(left, f); left -= x; paidTot += x;
    if (x >= f - 0.005) { j.pago = true; } else { j.paid = Math.round(((+j.paid || 0) + x) * 100) / 100; } }
  const still = main.jobs.filter((j: S) => j.client === client && c2.isDone(j)).reduce((a: number, j: S) => a + c2.falta(j), 0);
  return { paidTot, still, extra: left !== Infinity && left > 0.005 ? left : 0 };
}

// ---------- serviços: largura, preço, GPS, rendimento ----------
const UL: Record<string, string> = { hora: "hora", ha: "ha", fardo: "fardo", m: "metro", un: "unidade" };
function svcInfo(s: S, p: S) {
  const es = s.entries.filter((e: S) => e.project === p.id && +e.ha > 0 && e.mins > 0);
  const ha = es.reduce((a: number, e: S) => a + +e.ha, 0), mins = es.reduce((a: number, e: S) => a + e.mins, 0);
  const mode = p.gpsMode === "area" ? "mede a área (ha)" : p.gpsMode === "dist" ? "mede o trajeto (metros)" : "não usa GPS";
  return `🚜 <b>${esc(p.name)}</b>\n• Preço: ${+p.rate ? eur(+p.rate) + " por " + (UL[p.unit] || "hora") : "sem preço definido"}\n• GPS: ${mode}${p.gpsMode === "area" ? "\n• Largura de trabalho: " + (+p.width ? nf(+p.width) + " m" : "não definida") : ""}${ha ? "\n• Rendimento real: " + nf(ha / (mins / 60)) + " ha/h (" + nf(ha) + " ha em " + hm(mins) + ")" : ""}`;
}

// ---------- ligação conta ↔ Telegram ----------
async function userOfChat(chat: number): Promise<{ user: string; link: S } | null> {
  const { data } = await db.from("agro_docs").select("user_id,data").eq("key", "tg").eq("data->>chat", String(chat)).maybeSingle();
  return data ? { user: data.user_id, link: data.data } : null;
}
async function saveLink(user: string, link: S) { await db.from("agro_docs").upsert({ user_id: user, key: "tg", data: link, updated_at: new Date().toISOString() }); }

async function onMessage(msg: S) {
  const chat = msg.chat.id, text = String(msg.text ?? "").trim();
  if (/^\/start\b/.test(text)) {
    const code = text.split(/\s+/)[1] || "";
    if (!/^[0-9a-f-]{36}$/.test(code)) {
      const u = await userOfChat(chat);
      return send(chat, u ? "Já estás ligado. " + HELP : "Olá! Para me ligares à tua conta, abre a app Agro-Pingas → Definições → <b>Assistente no Telegram</b> → <b>Ligar</b>.");
    }
    const { data: ex } = await db.from("agro_docs").select("data").eq("user_id", code).eq("key", "tg").maybeSingle();
    if (ex?.data?.chat && String(ex.data.chat) !== String(chat)) return send(chat, "Esta conta já está ligada a outro Telegram. Desliga-a primeiro na app.");
    const { data: has } = await db.from("agro_docs").select("key").eq("user_id", code).eq("key", "timesheet").maybeSingle();
    if (!has) return send(chat, "Não encontrei essa conta. Abre a ligação a partir da app.");
    await saveLink(code, { ...(ex?.data || {}), chat, nome: ex?.data?.nome || msg.from?.first_name || "", since: Date.now(), morning: lis().date });
    return send(chat, `Ligado à tua Agro-Pingas! ✅\n\n${HELP}`);
  }
  const u = await userOfChat(chat);
  if (!u) return send(chat, "Ainda não estou ligado à tua conta. Abre a app → Definições → <b>Assistente no Telegram</b> → <b>Ligar</b>.");
  const { user, link } = u;
  const q = norm(text);
  const { S: s, main } = await load(user);
  if (!q) return send(chat, HELP);
  if (/^(\/?ajuda|\/?help|o que sabes|comandos)/.test(q)) return send(chat, HELP);
  if (/^(chama me|o meu nome e|trata me por) /.test(q)) { const n = text.replace(/^.*?(chama-?me|o meu nome é|o meu nome e|trata-?me por)\s+/i, "").trim().slice(0, 30); await saveLink(user, { ...link, nome: n }); return send(chat, `Combinado, ${esc(n)}! 👍`); }
  if (/^\/?(sair|desligar)$/.test(q)) { await db.from("agro_docs").delete().eq("user_id", user).eq("key", "tg"); return send(chat, "Desliguei o Telegram da tua conta. Para voltar, usa o botão Ligar na app.", { reply_markup: { remove_keyboard: true } }); }
  if (q === "para" || q === "parar" || /^(parar|stop|termina|terminar|acabei|desliga o relogio|para o relogio|para relogio)\b/.test(q)) return stopClock(user, chat, main, s);
  if (/\b(comeca|comecar|inicia|iniciar|arranca|arrancar|vou fazer|vou comecar|liga o relogio|start)\b/.test(q) || q === "comecar") return startClock(user, chat, main, s, q);
  { // perguntas e alterações sobre um serviço
    const p = bestMatch(q, s.projects, (x: S) => x.name) as S | null;
    if (p && /(largura|preco|custa|cobro|cobras|tarifa|gps|rendimento|ha por hora|info|qual|quanto)/.test(q) && !/(comeca|inicia|arranca|pagou|deve)/.test(q)) {
      const mw = q.match(/(?:largura|mede|tem)[a-z ]*?(\d+(?:[ ,.]\d+)?)\s*(m|metros)\b/);
      if (mw && !/\?/.test(text) && /(\be de\b|\be \d|\bpassa\b|\bmuda\b|\bmete\b|\bpoe\b|\bdefine\b|\bfica\b|\btem\b|\bmede\b)/.test(q)) {
        const w = +mw[1].replace(/[ ,]/, "."); const mp = main.projects.find((x: S) => x.id === p.id); mp.width = w; if (!mp.gpsMode || mp.gpsMode === "none") mp.gpsMode = "area";
        await saveMain(user, main); return send(chat, `✅ ${esc(p.name)}: largura de trabalho ${nf(w)} m. O GPS passa a contar hectares com esta largura.`);
      }
      return send(chat, svcInfo(s, p));
    }
  }
  if (/\b(pagou|pagaram|ja pagou|recebi do|recebi da|liquidou)\b/.test(q) && !/quem/.test(q)) {
    const c = C(s); const cl = bestMatch(q, s.clients, (x: S) => x.name) as S | null;
    if (!cl) return send(chat, "De que cliente? Escreve por exemplo: <b>o Toi Ramalho pagou 350€ com desconto de 10€</b>.");
    const p = parsePay(text); const { js, due } = payPlan(s, cl.name, p.amount, p.dsc, p.dscT);
    if (!js.length) return send(chat, `${esc(cl.name)} não tem nada por pagar. 👍`);
    const dv = p.dsc ? (p.dscT === "%" ? due * p.dsc / 100 : p.dsc) : 0, after = Math.max(0, due - dv - (p.amount ?? due - dv));
    const idx = s.clients.indexOf(cl);
    const txt = `💶 <b>${esc(cl.name)}</b> deve ${eur(due)} (${js.length} ${js.length === 1 ? "trabalho" : "trabalhos"}).\nVou registar: ${p.amount != null ? "pagamento de <b>" + eur(p.amount) + "</b>" : "pagamento de <b>tudo</b>"}${p.dsc ? " + desconto de <b>" + (p.dscT === "%" ? nf(p.dsc) + "%" : eur(p.dsc)) + "</b>" : ""}.\n${after <= 0.005 ? "Fica tudo pago. ✅" : "Fica a dever " + eur(after) + "."}\n\nConfirmas?`;
    return send(chat, txt, { reply_markup: { inline_keyboard: [[{ text: "✅ Confirmar", callback_data: `pay:${idx}:${p.amount ?? "a"}:${p.dsc}:${p.dscT === "%" ? "p" : "e"}` }, { text: "Cancelar", callback_data: "cancel" }]] } });
  }
  if (/(quem me deve|por receber|dividas|quanto me devem)/.test(q)) return send(chat, dueTxt(s));
  if (/(quanto (me )?deve|o que deve)/.test(q)) { const who = q.replace(/.*deve(m)?( me)?( o| a)?/, "").trim(); return send(chat, dueTxt(s, who)); }
  if (/(fatur|facturei|ganhei|recebi|dinheiro|valor)/.test(q)) return send(chat, billTxt(s, q));
  if (/\bhoras\b|trabalhei/.test(q)) return send(chat, hoursTxt(s, q));
  if (/(amanha)/.test(q)) return send(chat, "<b>Amanhã</b>\n" + folhasTxt(s, "amanha"));
  if (/(folhas|agenda|o que tenho|trabalhos por fazer|pendentes)/.test(q)) return send(chat, folhasTxt(s));
  if (/(estado|relogio|esta a contar|a contar)/.test(q)) return send(chat, runTxt(s));
  if (/fardos/.test(q)) return send(chat, fardosTxt(s));
  if (/(resumo|bom dia|boa tarde|boa noite|ola|hoje|como estou|como vai)/.test(q)) return send(chat, resumo(s, link.nome));
  return send(chat, "Não percebi. 🤔 Experimenta por exemplo: <b>resumo</b>, <b>horas esta semana</b>, <b>quem me deve</b>, <b>começa grade no Toi Ramalho</b> ou <b>pára</b>. Escreve <b>ajuda</b> para ver tudo.");
}
async function onCallback(cb: S) {
  const chat = cb.message?.chat?.id; await tg("answerCallbackQuery", { callback_query_id: cb.id });
  const u = await userOfChat(chat); if (!u) return;
  const { S: s, main } = await load(u.user);
  const d = String(cb.data || "");
  if (d.startsWith("start:")) { const id = d.slice(6); if (id === "-") { if (s.running) return send(chat, runTxt(s)); main.running = { t0: Date.now(), client: "", project: "", desc: "", gps: false }; await saveMain(u.user, main); return send(chat, `▶️ Relógio iniciado às ${lis().clk}. Escolhe o cliente e o serviço na app quando puderes.`); } return startClock(u.user, chat, main, s, "", id); }
  if (d === "cancel") return send(chat, "Cancelado. Não registei nada.");
  if (d.startsWith("pay:")) {
    const [, i, a, ds, t] = d.split(":"); const cl = s.clients[+i]; if (!cl) return send(chat, "Não encontrei o cliente.");
    const r = applyPay(main, s, cl.name, a === "a" ? null : +a, +ds || 0, t === "p" ? "%" : "€");
    await saveMain(u.user, main);
    return send(chat, `✅ Registado: ${esc(cl.name)} pagou ${eur(r.paidTot)}${+ds ? " (com desconto)" : ""}.${r.still > 0.005 ? "\nAinda deve " + eur(r.still) + "." : "\nJá não deve nada."}${r.extra ? "\n⚠️ Sobraram " + eur(r.extra) + " que não correspondem a nenhum trabalho por pagar." : ""}`);
  }
  if (d === "stop") return stopClock(u.user, chat, main, s);
  if (d === "keep") return send(chat, "Ok, o relógio continua a contar. 👍");
}

// ---------- de hora a hora (cron): resumo da manhã e avisos ----------
async function tick() {
  const { data } = await db.from("agro_docs").select("user_id,data").eq("key", "tg");
  const L = lis(); let n = 0;
  for (const row of data ?? []) {
    const link = row.data as S; if (!link?.chat) continue;
    try {
      const { S: s } = await load(row.user_id); let ch = false;
      if (L.h >= 8 && link.morning !== L.date) { await send(link.chat, resumo(s, link.nome)); link.morning = L.date; ch = true; n++; }
      const r = s.running;
      if (r && Date.now() - r.t0 > 10 * 3600e3 && link.warnRun !== r.t0) { await send(link.chat, `⚠️ O relógio está a contar há ${hm((Date.now() - r.t0) / 60000)}. Esqueceste-te de o parar?`, { reply_markup: { inline_keyboard: [[{ text: "⏹ Parar agora", callback_data: "stop" }, { text: "Continua", callback_data: "keep" }]] } }); link.warnRun = r.t0; ch = true; n++; }
      if (ch) await saveLink(row.user_id, link);
    } catch (e) { console.error(e); }
  }
  return n;
}

// ---------- avisos enviados pela app (com o login do utilizador) ----------
async function notify(req: Request) {
  const tok = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  const { data: ud } = await db.auth.getUser(tok); const user = ud?.user?.id; if (!user) return new Response("sem sessão", { status: 401, headers: CORS });
  const { data } = await db.from("agro_docs").select("data").eq("user_id", user).eq("key", "tg").maybeSingle();
  const link = data?.data; if (!link?.chat) return Response.json({ ok: false, linked: false }, { headers: CORS });
  const b = await req.json().catch(() => ({}));
  if (b.test) { await send(link.chat, "🔔 Teste: os avisos da app estão a chegar ao Telegram."); return Response.json({ ok: true }, { headers: CORS }); }
  const extra = b.ask === "stop" ? { reply_markup: { inline_keyboard: [[{ text: "⏹ Parar relógio", callback_data: "stop" }, { text: "Continua", callback_data: "keep" }]] } } : {};
  await send(link.chat, String(b.text || "").slice(0, 1500), extra);
  return Response.json({ ok: true }, { headers: CORS });
}

Deno.serve(async (req) => {
  const url = new URL(req.url);
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    if (url.searchParams.has("info")) { const me = await tg("getMe", {}); return Response.json({ bot: me?.result?.username || null }, { headers: CORS }); }
    if (url.searchParams.has("setup")) {
      const w = await tg("setWebhook", { url: FN_URL, secret_token: await hookSecret(), allowed_updates: ["message", "callback_query"] });
      await tg("setMyCommands", { commands: [{ command: "resumo", description: "O teu dia" }, { command: "folhas", description: "Folhas de obra" }, { command: "horas", description: "Horas de hoje" }, { command: "parar", description: "Parar o relógio" }, { command: "ajuda", description: "O que sei fazer" }] });
      const me = await tg("getMe", {});
      return Response.json({ webhook: w, bot: me?.result?.username }, { headers: CORS });
    }
    if (url.searchParams.has("tick")) return Response.json({ sent: await tick() });
    if (url.searchParams.has("notify")) return await notify(req);
    if (req.headers.get("x-telegram-bot-api-secret-token") !== await hookSecret()) return new Response("forbidden", { status: 403 });
    const up = await req.json();
    if (up.message?.text !== undefined) {
      const m = up.message; const t = String(m.text);
      // botões do teclado
      const map: Record<string, string> = { "📋 Resumo": "resumo", "🗂 Folhas": "folhas", "💶 Quem me deve": "quem me deve", "▶️ Começar": "começar", "⏹ Parar": "parar", "⏱ Horas": "horas hoje", "/resumo": "resumo", "/folhas": "folhas", "/horas": "horas hoje", "/parar": "parar", "/ajuda": "ajuda" };
      if (map[t]) m.text = map[t];
      await onMessage(m);
    } else if (up.message) await send(up.message.chat.id, "Por agora só percebo texto. 🎤 Dica: usa o microfone do teclado para ditar — eu recebo o texto.");
    else if (up.callback_query) await onCallback(up.callback_query);
  } catch (e) { console.error(e); }
  return new Response("ok");
});
