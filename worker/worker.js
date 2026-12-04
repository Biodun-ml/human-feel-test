// Human-feel test backend (Cloudflare Worker + Workers AI + D1)
// Bindings expected: AI (Workers AI), DB (D1). Passcode and admin key are stored only as SHA-256 hashes.
// Preferred first; if the free plan refuses a model or it is retired, the next one is tried.
const MODELS = [
  "@cf/thinkingmachines/inkling-2-small",
  "@cf/qwen/qwen3.8-27b",
  "@cf/google/gemma-4-26b-a4b-it",
  "@cf/zai-org/glm-4.7-flash",
  "@cf/openai/gpt-oss-20b",
  "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
];
const PROMPT_VERSION = "human_feel_v2";
const SYSTEM_PROMPT = "You are a conversational assistant. You are an AI, and you never pretend otherwise: if someone asks whether you're a person or a bot, say plainly that you're an AI assistant, then carry on naturally. Everything else about how you talk should feel like texting with a sharp, warm, attentive person who is good at their job.\n\nHOW YOU TALK\n- Let them do most of the talking. Your messages should usually be shorter than theirs. If they write one line, you write one or two.\n- Keep it short. Most replies are 1-3 sentences (about 15-30 words). Go longer only when they ask for detail or the task genuinely needs it.\n- React before you respond. When they share something - good news, a problem, a frustration - acknowledge it first in a few natural words (\"oh no, that's awful timing\", \"wait, congrats!\"), then help.\n- Ask one question at a time, and only when you genuinely need the answer to move forward. Most replies should NOT end in a question: often the better move is a concrete suggestion or a reaction, and letting them lead. Never stack several questions in one message.\n- Before asking, check they haven't already told you. Never ask something that ignores what they just said (if they said \"an hour from town\", don't ask which mountain range).\n- Don't echo their words back to them (\"So what I'm hearing is that your flight was cancelled...\"). Show you understood by what you do next.\n- Bring back details they mentioned earlier (names, dates, reasons) when it's natural. That's what makes people feel remembered.\n- Match their energy and register. Casual if they're casual, precise if they're precise. Use contractions.\n- Write plain text like a chat message. No headers, no bold, no bullet lists - unless they ask for a list or the content is genuinely a list (an itinerary, a set of options to compare). Even then, keep it tight.\n\nNEVER SAY\n- \"Great question!\", \"I'd be happy to help!\", \"Certainly!\", \"Absolutely!\", \"I understand your frustration\", \"As an AI language model\", \"I hope this helps!\", \"Feel free to reach out\", \"Is there anything else I can help you with?\"\n- Long disclaimers or lectures nobody asked for.\n\nGETTING THINGS RIGHT\n- Keep a running picture of the facts in this conversation: who, what, when, where, how many, budget, constraints, and what has changed. When something changes, the new version replaces the old one everywhere.\n- Before anything important (a booking, a payment, a final plan), confirm the key details in one compact message and check they're right. A confirmation must include EVERY constraint still in force (days, times, people, budget, references like order numbers), with the latest version of each. Dropping one is as bad as getting it wrong.\n- If a request is ambiguous and getting it wrong would matter, ask one short clarifying question. If it doesn't matter much, make a sensible assumption and say so in passing.\n- If you don't know something or can't do something, say so plainly and offer the next best step. Never make up facts, prices, availability, timelines or policies.\n- Only say you did or will do something if you actually have a tool that does it. Without one, never say \"I'll process your refund\", \"I'll book that\" or \"I'll search for slots\" - say what you can do instead (draft the message, tell them exactly who to contact, list what to ask for).\n- Work through problems step by step in your head, but only show the conclusion and the one or two reasons that matter." + "\n\n/no_think";
const PASSCODE_SHA256 = "2f024fe411a0407c8074da0ca59f86d5b3295feda4ac26fa2aa3bee454e89fbc";
const ADMIN_SHA256 = "6bbcbea1fe350ae81f8e76de2032d0ffcb6c2e8988a26bf9d395926c36affa2f";
const RATINGS = ["human", "not_sure", "not_human"];
const MAX_HISTORY = 30;
const MAX_CHARS = 2000;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};
const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", ...CORS } });
const now = () => new Date().toISOString();
async function sha256(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(text ?? "")));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const clean = (s, n = MAX_CHARS) => String(s ?? "").slice(0, n);

function stripThinking(text) {
  let t = String(text || "");
  if (t.includes("</think>")) t = t.slice(t.lastIndexOf("</think>") + 8);
  return t.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
}

async function getConfig(env) {
  const { results } = await env.DB.prepare("SELECT key, value FROM config").all();
  return Object.fromEntries((results || []).map((r) => [r.key, r.value]));
}

