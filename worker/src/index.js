/**
 * Filtergeist Hosted Studio + Review MCP + Mobile Audio-Triage UI (Cloudflare Worker + D1)
 *
 * Auth:
 *   - Cloudflare Access with Google OAuth (optionally restricted via `env.ALLOWED_EMAILS`,
 *     a comma-separated list of authorized email addresses).
 *   - Browser `/review`, `/studio`, `/api/items`, `/api/verdict`, and `/oauth/authorize`
 *     authenticate via Cloudflare Access (`Cf-Access-Authenticated-User-Email`).
 *   - Remote MCP clients connect to `POST /mcp` via standard MCP OAuth 2.1 + PKCE
 *     (which redirects through `/oauth/authorize` -> Google OAuth) OR static Bearer token.
 */

function getAllowedEmails(env) {
  const raw = (env?.ALLOWED_EMAILS || "").trim();
  if (!raw) return null;
  const set = new Set(
    raw
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
  return set.size ? set : null;
}

function isEmailAllowed(email, env) {
  if (!email) return false;
  const allowed = getAllowedEmails(env);
  return !allowed || allowed.has(email.toLowerCase());
}

import { handleStudioApi } from "./studio.js";

const NOINDEX_HEADERS = {
  "X-Robots-Tag": "noindex, nofollow, noarchive, nosnippet",
};

function jsonResp(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...NOINDEX_HEADERS,
      ...extraHeaders,
    },
  });
}

function b64urlEncode(bytes) {
  let s = "";
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i++) s += String.fromCharCode(arr[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlDecode(str) {
  const pad = str.length % 4 === 0 ? "" : "=".repeat(4 - (str.length % 4));
  const bin = atob(str.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function hmacSign(secret, dataStr) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(dataStr));
  return b64urlEncode(new Uint8Array(sig));
}

async function sha256B64url(str) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(str));
  return b64urlEncode(new Uint8Array(digest));
}

async function issueSignedToken(secret, payloadObj) {
  const body = b64urlEncode(new TextEncoder().encode(JSON.stringify(payloadObj)));
  const sig = await hmacSign(secret, body);
  return `${body}.${sig}`;
}

async function verifySignedToken(secret, token) {
  if (!token || !token.includes(".")) return null;
  const [body, sig] = token.split(".", 2);
  const expected = await hmacSign(secret, body);
  if (sig.length !== expected.length) return null;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= sig.charCodeAt(i) ^ expected.charCodeAt(i);
  if (diff !== 0) return null;
  try {
    const obj = JSON.parse(new TextDecoder().decode(b64urlDecode(body)));
    if (obj.exp && Date.now() / 1000 > obj.exp) return null;
    return obj;
  } catch {
    return null;
  }
}

function getAccessEmail(request, env) {
  const email = (request.headers.get("Cf-Access-Authenticated-User-Email") || "").trim().toLowerCase();
  return isEmailAllowed(email, env) ? email : null;
}

async function authenticateRequest(request, env) {
  // 1. Cloudflare Access verified Google OAuth email
  const accessEmail = getAccessEmail(request, env);
  if (accessEmail) return { ok: true, email: accessEmail, method: "cf_access_google" };

  // 2. Bearer token (either OAuth-issued signed JWT or static REVIEW_MCP_TOKEN)
  const secret = (env.REVIEW_MCP_TOKEN || "").trim();
  const auth = request.headers.get("Authorization") || "";
  if (secret && auth.startsWith("Bearer ")) {
    const supplied = auth.slice(7).trim();
    // Static machine token (for scripts/sync_review_mcp.py)
    if (supplied.length === secret.length) {
      let diff = 0;
      for (let i = 0; i < secret.length; i++) diff |= supplied.charCodeAt(i) ^ secret.charCodeAt(i);
      if (diff === 0) return { ok: true, email: "api-client", method: "static_bearer" };
    }
    // OAuth 2.1 signed access token
    const claims = await verifySignedToken(secret, supplied);
    if (claims && claims.typ === "access" && isEmailAllowed(String(claims.email || ""), env)) {
      return { ok: true, email: claims.email.toLowerCase(), method: "oauth_bearer" };
    }
  }
  return { ok: false, email: null, method: null };
}

function parseJsonSafe(s, fallback) {
  try {
    return s ? JSON.parse(s) : fallback;
  } catch {
    return fallback;
  }
}

