/**
 * Hosted Filtergeist Studio backend for Cloudflare Worker + D1.
 * Provides full parity with filtergeist/studio_server.py plus two-way repo sync.
 */

const DEFAULT_STREAM = "default";

const DEFAULT_APIFY_ACTORS = {
  linkedin_profiles: "apimaestro~linkedin-batch-profile-posts-scraper",
  linkedin_search: "apimaestro~linkedin-posts-search-scraper-no-cookies",
  x_profiles: "apidojo~twitter-scraper-lite",
  x_lists: "apidojo~twitter-list-scraper",
  youtube_channel: "streamers~youtube-scraper",
  youtube_transcript: "starvibe~youtube-video-transcript",
  web_crawler: "apify~website-content-crawler",
};

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

function validateSlug(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (!SLUG_RE.test(s)) {
    throw new Error(`Invalid stream slug: '${raw}'`);
  }
  return s;
}

function parseJsonSafe(s, fallback) {
  try {
    return s ? JSON.parse(s) : fallback;
  } catch {
    return fallback;
  }
}

function utf8ToBase64(str) {
  const bytes = new TextEncoder().encode(str);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

async function commitStreamToGithub(env, slug, cfg, action = "update") {
  const token = (env.GITHUB_TOKEN || "").trim();
  if (!token) return { ok: false, skipped: true };
  const repo = (env.GITHUB_REPO || "").trim();
  const branch = (env.GITHUB_BRANCH || "main").trim();
  const filePath = `streams/${slug}.json`;
  const apiUrl = `https://api.github.com/repos/${repo}/contents/${filePath}`;
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "Content-Type": "application/json",
    "User-Agent": "FiltergeistStudioWorker/1.0",
  };

  try {
    let sha = null;
    const getResp = await fetch(`${apiUrl}?ref=${encodeURIComponent(branch)}`, { headers });
    if (getResp.ok) {
      const existing = await getResp.json();
      sha = existing?.sha || null;
    } else if (getResp.status !== 404) {
      return { ok: false, error: `github_get_${getResp.status}` };
    }

    const content = utf8ToBase64(JSON.stringify(cfg, null, 2) + "\n");
    const putBody = {
      message: `chore(studio): ${action} ${filePath}`,
      content,
      branch,
      ...(sha ? { sha } : {}),
    };
    const putResp = await fetch(apiUrl, {
      method: "PUT",
      headers,
      body: JSON.stringify(putBody),
    });
    if (!putResp.ok) {
      return { ok: false, error: `github_put_${putResp.status}` };
    }
    const res = await putResp.json();
    return { ok: true, commit_sha: (res?.commit?.sha || "").slice(0, 7) };
  } catch (err) {
    return { ok: false, error: String(err?.message || err).slice(0, 80) };
  }
}

function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