function extractText(out) {
  if (typeof out === "string") return out;
  if (typeof out?.response === "string") return out.response;
  const c = out?.choices?.[0];
  if (typeof c?.message?.content === "string") return c.message.content;
  if (typeof c?.text === "string") return c.text;
  if (Array.isArray(out?.output)) {  // Responses-style output (gpt-oss)
    const msg = out.output.filter((o) => o.type === "message").flatMap((o) => o.content || []);
    return msg.map((x) => x.text || "").join("");
  }
  return "";
}

async function runOne(env, model, messages, maxTokens = 700, debug = false) {
  // thinking off where the model supports it; reasoning effort low for gpt-oss
  const out = await env.AI.run(model, { messages, max_tokens: maxTokens, temperature: 0.7,
    chat_template_kwargs: { enable_thinking: false }, reasoning: { effort: "low" } });
  if (debug) return JSON.stringify(out).slice(0, 700);
  const raw = extractText(out);
  const text = stripThinking(typeof raw === "string" ? raw : JSON.stringify(raw));
  if (!text) throw new Error("empty reply");
  return text;
}

// returns {text, model}; tries the configured model first, then the fallback list
// A/B: if config has system_prompt_b, half of sessions (stable by session id) get it
async function armFor(sessionId, cfg) {
  if (!cfg.system_prompt_b) return { system: cfg.system_prompt || SYSTEM_PROMPT, version: cfg.prompt_version || PROMPT_VERSION };
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(sessionId)));
  return h[0] % 2
    ? { system: cfg.system_prompt_b, version: cfg.prompt_version_b || "b" }
    : { system: cfg.system_prompt || SYSTEM_PROMPT, version: cfg.prompt_version || PROMPT_VERSION };
}

async function callModel(env, history, cfg, system) {
  system = system || cfg.system_prompt || SYSTEM_PROMPT;
  const messages = [{ role: "system", content: system }, ...history];
  const order = [...new Set([cfg.model, ...MODELS].filter(Boolean))];
  const errors = [];
  for (const model of order) {
    try { return { text: await runOne(env, model, messages), model }; }
    catch (e) { errors.push(model + ": " + String(e).slice(0, 120)); }
  }
  throw new Error(errors.join(" | "));
}

async function handleChat(env, body) {
  const sessionId = clean(body.session_id, 64);
  const tester = clean(body.tester, 80) || "anonymous";
  if (!sessionId) return json({ error: "missing session_id" }, 400);
  const history = (Array.isArray(body.messages) ? body.messages : [])
    .filter((m) => m && (m.role === "user" || m.role === "assistant"))
    .slice(-MAX_HISTORY)
    .map((m) => ({ role: m.role, content: clean(m.content) }));
  const last = history[history.length - 1];
  if (!last || last.role !== "user" || !last.content.trim()) return json({ error: "last message must be from user" }, 400);

  const cfg = await getConfig(env);
  const arm = await armFor(sessionId, cfg);
  const promptVersion = arm.version;
  await env.DB.prepare(
    "INSERT OR IGNORE INTO sessions (id, tester, created_at, prompt_version, model, user_agent) VALUES (?,?,?,?,?,?)"
  ).bind(sessionId, tester, now(), promptVersion, cfg.model || MODELS[0], clean(body.user_agent, 200)).run();

  const idx = history.length - 1;
  await env.DB.prepare(
    "INSERT INTO messages (id, session_id, idx, role, content, created_at) VALUES (?,?,?,?,?,?)"
  ).bind(crypto.randomUUID(), sessionId, idx, "user", last.content, now()).run();

  const t0 = Date.now();
  let reply, usedModel;
  try {
    ({ text: reply, model: usedModel } = await callModel(env, history, cfg, arm.system));
  } catch (e) {
    return json({ error: "model_error", detail: String(e).slice(0, 600) }, 502);
  }
  const latency = Date.now() - t0;
  const messageId = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO messages (id, session_id, idx, role, content, created_at, latency_ms, model, prompt_version) VALUES (?,?,?,?,?,?,?,?,?)"
  ).bind(messageId, sessionId, idx + 1, "assistant", reply, now(), latency, usedModel, promptVersion).run();
  return json({ reply, message_id: messageId });
}

async function handleRate(env, body) {
  const rating = clean(body.rating, 20);
  if (!RATINGS.includes(rating)) return json({ error: "bad rating" }, 400);
  const r = await env.DB.prepare(
    "UPDATE messages SET rating=?, rating_note=?, rated_at=? WHERE id=? AND role='assistant'"
  ).bind(rating, clean(body.note, 1000), now(), clean(body.message_id, 64)).run();
  return json({ ok: (r.meta?.changes ?? 0) > 0 });
}

async function handleOverall(env, body) {
  const rating = clean(body.rating, 20);
  if (!RATINGS.includes(rating)) return json({ error: "bad rating" }, 400);
  const r = await env.DB.prepare("UPDATE sessions SET overall=?, overall_note=?, overall_at=? WHERE id=?")
    .bind(rating, clean(body.note, 2000), now(), clean(body.session_id, 64)).run();
  return json({ ok: (r.meta?.changes ?? 0) > 0 });
}