function hydrateRow(r) {
  if (!r) return null;
  return {
    id: r.id,
    cycle_date: r.cycle_date,
    kind: r.kind,
    title: r.title,
    url: r.url,
    source: r.source,
    author: r.author,
    category: r.category,
    best_fit_reader: r.best_fit_reader,
    jev_prob: r.jev_prob,
    llm_score: r.llm_score,
    thesis: r.thesis,
    why_it_matters: r.why_it_matters,
    pov_hooks: parseJsonSafe(r.pov_hooks_json, []),
    quotes: parseJsonSafe(r.quotes_json, []),
    primary_source_check: r.primary_source_check,
    author_dossier: parseJsonSafe(r.author_dossier_json, {}),
    social_draft: r.social_draft,
    audio_clip_url: r.audio_clip_url,
    deep_links: parseJsonSafe(r.deep_links_json, {}),
    verdict: r.verdict,
    feedback: r.feedback || "",
    share_externally: Boolean(r.share_externally),
    reviewed_at: r.reviewed_at,
  };
}

const MCP_TOOLS = [
  {
    name: "list_queue",
    description: "List curated feed items and review queue counts (unreviewed, yay, nay, hold).",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["all", "unreviewed", "yay", "nay", "hold"], default: "unreviewed" },
        kind: { type: "string", enum: ["all", "article", "podcast", "clip"], default: "all" },
      },
    },
  },
  {
    name: "review_next",
    description: "Fetch the next unreviewed item (article, podcast, or 2-minute audio clip) with thesis, POV hooks, primary-source check, verbatim quotes, audio clip MP3 URL, and Spotify/Apple/YouTube/Transcript deep links.",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["all", "article", "podcast", "clip"], default: "all" },
      },
    },
  },
  {
    name: "record_verdict",
    description: "Record an editorial verdict (yay, nay, or hold) and freeform feedback/angle for an item.",
    inputSchema: {
      type: "object",
      required: ["item_id", "verdict"],
      properties: {
        item_id: { type: "string" },
        verdict: { type: "string", enum: ["yay", "nay", "hold", "unreviewed"] },
        feedback: { type: "string", description: "Editorial note, angle, or reason for yay/nay/hold." },
        share_externally: { type: "boolean", description: "True to include this URL + feedback in external intake exports." },
      },
    },
  },
  {
    name: "get_item_detail",
    description: "Get full sidecar details, quotes, author dossier, primary-source check, and deep links for one item.",
    inputSchema: {
      type: "object",
      required: ["item_id"],
      properties: {
        item_id: { type: "string" },
      },
    },
  },
  {
    name: "export_shortlist",
    description: "Export approved ('yay') items with editorial feedback and deep links, plus calibration stats (yay vs nay probabilities).",
    inputSchema: {
      type: "object",
      properties: {
        verdict: { type: "string", enum: ["yay", "hold", "nay", "all"], default: "yay" },
        external_only: { type: "boolean", default: false },
      },
    },
  },
];