function stripTags(html) {
  return String(html || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function extractTag(block, tagNames) {
  for (const tag of tagNames) {
    const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, "i");
    const m = block.match(re);
    if (m && m[1]) return stripTags(m[1]);
  }
  return "";
}

function extractLink(block) {
  const textLink = extractTag(block, ["link"]);
  if (textLink && /^https?:\/\//i.test(textLink)) return textLink;
  const hrefMatch = block.match(/<link[^>]+href=["']([^"']+)["']/i);
  if (hrefMatch && hrefMatch[1]) return hrefMatch[1].trim();
  const encMatch = block.match(/<enclosure[^>]+url=["']([^"']+)["']/i);
  if (encMatch && encMatch[1]) return encMatch[1].trim();
  return "";
}

function parseFeedXml(xmlText, lookbackDays = 30) {
  const cutoffMs = Date.now() - lookbackDays * 86400 * 1000;
  const blocks = [];
  const itemRe = /<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi;
  const entryRe = /<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/gi;
  let m;
  while ((m = itemRe.exec(xmlText)) !== null) blocks.push(m[1]);
  if (!blocks.length) {
    while ((m = entryRe.exec(xmlText)) !== null) blocks.push(m[1]);
  }
  const items = [];
  let inWindow = 0;
  for (const b of blocks) {
    const title = extractTag(b, ["title"]) || "(untitled)";
    const link = extractLink(b);
    const dateRaw = extractTag(b, ["pubDate", "published", "updated", "dc:date"]);
    const body = extractTag(b, ["content:encoded", "content", "description", "summary"]);
    const parsedMs = dateRaw ? Date.parse(dateRaw) : NaN;
    const isRecent = Number.isNaN(parsedMs) ? true : parsedMs >= cutoffMs;
    if (isRecent) {
      inWindow++;
      items.push({
        title,
        url: link,
        published_at: Number.isNaN(parsedMs) ? "" : new Date(parsedMs).toISOString(),
        words: body ? body.split(/\s+/).filter(Boolean).length : 0,
      });
    }
  }
  return { total: blocks.length, inWindow, items };
}

async function testSingleFeed(url, lookbackDays = 30) {
  if (!url || !/^https?:\/\//i.test(url)) {
    return { ok: false, reason: "invalid_url", items_total: 0, items_in_window: 0, sample_titles: [] };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const resp = await fetch(url, {
      signal: controller.signal,
      headers: {
        "User-Agent": "FiltergeistStudio/1.0",
        Accept: "application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.5",
      },
    });
    if (!resp.ok) {
      return { ok: false, reason: `http_${resp.status}`, items_total: 0, items_in_window: 0, sample_titles: [] };
    }
    const text = await resp.text();
    if (!/<(rss|feed|rdf:RDF|channel|item|entry)\b/i.test(text.slice(0, 4000))) {
      return { ok: false, reason: "not_xml_feed", items_total: 0, items_in_window: 0, sample_titles: [] };
    }
    const parsed = parseFeedXml(text, lookbackDays);
    return {
      ok: true,
      reason: "ok",
      items_total: parsed.total,
      items_in_window: parsed.inWindow,
      sample_titles: parsed.items.slice(0, 5).map((i) => i.title),
      items: parsed.items,
    };
  } catch (err) {
    const msg = err?.name === "AbortError" ? "timeout" : String(err?.message || "fetch_error").slice(0, 60);
    return { ok: false, reason: msg, items_total: 0, items_in_window: 0, sample_titles: [] };
  } finally {
    clearTimeout(timer);
  }
}

async function pollPreview(cfg, lookbackDays = 14) {
  const sources = (cfg.content_sources || []).filter((s) => s && s.enabled !== false && s.url);
  let xmlOk = 0;
  let itemsFound = 0;
  const fallbackDomains = [];
  const sampleCandidates = [];

  const batchSize = 8;
  for (let i = 0; i < sources.length; i += batchSize) {
    const batch = sources.slice(i, i + batchSize);
    const results = await Promise.all(
      batch.map(async (src) => {
        const r = await testSingleFeed(src.url, lookbackDays);
        return { src, r };
      })
    );
    for (const { src, r } of results) {
      if (r.ok) {
        xmlOk++;
        const maxEntries = Number(src.max_entries || 10);
        const kept = (r.items || []).slice(0, maxEntries);
        itemsFound += kept.length;
        for (const it of kept) {
          sampleCandidates.push({
            source: src.name || src.domain || hostOf(src.url),
            title: it.title,
            url: it.url,
            published_at: it.published_at,
            words: it.words,
          });
        }
      } else {
        const dom = src.domain || hostOf(src.url);
        if (dom) fallbackDomains.push(dom);
      }
    }
  }

  sampleCandidates.sort((a, b) => (b.published_at || "").localeCompare(a.published_at || ""));
  const exaFallbackBatches = [];
  for (let i = 0; i < fallbackDomains.length; i += 6) {
    exaFallbackBatches.push(fallbackDomains.slice(i, i + 6));
  }

  return {
    feed_stats: {
      total_sources: sources.length,
      xml_ok: xmlOk,
      items_found: itemsFound,
    },
    exa_fallback_batches: exaFallbackBatches,
    sample_candidates: sampleCandidates.slice(0, 20),
  };
}

function topicMatchScore(cand, topicCfg) {
  const kw = (topicCfg.keywords || []).map((k) => String(k).toLowerCase()).filter(Boolean);
  if (!kw.length) return 0;
  const hay = [
    cand.title || "",
    cand.spine?.thesis || "",
    cand.spine?.novelty_claim || "",
    ...(cand.spine?.topic_tags || []),
    (cand.text || "").slice(0, 2500),
  ]
    .join(" ")
    .toLowerCase();
  let hits = 0;
  for (const k of kw) {
    if (hay.includes(k)) hits++;
  }
  return hits / Math.max(1, Math.min(kw.length, 3));
}

function runWhatIfJs(cycleData, cfg) {
  const candidates = cycleData.candidates || [];
  const scoring = cfg.scoring || {};
  const weights = scoring.axes_weights || {
    audience_fit: 0.45,
    operator_utility: 0.3,
    reframe_sharp_thesis: 0.2,
    evidence_anchoring: 0.05,
    voice_risk: 0.0,
  };
  const slopPenalties = scoring.slop_penalties || { clean: 0.0, borderline: 0.8, slop: 2.0 };
  const pubCfg = cfg.publisher_penalties || {};
  const focusTopics = cfg.focus_topics || [];
  const hypeTopics = cfg.hype_topics || [];
  const trustedSources = cfg.trusted_sources || [];
  const selection = cfg.selection || {};
  const minFinal = Number(selection.min_final_score ?? 6.0);
  const totalLimit = Number(selection.total_items ?? 10);
  const maxPerDomain = Number(selection.max_per_domain ?? 2);
  const maxPerAuthor = Number(selection.max_per_author ?? 2);
  const pins = new Set(
    (cfg.must_include || [])
      .filter((p) => p && p.enabled !== false && p.url)
      .map((p) => String(p.url).trim())
  );

  const scored = candidates.map((c) => {
    const sp = c.spine || {};
    const axes = sp.axes || {};
    const beforeScore = c.final_score ?? null;
    if (sp.reject) {
      return {
        c,
        beforeScore,
        afterScore: 0,
        gateReason: sp.reject_reason || "spine_rejected",
        breakdown: null,
        pinned: pins.has(c.canonical_url),
      };
    }

    let wSum = 0;
    let score5 = 0;
    for (const [k, w] of Object.entries(weights)) {
      const wn = Number(w || 0);
      if (wn <= 0) continue;
      const v = Number(axes[k] ?? 3);
      score5 += v * wn;
      wSum += wn;
    }
    const base = wSum > 0 ? (score5 / wSum) * 2.0 : 6.0;

    let recencyBonus = 0;
    if (c.published_at) {
      const ageDays = (Date.now() - Date.parse(c.published_at)) / 86400000;
      if (!Number.isNaN(ageDays) && ageDays >= 0 && ageDays <= 7) recencyBonus = 0.25;
      else if (!Number.isNaN(ageDays) && ageDays <= 14) recencyBonus = 0.1;
    }

    let focusBoost = 0;
    for (const ft of focusTopics) {
      const ratio = topicMatchScore(c, ft);
      if (ratio > 0) focusBoost += Math.min(Number(ft.boost ?? 0.5), ratio * Number(ft.boost ?? 0.5));
    }
    focusBoost = Math.min(1.0, focusBoost);

    let hypePenalty = 0;
    for (const ht of hypeTopics) {
      const ratio = topicMatchScore(c, ht);
      if (ratio > 0) hypePenalty += Math.min(Number(ht.penalty ?? 0.8), ratio * Number(ht.penalty ?? 0.8));
    }
    hypePenalty = Math.min(2.0, hypePenalty);

    const host = hostOf(c.canonical_url || c.url || "");
    let trustedBoost = 0;
    if (Number(axes.audience_fit ?? 3) >= 3) {
      for (const ts of trustedSources) {
        if (ts.host && host.endsWith(String(ts.host).toLowerCase())) {
          trustedBoost = Math.min(0.5, Number(ts.boost ?? 0.25));
          break;
        }
      }
    }

    const slopPen = Number(slopPenalties[sp.slop || "clean"] ?? 0);

    let pubPenalty = 0;
    const exempt = new Set((pubCfg.exempt_domains || []).map((d) => String(d).toLowerCase()));
    const overrides = pubCfg.kind_overrides || {};
    if (pubCfg.enabled !== false && !exempt.has(host)) {
      const kind = overrides[host] || c.publisher_kind || "";
      if (kind === "saas") pubPenalty = Number(pubCfg.saas ?? 0.8);
      else if (kind === "agency") pubPenalty = Number(pubCfg.agency ?? 0.6);
      if (base >= Number(pubCfg.waive_banger_score_10 ?? 9.0)) pubPenalty = 0;
    }

    const rawAfter = Math.max(0, Math.min(10, base + recencyBonus + focusBoost + trustedBoost - slopPen - pubPenalty - hypePenalty));
    const afterScore = Math.round(rawAfter * 100) / 100;
    let gateReason = null;
    if (afterScore < minFinal && !pins.has(c.canonical_url)) {
      gateReason = `below_min_score (${afterScore} < ${minFinal})`;
    }

    return {
      c,
      beforeScore,
      afterScore,
      gateReason,
      pinned: pins.has(c.canonical_url),
      breakdown: {
        base: Math.round(base * 100) / 100,
        recency_bonus: Math.round(recencyBonus * 100) / 100,
        focus_boost: Math.round((focusBoost + trustedBoost) * 100) / 100,
        publisher_penalty: Math.round((pubPenalty + slopPen) * 100) / 100,
        hype_penalty: Math.round(hypePenalty * 100) / 100,
      },
    };
  });

  scored.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.afterScore - a.afterScore);

  const domCounts = {};
  const authCounts = {};
  let admittedCount = 0;

  const rows = scored.map((item) => {
    const c = item.c;
    const dom = hostOf(c.canonical_url || c.url || "");
    const auth = String(c.author || "").toLowerCase().trim();
    let selected = false;
    let gateReason = item.gateReason;

    if (!gateReason) {
      if (item.pinned) {
        selected = true;
      } else if (admittedCount >= totalLimit) {
        gateReason = "over_total_limit";
      } else if (dom && (domCounts[dom] || 0) >= maxPerDomain) {
        gateReason = "domain_cap";
      } else if (auth && (authCounts[auth] || 0) >= maxPerAuthor) {
        gateReason = "author_cap";
      } else {
        selected = true;
      }
    }

    if (selected) {
      admittedCount++;
      if (dom) domCounts[dom] = (domCounts[dom] || 0) + 1;
      if (auth) authCounts[auth] = (authCounts[auth] || 0) + 1;
    }

    const delta =
      item.beforeScore != null ? Math.round((item.afterScore - Number(item.beforeScore)) * 100) / 100 : null;

    return {
      selected,
      gate_reason: gateReason,
      title: c.title || "(untitled)",
      author: c.author || "",
      canonical_url: c.canonical_url || c.url || "",
      category: c.spine?.category || c.category_hint || "",
      lane: c.lane || "",
      before_score: item.beforeScore,
      after_score: item.afterScore,
      delta,
      breakdown: item.breakdown,
    };
  });

  return {
    cycle_start: cycleData.cycle_start || new Date().toISOString().slice(0, 10),
    selection_mode: selection.mode || "running_guide",
    selected_count: admittedCount,
    total_candidates: rows.length,
    rows,
  };
}

function buildDemoCycle(cfg, cycleStart) {
  const cats = Object.keys(cfg.categories || { architecture: {}, craft: {}, playbooks: {}, research: {} });
  const c0 = cats[0] || "architecture";
  const c1 = cats[1 % cats.length] || c0;
  const c2 = cats[2 % cats.length] || c0;
  const c3 = cats[3 % cats.length] || c0;
  const nowIso = new Date().toISOString();

  return {
    stream: cfg.slug,
    cycle_start: cycleStart,
    candidates: [
      {
        canonical_url: "https://jvns.ca/blog/demo-postgres-backpressure-postmortem",
        title: "Cutting Postgres p99 Latency 20x with Bounded Backpressure",
        author: "Julia Evans",
        published_at: nowIso,
        lane: "push_rss",
        final_score: 9.2,
        spine: {
          reject: false,
          slop: "clean",
          category: c0,
          thesis: "Moving bursty batch writes onto bounded backpressure queues eliminates replica lock contention.",
          topic_tags: ["postmortem", "databases", "architecture"],
          axes: { reframe_sharp_thesis: 5, voice_risk: 4, evidence_anchoring: 5, audience_fit: 5, operator_utility: 5 },
        },
      },
      {
        canonical_url: "https://eli.thegreenplace.net/demo/zero-downtime-migration-study",
        title: "Empirical Study of 420 Production Schema Migrations",
        author: "Eli Bendersky",
        published_at: nowIso,
        lane: "exa_agent_fact",
        final_score: 8.9,
        spine: {
          reject: false,
          slop: "clean",
          category: c3,
          thesis: "Expand-and-contract schema migrations cut production DDL rollbacks by 79% across 420 deployments.",
          topic_tags: ["migrations", "databases"],
          axes: { reframe_sharp_thesis: 4, voice_risk: 4, evidence_anchoring: 5, audience_fit: 5, operator_utility: 5 },
        },
      },
      {
        canonical_url: "https://exa.ai/library/podcast/demo-show/episode/deterministic-sim",
        title: "Deterministic Simulation Testing in Practice",
        author: "Mitchell Hashimoto",
        published_at: nowIso,
        lane: "exa_podcasts",
        final_score: 8.7,
        spine: {
          reject: false,
          slop: "clean",
          category: c1,
          thesis: "Deterministic simulation testing compresses years of distributed fault schedules into minutes.",
          topic_tags: ["testing", "debugging"],
          axes: { reframe_sharp_thesis: 5, voice_risk: 4, evidence_anchoring: 4, audience_fit: 5, operator_utility: 4 },
        },
      },
      {
        canonical_url: "https://vendor-cloud-demo.io/blog/observability-platform-launch",
        title: "How Modern Microservices Teams Use Cloud Tracing Dashboards",
        author: "Vendor Marketing Team",
        published_at: nowIso,
        lane: `exa_search_${c2}`,
        publisher_kind: "saas",
        final_score: 6.4,
        spine: {
          reject: false,
          slop: "borderline",
          category: c2,
          thesis: "Centralized tracing dashboards shorten mean time to detect cross-service regressions.",
          topic_tags: ["observability"],
          axes: { reframe_sharp_thesis: 4, voice_risk: 3, evidence_anchoring: 4, audience_fit: 4, operator_utility: 5 },
        },
      },
      {
        canonical_url: "https://hypedaily-demo.net/posts/agi-10x-overnight-leaderboard",
        title: "Why AGI Prompt Hacks Create 10x Engineers Overnight",
        author: "Hype Blogger",
        published_at: nowIso,
        lane: `exa_search_${c1}`,
        final_score: 5.1,
        spine: {
          reject: false,
          slop: "borderline",
          category: c1,
          thesis: "New benchmark leaderboards and prompt tricks promise dramatic coding speedups.",
          topic_tags: ["ai_hype", "prompt_tips"],
          axes: { reframe_sharp_thesis: 3, voice_risk: 4, evidence_anchoring: 2, audience_fit: 4, operator_utility: 3 },
        },
      },
    ],
  };
}

export async function handleStudioApi(request, env, jsonResp, checkAuth) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;

  const isStudioRoute =
    path === "/api/status" ||
    path === "/api/streams" ||
    path.startsWith("/api/streams/") ||
    path.startsWith("/api/outputs/") ||
    path === "/api/test-feed" ||
    path === "/api/poll-preview" ||
    path === "/api/what-if" ||
    path === "/api/seed-demo-cycle" ||
    path === "/api/studio/sync" ||
    path === "/api/studio/export";

  if (!isStudioRoute) return null;
  if (!(await checkAuth(request, env))) return jsonResp({ error: "Unauthorized" }, 401);

  try {
    if (path === "/api/status" && method === "GET") {
      return jsonResp({
        ok: true,
        hosted: true,
        repo_root: "cloudflare-d1://filtergeist-review",
        skill_path: "SKILL.md",
        default_stream: DEFAULT_STREAM,
        apify_token_present: false,
        exa_api_key_present: false,
        noapify_env: false,
        default_actors: DEFAULT_APIFY_ACTORS,
      });
    }

    if (path === "/api/streams" && method === "GET") {
      const rows = (
        await env.DB.prepare("SELECT slug, config_json, updated_at FROM studio_streams ORDER BY slug ASC").all()
      ).results || [];
      const streams = rows.map((r) => {
        const cfg = parseJsonSafe(r.config_json, {});
        return {
          slug: r.slug,
          newsletter: cfg.newsletter || r.slug,
          owner: cfg.owner || "",
          description: cfg.description || "",
          sources_count: (cfg.content_sources || []).length,
          apify_enabled: Boolean(cfg.apify?.enabled),
          updated_at: r.updated_at,
        };
      });
      return jsonResp({ streams });
    }

    if (path === "/api/streams" && method === "POST") {
      const body = await request.json();
      const slug = validateSlug(body.slug);
      const existing = await env.DB.prepare("SELECT slug FROM studio_streams WHERE slug = ?").bind(slug).first();
      if (existing) return jsonResp({ error: `Stream '${slug}' already exists` }, 409);

      const tplSlug = validateSlug(body.template_slug || DEFAULT_STREAM);
      const tplRow = await env.DB.prepare("SELECT config_json FROM studio_streams WHERE slug = ?").bind(tplSlug).first();
      const baseCfg = tplRow ? parseJsonSafe(tplRow.config_json, {}) : {};
      baseCfg.slug = slug;
      baseCfg.newsletter = String(body.newsletter || slug.replace(/-/g, " ")).trim();
      baseCfg.owner = String(body.owner || "").trim();
      baseCfg.owner_site = String(body.owner_site || "").trim();
      baseCfg.description = String(body.description || "").trim();
      baseCfg.must_include = [];

      const now = new Date().toISOString();
      await env.DB.prepare("INSERT INTO studio_streams (slug, config_json, updated_at) VALUES (?, ?, ?)")
        .bind(slug, JSON.stringify(baseCfg), now)
        .run();
      const github = await commitStreamToGithub(env, slug, baseCfg, "create");
      return jsonResp({ ok: true, stream: baseCfg, updated_at: now, github }, 201);
    }

    if (path.startsWith("/api/streams/") && method === "GET") {
      const slug = validateSlug(decodeURIComponent(path.slice("/api/streams/".length)));
      const row = await env.DB.prepare("SELECT config_json, updated_at FROM studio_streams WHERE slug = ?").bind(slug).first();
      if (!row) return jsonResp({ error: `Stream not found: ${slug}` }, 404);
      const outRow = await env.DB.prepare(
        "SELECT cycles_json, open_build, guide_markdown, review_markdown, text_xml, podcast_xml FROM studio_outputs WHERE slug = ?"
      )
        .bind(slug)
        .first();
      return jsonResp({
        stream: parseJsonSafe(row.config_json, {}),
        cycles: parseJsonSafe(outRow?.cycles_json, []),
        open_build: outRow?.open_build || null,
        has_guide: Boolean(outRow?.guide_markdown),
        has_review: Boolean(outRow?.review_markdown),
        has_text_xml: Boolean(outRow?.text_xml),
        has_podcast_xml: Boolean(outRow?.podcast_xml),
        updated_at: row.updated_at,
      });
    }

    if (path.startsWith("/api/streams/") && method === "PUT") {
      const slug = validateSlug(decodeURIComponent(path.slice("/api/streams/".length)));
      const payload = await request.json();
      const cfg = payload?.stream && typeof payload.stream === "object" ? payload.stream : payload;
      cfg.slug = slug;
      const now = new Date().toISOString();
      await env.DB.prepare(
        "INSERT INTO studio_streams (slug, config_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(slug) DO UPDATE SET config_json=excluded.config_json, updated_at=excluded.updated_at"
      )
        .bind(slug, JSON.stringify(cfg), now)
        .run();
      const github = await commitStreamToGithub(env, slug, cfg, "update");
      return jsonResp({ ok: true, slug, updated_at: now, github });
    }

    if (path.startsWith("/api/outputs/") && method === "GET") {
      const slug = validateSlug(decodeURIComponent(path.slice("/api/outputs/".length)));
      const outRow = await env.DB.prepare("SELECT * FROM studio_outputs WHERE slug = ?").bind(slug).first();
      return jsonResp({
        guide_markdown: outRow?.guide_markdown || "",
        review_markdown: outRow?.review_markdown || "",
        text_xml: outRow?.text_xml || "",
        podcast_xml: outRow?.podcast_xml || "",
        issue_json: outRow?.issue_json || "",
        leaderboard: parseJsonSafe(outRow?.leaderboard_json, []),
      });
    }

    if (path === "/api/test-feed" && method === "POST") {
      const body = await request.json();
      const res = await testSingleFeed(String(body.url || "").trim(), Number(body.lookback_days || 30));
      return jsonResp({
        ok: res.ok,
        reason: res.reason,
        items_total: res.items_total,
        items_in_window: res.items_in_window,
        sample_titles: res.sample_titles,
      });
    }

    if (path === "/api/poll-preview" && method === "POST") {
      const body = await request.json();
      let cfg = body.stream;
      if (!cfg) {
        const slug = validateSlug(body.slug || DEFAULT_STREAM);
        const row = await env.DB.prepare("SELECT config_json FROM studio_streams WHERE slug = ?").bind(slug).first();
        cfg = row ? parseJsonSafe(row.config_json, {}) : {};
      }
      const days = Number(body.lookback_days || cfg?.defaults?.lookback_days || 14);
      const res = await pollPreview(cfg, days);
      return jsonResp(res);
    }

    if (path === "/api/seed-demo-cycle" && method === "POST") {
      const body = await request.json();
      const slug = validateSlug(body.slug || DEFAULT_STREAM);
      let cfg = body.stream;
      if (!cfg) {
        const row = await env.DB.prepare("SELECT config_json FROM studio_streams WHERE slug = ?").bind(slug).first();
        cfg = row ? parseJsonSafe(row.config_json, {}) : { slug };
      }
      const cstart = String(body.cycle_start || new Date().toISOString().slice(0, 10));
      const demoCycle = buildDemoCycle(cfg, cstart);
      const now = new Date().toISOString();

      const existingOut = await env.DB.prepare("SELECT cycles_json FROM studio_outputs WHERE slug = ?").bind(slug).first();
      const cycles = parseJsonSafe(existingOut?.cycles_json, []);
      if (!cycles.includes(cstart)) cycles.unshift(cstart);

      await env.DB.prepare(
        `INSERT INTO studio_outputs (slug, cycles_json, latest_cycle_date, latest_cycle_json, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(slug) DO UPDATE SET
           cycles_json=excluded.cycles_json,
           latest_cycle_date=excluded.latest_cycle_date,
           latest_cycle_json=excluded.latest_cycle_json,
           updated_at=excluded.updated_at`
      )
        .bind(slug, JSON.stringify(cycles), cstart, JSON.stringify(demoCycle), now)
        .run();
      return jsonResp({ ok: true, cycle_start: cstart });
    }

    if (path === "/api/what-if" && method === "POST") {
      const body = await request.json();
      const slug = validateSlug(body.slug || DEFAULT_STREAM);
      let cfg = body.stream;
      if (!cfg) {
        const row = await env.DB.prepare("SELECT config_json FROM studio_streams WHERE slug = ?").bind(slug).first();
        cfg = row ? parseJsonSafe(row.config_json, {}) : {};
      }
      const outRow = await env.DB.prepare("SELECT latest_cycle_json FROM studio_outputs WHERE slug = ?").bind(slug).first();
      if (!outRow?.latest_cycle_json) {
        return jsonResp(
          { error: "No saved cycle found for this stream yet. Click 'Load Sample Cycle' or sync a curation pass first." },
          404
        );
      }
      const cycleData = parseJsonSafe(outRow.latest_cycle_json, {});
      return jsonResp(runWhatIfJs(cycleData, cfg));
    }

    if (path === "/api/studio/sync" && method === "POST") {
      const body = await request.json();
      const now = new Date().toISOString();
      let streamsSynced = 0;
      let outputsSynced = 0;

      for (const s of body.streams || []) {
        const slug = validateSlug(s.slug);
        await env.DB.prepare(
          "INSERT INTO studio_streams (slug, config_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(slug) DO UPDATE SET config_json=excluded.config_json, updated_at=excluded.updated_at"
        )
          .bind(slug, JSON.stringify(s.config), now)
          .run();
        streamsSynced++;
      }

      for (const o of body.outputs || []) {
        const slug = validateSlug(o.slug);
        await env.DB.prepare(
          `INSERT INTO studio_outputs (
             slug, cycles_json, open_build, guide_markdown, review_markdown,
             text_xml, podcast_xml, issue_json, leaderboard_json,
             latest_cycle_date, latest_cycle_json, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(slug) DO UPDATE SET
             cycles_json=excluded.cycles_json,
             open_build=excluded.open_build,
             guide_markdown=excluded.guide_markdown,
             review_markdown=excluded.review_markdown,
             text_xml=excluded.text_xml,
             podcast_xml=excluded.podcast_xml,
             issue_json=excluded.issue_json,
             leaderboard_json=excluded.leaderboard_json,
             latest_cycle_date=excluded.latest_cycle_date,
             latest_cycle_json=excluded.latest_cycle_json,
             updated_at=excluded.updated_at`
        )
          .bind(
            slug,
            JSON.stringify(o.cycles || []),
            o.open_build || null,
            o.guide_markdown || "",
            o.review_markdown || "",
            o.text_xml || "",
            o.podcast_xml || "",
            o.issue_json || "",
            JSON.stringify(o.leaderboard || []),
            o.latest_cycle_date || null,
            o.latest_cycle_json ? JSON.stringify(o.latest_cycle_json) : null,
            now
          )
          .run();
        outputsSynced++;
      }
      return jsonResp({ ok: true, streams_synced: streamsSynced, outputs_synced: outputsSynced });
    }

    if (path === "/api/studio/export" && method === "GET") {
      const rows = (
        await env.DB.prepare("SELECT slug, config_json, updated_at FROM studio_streams ORDER BY slug ASC").all()
      ).results || [];
      return jsonResp({
        streams: rows.map((r) => ({
          slug: r.slug,
          config: parseJsonSafe(r.config_json, {}),
          updated_at: r.updated_at,
        })),
      });
    }

    return jsonResp({ error: "Not found" }, 404);
  } catch (err) {
    return jsonResp({ error: String(err?.message || err) }, 400);
  }
}