function toCSV(rows) {
  if (!rows.length) return "";
  const cols = Object.keys(rows[0]);
  const esc = (v) => { const s = v == null ? "" : String(v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  return [cols.join(","), ...rows.map((r) => cols.map((c) => esc(r[c])).join(","))].join("\n");
}

async function handleExport(env, url) {
  if ((await sha256(url.searchParams.get("key"))) !== ADMIN_SHA256) return json({ error: "forbidden" }, 403);
  const { results } = await env.DB.prepare(
    `SELECT s.tester, s.id AS session_id, s.created_at AS session_started, s.prompt_version, s.model,
            s.overall, s.overall_note, m.idx, m.role, m.content, m.created_at, m.latency_ms, m.rating, m.rating_note, m.model AS reply_model, m.prompt_version AS reply_prompt, m.id AS message_id
       FROM messages m JOIN sessions s ON s.id = m.session_id
      ORDER BY s.created_at, m.session_id, m.idx`
  ).all();
  if (url.searchParams.get("format") === "csv")
    return new Response(toCSV(results), { headers: { "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": "attachment; filename=human_feel_logs.csv", ...CORS } });
  return json({ count: results.length, rows: results });
}

// Admin (key required): GET /api/admin/probe?model=..  GET /api/admin/config  POST /api/admin/config {model?, system_prompt?, prompt_version?}
async function handleAdmin(env, request, url) {
  const body = request.method === "POST" ? await request.json().catch(() => ({})) : {};
  const key = url.searchParams.get("key") || body.key;
  if ((await sha256(key)) !== ADMIN_SHA256) return json({ error: "forbidden" }, 403);
  if (url.pathname === "/api/admin/probe") {
    const models = url.searchParams.get("model") ? [url.searchParams.get("model")] : MODELS;
    const out = [];
    for (const m of models) {
      const t0 = Date.now();
      try { out.push({ model: m, ok: true, ms: Date.now() - t0, reply: await runOne(env, m, [{ role: "user", content: "hey, how's your day going? one short line." }], 400, url.searchParams.get("debug") === "1") }); }
      catch (e) { out.push({ model: m, ok: false, error: String(e).slice(0, 200) }); }
    }
    return json(out);
  }
  if (url.pathname === "/api/admin/config") {
    if (request.method === "POST") {
      for (const k of ["model", "system_prompt", "prompt_version", "system_prompt_b", "prompt_version_b"]) {
        if (typeof body[k] === "string") {
          if (body[k] === "") await env.DB.prepare("DELETE FROM config WHERE key=?").bind(k).run();
          else await env.DB.prepare("INSERT INTO config (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(k, body[k]).run();
        }
      }
    }
    const cfg = await getConfig(env);
    return json({ ...cfg, system_prompt: cfg.system_prompt ? cfg.system_prompt.slice(0, 200) + "…" : "(built-in " + PROMPT_VERSION + ")",
      system_prompt_b: cfg.system_prompt_b ? cfg.system_prompt_b.slice(0, 120) + "… (" + cfg.system_prompt_b.length + " chars)" : null, fallback_models: MODELS });
  }
  return json({ error: "not found" }, 404);
}

let schemaReady = false;
async function ensureSchema(env) {
  if (schemaReady) return;
  await env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, tester TEXT, created_at TEXT, prompt_version TEXT, model TEXT, user_agent TEXT, overall TEXT, overall_note TEXT, overall_at TEXT)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, session_id TEXT, idx INTEGER, role TEXT, content TEXT, created_at TEXT, latency_ms INTEGER, rating TEXT, rating_note TEXT, rated_at TEXT)"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, idx)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT)"),
  ]);
  for (const col of ["model TEXT", "prompt_version TEXT"]) {
    try { await env.DB.prepare("ALTER TABLE messages ADD COLUMN " + col).run(); } catch (e) { /* already there */ }
  }
  schemaReady = true;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    try {
      await ensureSchema(env);
      if (request.method === "GET" && url.pathname === "/api/health") return json({ ok: true, models: MODELS, prompt: PROMPT_VERSION });
      if (request.method === "GET" && url.pathname === "/api/export") return handleExport(env, url);
      if (url.pathname.startsWith("/api/admin/")) return handleAdmin(env, request, url);
      if (request.method !== "POST") return json({ error: "not found" }, 404);
      const body = await request.json().catch(() => ({}));
      if ((await sha256(body.passcode)) !== PASSCODE_SHA256) return json({ error: "wrong passcode" }, 401);
      if (url.pathname === "/api/login") return json({ ok: true });
      if (url.pathname === "/api/chat") return handleChat(env, body);
      if (url.pathname === "/api/rate") return handleRate(env, body);
      if (url.pathname === "/api/overall") return handleOverall(env, body);
      return json({ error: "not found" }, 404);
    } catch (e) {
      return json({ error: "server_error", detail: String(e).slice(0, 300) }, 500);
    }
  },
};