async function handleToolCall(env, name, args = {}) {
  if (name === "list_queue") {
    const status = args.status || "unreviewed";
    const kind = args.kind || "all";
    const countsRows = await env.DB.prepare(
      "SELECT verdict, COUNT(*) as cnt FROM review_items GROUP BY verdict"
    ).all();
    const counts = { unreviewed: 0, yay: 0, nay: 0, hold: 0 };
    for (const r of countsRows.results || []) counts[r.verdict] = r.cnt;

    const where = [];
    const binds = [];
    if (status !== "all") {
      where.push("verdict = ?");
      binds.push(status);
    }
    if (kind !== "all") {
      where.push("kind = ?");
      binds.push(kind);
    }
    const sql =
      "SELECT id, kind, title, source, category, jev_prob, llm_score, verdict, share_externally, audio_clip_url " +
      "FROM review_items" +
      (where.length ? " WHERE " + where.join(" AND ") : "") +
      " ORDER BY CASE kind WHEN 'clip' THEN 0 WHEN 'article' THEN 1 ELSE 2 END, COALESCE(jev_prob, 0) DESC, COALESCE(llm_score, 0) DESC LIMIT 50";
    const rows = await env.DB.prepare(sql).bind(...binds).all();
    return { counts, items: rows.results || [] };
  }

  if (name === "review_next") {
    const kind = args.kind || "all";
    const where = ["verdict = 'unreviewed'"];
    const binds = [];
    if (kind !== "all") {
      where.push("kind = ?");
      binds.push(kind);
    }
    const sql =
      "SELECT * FROM review_items WHERE " +
      where.join(" AND ") +
      " ORDER BY CASE kind WHEN 'clip' THEN 0 WHEN 'article' THEN 1 ELSE 2 END, COALESCE(jev_prob, 0) DESC, COALESCE(llm_score, 0) DESC LIMIT 1";
    const row = await env.DB.prepare(sql).bind(...binds).first();
    if (!row) return { done: true, message: "No unreviewed items remaining in this queue." };
    const rem = await env.DB.prepare(
      "SELECT COUNT(*) as cnt FROM review_items WHERE verdict = 'unreviewed'"
    ).first();
    return { remaining_unreviewed: rem?.cnt || 0, item: hydrateRow(row) };
  }

  if (name === "record_verdict") {
    const { item_id, verdict, feedback = "", share_externally = false } = args;
    const now = new Date().toISOString();
    const res = await env.DB.prepare(
      "UPDATE review_items SET verdict = ?, feedback = ?, share_externally = ?, reviewed_at = ?, updated_at = ? WHERE id = ?"
    )
      .bind(verdict, feedback, share_externally ? 1 : 0, now, now, item_id)
      .run();
    if (!res.meta?.changes) throw new Error(`Item not found: ${item_id}`);
    const updated = await env.DB.prepare("SELECT * FROM review_items WHERE id = ?").bind(item_id).first();
    return { ok: true, item: hydrateRow(updated) };
  }

  if (name === "get_item_detail") {
    const row = await env.DB.prepare("SELECT * FROM review_items WHERE id = ?").bind(args.item_id).first();
    if (!row) throw new Error(`Item not found: ${args.item_id}`);
    return { item: hydrateRow(row) };
  }

  if (name === "export_shortlist") {
    const verdict = args.verdict || "yay";
    const where = [];
    const binds = [];
    if (verdict !== "all") {
      where.push("verdict = ?");
      binds.push(verdict);
    }
    if (args.external_only) where.push("share_externally = 1");
    const sql =
      "SELECT * FROM review_items" +
      (where.length ? " WHERE " + where.join(" AND ") : "") +
      " ORDER BY reviewed_at DESC, COALESCE(jev_prob, 0) DESC";
    const rows = (await env.DB.prepare(sql).bind(...binds).all()).results || [];
    const items = rows.map(hydrateRow);

    const calRows = (
      await env.DB.prepare(
        "SELECT verdict, COUNT(*) as cnt, ROUND(AVG(jev_prob), 3) as avg_jev_prob FROM review_items WHERE verdict IN ('yay','nay','hold') AND jev_prob IS NOT NULL GROUP BY verdict"
      ).all()
    ).results || [];

    const mdLines = [`# Filtergeist Review Shortlist (${verdict})`, ""];
    for (const it of items) {
      mdLines.push(`- **[${it.kind}] ${it.title}** (${it.source || ""})`);
      mdLines.push(`  - URL: ${it.url}`);
      if (it.audio_clip_url) mdLines.push(`  - Audio Clip: ${it.audio_clip_url}`);
      const dl = it.deep_links || {};
      const dlBits = [];
      if (dl.spotify_deep_url) dlBits.push(`Spotify: ${dl.spotify_deep_url}`);
      if (dl.apple_url) dlBits.push(`Apple: ${dl.apple_url}`);
      if (dl.youtube_deep_url) dlBits.push(`YouTube: ${dl.youtube_deep_url}`);
      if (dl.transcript_public_url) dlBits.push(`Transcript: ${dl.transcript_public_url}`);
      if (dlBits.length) mdLines.push(`  - Links: ${dlBits.join(" | ")}`);
      if (it.feedback) mdLines.push(`  - Editor's note: ${it.feedback}`);
    }
    return { count: items.length, jev_calibration: calRows, markdown: mdLines.join("\n"), items };
  }

  throw new Error(`Unknown tool: ${name}`);
}

async function handleMcp(request, env) {
  const origin = new URL(request.url).origin;
  const auth = await authenticateRequest(request, env);
  if (!auth.ok) {
    return jsonResp(
      { jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized" }, id: null },
      401,
      {
        "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
      }
    );
  }
  const body = await request.json();
  const { id = null, method, params = {} } = body || {};

  if (method === "initialize") {
    return jsonResp({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "filtergeist-review", version: "1.1.0" },
        instructions:
          "Use list_queue and review_next to walk the editor through unreviewed articles, podcasts, and audio clips. Present thesis, POV hooks, primary-source check, audio clip link, and deep links clearly; record yay/nay/hold and feedback with record_verdict.",
      },
    });
  }
  if (method === "notifications/initialized" || method === "ping") {
    return jsonResp({ jsonrpc: "2.0", id, result: {} });
  }
  if (method === "tools/list") {
    return jsonResp({ jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } });
  }
  if (method === "tools/call") {
    try {
      const out = await handleToolCall(env, params.name, params.arguments || {});
      return jsonResp({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] },
      });
    } catch (err) {
      return jsonResp({
        jsonrpc: "2.0",
        id,
        result: { isError: true, content: [{ type: "text", text: String(err.message || err) }] },
      });
    }
  }
  return jsonResp({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } }, 404);
}

async function handleSync(request, env) {
  const auth = await authenticateRequest(request, env);
  if (!auth.ok) return jsonResp({ error: "Unauthorized" }, 401);
  const { items = [] } = await request.json();
  const now = new Date().toISOString();
  let upserted = 0;
  for (const it of items) {
    await env.DB.prepare(
      `INSERT INTO review_items (
        id, cycle_date, kind, title, url, source, author, category, best_fit_reader,
        jev_prob, llm_score, thesis, why_it_matters, pov_hooks_json, quotes_json,
        primary_source_check, author_dossier_json, social_draft, audio_clip_url,
        deep_links_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        cycle_date=excluded.cycle_date, kind=excluded.kind, title=excluded.title, url=excluded.url,
        source=excluded.source, author=excluded.author, category=excluded.category,
        best_fit_reader=excluded.best_fit_reader, jev_prob=excluded.jev_prob, llm_score=excluded.llm_score,
        thesis=excluded.thesis, why_it_matters=excluded.why_it_matters, pov_hooks_json=excluded.pov_hooks_json,
        quotes_json=excluded.quotes_json, primary_source_check=excluded.primary_source_check,
        author_dossier_json=excluded.author_dossier_json, social_draft=excluded.social_draft,
        audio_clip_url=excluded.audio_clip_url, deep_links_json=excluded.deep_links_json,
        updated_at=excluded.updated_at`
    )
      .bind(
        it.id,
        it.cycle_date || "",
        it.kind || "article",
        it.title || "",
        it.url || "",
        it.source || "",
        it.author || "",
        it.category || "",
        it.best_fit_reader || "",
        it.jev_prob ?? null,
        it.llm_score ?? null,
        it.thesis || "",
        it.why_it_matters || "",
        JSON.stringify(it.pov_hooks || []),
        JSON.stringify(it.quotes || []),
        it.primary_source_check || "",
        JSON.stringify(it.author_dossier || {}),
        it.social_draft || "",
        it.audio_clip_url || null,
        JSON.stringify(it.deep_links || {}),
        now
      )
      .run();
    upserted++;
  }
  return jsonResp({ ok: true, upserted });
}

function renderReviewHtml(email) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex, nofollow, noarchive, nosnippet">
<title>AI Impact Brief — Review Queue</title>
<style>
  :root { --bg:#0f172a; --card:#1e293b; --text:#f8fafc; --muted:#94a3b8; --accent:#f59e0b; --green:#10b981; --red:#ef4444; --coral:#f97316; }
  body { margin:0; font-family:-apple-system,BlinkMacSystemFont,sans-serif; background:var(--bg); color:var(--text); padding:16px; max-width:720px; margin:auto; }
  h1 { font-size:1.2rem; margin:0 0 6px; display:flex; justify-content:space-between; align-items:center; }
  .sub { font-size:0.78rem; color:var(--muted); margin-bottom:12px; }
  .tabs { display:flex; gap:8px; flex-wrap:wrap; margin-bottom:14px; }
  .tab { background:#334155; color:#e2e8f0; border:none; border-radius:999px; padding:6px 12px; font-size:0.85rem; cursor:pointer; }
  .tab.active { background:var(--accent); color:#0f172a; font-weight:700; }
  .card { background:var(--card); border-radius:14px; padding:16px; margin-bottom:14px; border:1px solid #334155; }
  .meta { font-size:0.8rem; color:var(--muted); margin-bottom:8px; }
  .badge { display:inline-block; padding:2px 8px; border-radius:6px; font-size:0.75rem; font-weight:700; margin-right:6px; background:#334155; color:#fbbf24; }
  .badge.clip { background:#431407; color:var(--coral); }
  h2 { font-size:1.05rem; margin:4px 0 8px; line-height:1.35; }
  p { font-size:0.92rem; line-height:1.45; margin:6px 0; color:#e2e8f0; }
  blockquote { border-left:3px solid var(--accent); margin:8px 0; padding:4px 10px; color:#cbd5e1; font-size:0.88rem; }
  audio { width:100%; margin:10px 0; }
  .links { display:flex; gap:10px; flex-wrap:wrap; margin:8px 0; font-size:0.82rem; }
  .links a { color:#38bdf8; text-decoration:none; }
  textarea { width:100%; box-sizing:border-box; background:#0f172a; color:var(--text); border:1px solid #475569; border-radius:8px; padding:8px; margin:8px 0; font-family:inherit; font-size:0.9rem; }
  .actions { display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
  button.btn { flex:1; padding:10px; border:none; border-radius:8px; font-weight:700; font-size:0.9rem; cursor:pointer; }
  .yay { background:var(--green); color:#052e16; }
  .hold { background:#eab308; color:#422006; }
  .nay { background:var(--red); color:#fff; }
  label.share-ext { font-size:0.82rem; color:var(--muted); display:flex; align-items:center; gap:6px; margin-bottom:8px; }
</style>
</head>
<body>
<h1>
  <span>Filtergeist — Review</span>
  <span style="display:flex;align-items:center;gap:10px">
    <span id="counts" style="font-size:0.8rem;color:#94a3b8"></span>
    <a href="/studio" style="font-size:0.78rem;color:#fbbf24;text-decoration:none;border:1px solid #475569;padding:4px 10px;border-radius:999px">Studio →</a>
  </span>
</h1>
<div class="sub">Signed in via Google OAuth as <strong>${email}</strong></div>
<div class="tabs" id="tabs"></div>
<div id="list">Loading...</div>
<script>
let filter = "unreviewed";
const TABS = [["unreviewed","Unreviewed"],["clip","Audio Clips"],["yay","Yay"],["hold","Hold"],["nay","Nay"]];

async function api(path, opts = {}) {
  const r = await fetch(path, { credentials: "same-origin", ...opts, headers: { "Content-Type": "application/json", ...(opts.headers||{}) } });
  if (!r.ok) throw new Error("HTTP " + r.status);
  return r.json();
}

function renderTabs(counts) {
  document.getElementById("counts").textContent = \`\${counts.unreviewed||0} left · \${counts.yay||0} yay · \${counts.nay||0} nay\`;
  document.getElementById("tabs").innerHTML = TABS.map(([k,lbl]) =>
    \`<button class="tab \${filter===k?'active':''}" onclick="setFilter('\${k}')">\${lbl}</button>\`
  ).join("");
}

window.setFilter = (k) => { filter = k; load(); };

window.saveVerdict = async (id, verdict) => {
  const fb = document.getElementById("fb-" + id)?.value || "";
  const ext = document.getElementById("ext-" + id)?.checked || false;
  await api("/api/verdict", { method:"POST", body: JSON.stringify({ item_id:id, verdict, feedback:fb, share_externally:ext }) });
  load();
};

async function load() {
  const q = filter === "clip" ? "?status=all&kind=clip" : \`?status=\${filter}&kind=all\`;
  try {
    const data = await api("/api/items" + q);
    renderTabs(data.counts || {});
    const el = document.getElementById("list");
    if (!data.items.length) { el.innerHTML = "<p>Queue empty.</p>"; return; }
    el.innerHTML = data.items.map(it => {
      const dl = it.deep_links || {};
      const links = [
        \`<a href="\${it.url}" target="_blank">Source</a>\`,
        dl.spotify_deep_url ? \`<a href="\${dl.spotify_deep_url}" target="_blank">Spotify</a>\` : "",
        dl.apple_url ? \`<a href="\${dl.apple_url}" target="_blank">Apple Podcasts</a>\` : "",
        dl.youtube_deep_url ? \`<a href="\${dl.youtube_deep_url}" target="_blank">YouTube</a>\` : "",
        dl.transcript_public_url ? \`<a href="\${dl.transcript_public_url}" target="_blank">Transcript</a>\` : "",
      ].filter(Boolean).join(" · ");
      const audio = it.audio_clip_url ? \`<audio controls preload="none" src="\${it.audio_clip_url}"></audio>\` : "";
      const quotes = (it.quotes||[]).slice(0,2).map(q => \`<blockquote>"\${q}"</blockquote>\`).join("");
      return \`<div class="card">
        <div class="meta"><span class="badge \${it.kind}">\${it.kind.toUpperCase()}</span>\${it.source||""} · Jev \${it.jev_prob!=null?it.jev_prob.toFixed(2):"-"} · \${it.category||""} · \${it.best_fit_reader||""}</div>
        <h2>\${it.title}</h2>
        \${audio}
        <p><strong>Thesis:</strong> \${it.thesis||it.why_it_matters||""}</p>
        \${it.primary_source_check ? \`<p style="font-size:0.82rem;color:#94a3b8"><strong>Primary check:</strong> \${it.primary_source_check}</p>\` : ""}
        \${quotes}
        <div class="links">\${links}</div>
        <textarea id="fb-\${it.id}" rows="2" placeholder="Dictate or type your angle / feedback...">\${it.feedback||""}</textarea>
        <label class="share-ext"><input type="checkbox" id="ext-\${it.id}" \${it.share_externally?"checked":""}> Include in external intake export</label>
        <div class="actions">
          <button class="btn yay" onclick="saveVerdict('\${it.id}','yay')">Yay</button>
          <button class="btn hold" onclick="saveVerdict('\${it.id}','hold')">Hold</button>
          <button class="btn nay" onclick="saveVerdict('\${it.id}','nay')">Nay</button>
        </div>
      </div>\`;
    }).join("");
  } catch (e) {
    document.getElementById("list").innerHTML = "<p>Error: " + e.message + "</p>";
  }
}
load();
</script>
</body>
</html>`;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = url.origin;

    if (url.pathname === "/robots.txt") {
      return new Response("User-agent: *\nDisallow: /\n", {
        headers: { "Content-Type": "text/plain", ...NOINDEX_HEADERS },
      });
    }

    // MCP OAuth 2.1 Discovery Metadata
    if (
      url.pathname === "/.well-known/oauth-protected-resource" ||
      url.pathname === "/.well-known/oauth-protected-resource/mcp"
    ) {
      return jsonResp({
        resource: `${origin}/mcp`,
        authorization_servers: [origin],
        bearer_methods_supported: ["header"],
      });
    }
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return jsonResp({
        issuer: origin,
        authorization_endpoint: `${origin}/oauth/authorize`,
        token_endpoint: `${origin}/oauth/token`,
        registration_endpoint: `${origin}/oauth/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
      });
    }

    // Dynamic Client Registration (MCP OAuth 2.1)
    if (url.pathname === "/oauth/register" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const clientId = "mcp_" + b64urlEncode(crypto.getRandomValues(new Uint8Array(12)));
      return jsonResp(
        {
          client_id: clientId,
          client_name: body.client_name || "MCP Client",
          redirect_uris: body.redirect_uris || [],
          grant_types: ["authorization_code"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        },
        201
      );
    }

    // OAuth Authorize (protected by Cloudflare Access Google OAuth!)
    if (url.pathname === "/oauth/authorize" && request.method === "GET") {
      const email = getAccessEmail(request, env);
      if (!email) {
        return jsonResp({ error: "access_denied", error_description: "Google OAuth email not authorized." }, 403);
      }
      const redirectUri = url.searchParams.get("redirect_uri") || "";
      const state = url.searchParams.get("state") || "";
      const codeChallenge = url.searchParams.get("code_challenge") || "";
      const clientId = url.searchParams.get("client_id") || "";
      if (!redirectUri) return jsonResp({ error: "invalid_request", error_description: "Missing redirect_uri" }, 400);

      const code = await issueSignedToken(env.REVIEW_MCP_TOKEN, {
        typ: "code",
        email,
        client_id: clientId,
        redirect_uri: redirectUri,
        code_challenge: codeChallenge,
        exp: Math.floor(Date.now() / 1000) + 300,
      });
      const target = new URL(redirectUri);
      target.searchParams.set("code", code);
      if (state) target.searchParams.set("state", state);
      return Response.redirect(target.toString(), 302);
    }

    // OAuth Token Exchange (PKCE S256 verified)
    if (url.pathname === "/oauth/token" && request.method === "POST") {
      const ctype = request.headers.get("Content-Type") || "";
      let params = {};
      if (ctype.includes("application/json")) {
        params = await request.json();
      } else {
        const fd = await request.formData();
        for (const [k, v] of fd.entries()) params[k] = String(v);
      }
      const claims = await verifySignedToken(env.REVIEW_MCP_TOKEN, params.code || "");
      if (!claims || claims.typ !== "code" || !isEmailAllowed(claims.email, env)) {
        return jsonResp({ error: "invalid_grant" }, 400);
      }
      if (claims.code_challenge) {
        const computed = await sha256B64url(params.code_verifier || "");
        if (computed !== claims.code_challenge) {
          return jsonResp({ error: "invalid_grant", error_description: "PKCE mismatch" }, 400);
        }
      }
      const accessToken = await issueSignedToken(env.REVIEW_MCP_TOKEN, {
        typ: "access",
        email: claims.email,
        exp: Math.floor(Date.now() / 1000) + 86400 * 30,
      });
      return jsonResp({
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: 86400 * 30,
      });
    }

    // Browser Review UI (protected by Cloudflare Access Google OAuth!)
    if (url.pathname === "/review" || url.pathname === "/") {
      const email = getAccessEmail(request, env);
      if (!email) {
        return jsonResp({ error: "Forbidden — sign in via Cloudflare Access Google OAuth" }, 403);
      }
      return new Response(renderReviewHtml(email), {
        headers: { "Content-Type": "text/html; charset=utf-8", ...NOINDEX_HEADERS },
      });
    }

    // Hosted Filtergeist Studio UI & static assets (protected by Cloudflare Access Google OAuth)
    if (url.pathname === "/studio" || url.pathname === "/studio/" || url.pathname === "/styles.css" || url.pathname === "/app.js") {
      const email = getAccessEmail(request, env);
      if (!email) {
        return jsonResp({ error: "Forbidden — sign in via Google OAuth" }, 403);
      }
      if (!env.ASSETS) {
        return new Response("Static assets binding missing", { status: 500, headers: NOINDEX_HEADERS });
      }
      const targetUrl = new URL(request.url);
      if (url.pathname === "/studio" || url.pathname === "/studio/") {
        targetUrl.pathname = "/index.html";
      }
      const assetResp = await env.ASSETS.fetch(new Request(targetUrl.toString(), { method: request.method, headers: request.headers }));
      const headers = new Headers(assetResp.headers);
      for (const [k, v] of Object.entries(NOINDEX_HEADERS)) headers.set(k, v);
      headers.set("Cache-Control", "no-store");
      return new Response(assetResp.body, { status: assetResp.status, headers });
    }

    if (url.pathname === "/mcp" && request.method === "POST") {
      return handleMcp(request, env);
    }
    if (url.pathname === "/api/sync" && request.method === "POST") {
      return handleSync(request, env);
    }
    if (url.pathname === "/api/items" && request.method === "GET") {
      const auth = await authenticateRequest(request, env);
      if (!auth.ok) return jsonResp({ error: "Unauthorized" }, 401);
      const status = url.searchParams.get("status") || "unreviewed";
      const kind = url.searchParams.get("kind") || "all";
      const out = await handleToolCall(env, "list_queue", { status, kind });
      const ids = (out.items || []).map((i) => i.id);
      const fullItems = [];
      for (const id of ids) {
        const row = await env.DB.prepare("SELECT * FROM review_items WHERE id = ?").bind(id).first();
        if (row) fullItems.push(hydrateRow(row));
      }
      return jsonResp({ counts: out.counts, items: fullItems });
    }
    if (url.pathname === "/api/verdict" && request.method === "POST") {
      const auth = await authenticateRequest(request, env);
      if (!auth.ok) return jsonResp({ error: "Unauthorized" }, 401);
      const body = await request.json();
      const out = await handleToolCall(env, "record_verdict", body);
      return jsonResp(out);
    }

    const studioResp = await handleStudioApi(request, env, jsonResp, async (req, e) => (await authenticateRequest(req, e)).ok);
    if (studioResp) return studioResp;

    return jsonResp({ service: "filtergeist-review-mcp", endpoints: ["/mcp", "/review", "/studio"] });
  },
};
