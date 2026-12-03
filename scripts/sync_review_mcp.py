#!/usr/bin/env python3
"""Sync curated articles, podcasts, and Snipd-style audio clips to the Hosted Review MCP (Cloudflare Worker + D1)."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import urllib.request
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent


def _id_for(kind: str, key: str) -> str:
    return f"{kind}-{hashlib.sha256(key.encode('utf-8')).hexdigest()[:12]}"


def collect_items(stream: str, cycle_date: str, base_url: str) -> list[dict]:
    odir = REPO_ROOT / "out" / stream
    items: list[dict] = []

    cyc_path = odir / f"cycle-{cycle_date}.json"
    if cyc_path.exists():
        cyc = json.loads(cyc_path.read_text(encoding="utf-8"))
        for c in cyc.get("candidates") or []:
            sp = c.get("spine") or {}
            if not (c.get("selected") or (sp and not sp.get("reject"))):
                continue
            j = c.get("jev") or {}
            sc = c.get("sidecar") or {}
            psc = sc.get("primary_source_check") or {}
            is_pod = bool(c.get("media_url")) or c.get("platform") == "podcast"
            kind = "podcast" if is_pod else "article"
            url = c.get("canonical_url") or c.get("url") or ""
            items.append({
                "id": _id_for(kind, url),
                "cycle_date": cycle_date,
                "kind": kind,
                "title": c.get("title") or "(untitled)",
                "url": url,
                "source": c.get("source") or c.get("domain") or "",
                "author": c.get("author") or "",
                "category": sp.get("category") or j.get("classified_category") or "",
                "best_fit_reader": sc.get("best_fit_reader") or j.get("best_fit_reader") or "",
                "jev_prob": j.get("client_share_prob"),
                "llm_score": c.get("final_score"),
                "thesis": sp.get("thesis") or "",
                "why_it_matters": sp.get("novelty_claim") or sc.get("reader_why") or "",
                "pov_hooks": sc.get("pov_hooks") or [],
                "quotes": sp.get("best_quotes") or [],
                "primary_source_check": f"{psc.get('status','')}: {psc.get('notes','')}".strip(": "),
                "author_dossier": sc.get("author_dossier") or {},
                "social_draft": sc.get("social_draft") or "",
                "audio_clip_url": c.get("media_url") if is_pod else None,
                "deep_links": {"transcript_public_url": c.get("transcript_html_url") or c.get("transcript_url")},
            })

    clips_path = odir / f"clips-{cycle_date}.json"
    if clips_path.exists():
        cdata = json.loads(clips_path.read_text(encoding="utf-8"))
        for cl in cdata.get("clips") or []:
            clip_url = f"{base_url.rstrip('/')}/clips/{cl['clip_filename']}"
            items.append({
                "id": _id_for("clip", f"{cl['media_url']}:{cl['start_sec']}:{cl['end_sec']}"),
                "cycle_date": cycle_date,
                "kind": "clip",
                "title": f"[{cl['start_sec']//60:02d}:{cl['start_sec']%60:02d}–{cl['end_sec']//60:02d}:{cl['end_sec']%60:02d}] {cl['clip_title']}",
                "url": cl.get("apple_url") or cl.get("spotify_deep_url") or cl.get("transcript_public_url") or cl["media_url"],
                "source": cl.get("podcast_name") or "",
                "author": cl.get("episode_title") or "",
                "category": "podcast_clip",
                "best_fit_reader": "product_eng_leaders",
                "jev_prob": cl.get("jev_must_listen"),
                "llm_score": None,
                "thesis": cl.get("why_it_matters") or "",
                "why_it_matters": cl.get("why_it_matters") or "",
                "pov_hooks": [],
                "quotes": [cl["verbatim_quote"]] if cl.get("verbatim_quote") else [],
                "primary_source_check": f"Podcast clip from {cl.get('podcast_name')} ({cl.get('windows_scored', '?')} windows scored by Jev)",
                "author_dossier": {},
                "social_draft": "",
                "audio_clip_url": clip_url,
                "deep_links": {
                    "spotify_deep_url": cl.get("spotify_deep_url"),
                    "apple_url": cl.get("apple_url"),
                    "youtube_deep_url": cl.get("youtube_deep_url"),
                    "transcript_public_url": cl.get("transcript_public_url"),
                    "original_mp3_fragment": f"{cl['media_url']}#t={cl['start_sec']},{cl['end_sec']}",
                },
            })
    return items


def main() -> int:
    ap = argparse.ArgumentParser(description="Sync curated feed items to Hosted Review MCP")
    ap.add_argument("--stream", required=True, help="Stream slug under out/<stream>/")
    ap.add_argument("--cycle", required=True, help="Cycle date (YYYY-MM-DD)")
    ap.add_argument(
        "--feeds-base-url",
        default=os.environ.get("FILTERGEIST_FEEDS_URL", ""),
        help="Public feeds base URL (or set FILTERGEIST_FEEDS_URL)",
    )
    ap.add_argument(
        "--worker-url",
        default=os.environ.get("FILTERGEIST_WORKER_URL", ""),
        help="Hosted Worker base URL (or set FILTERGEIST_WORKER_URL)",
    )
    args = ap.parse_args()
    if not args.feeds_base_url:
        ap.error("--feeds-base-url or FILTERGEIST_FEEDS_URL is required")
    if not args.worker_url:
        ap.error("--worker-url or FILTERGEIST_WORKER_URL is required")

    token = (os.environ.get("REVIEW_MCP_TOKEN") or "").strip()
    if not token:
        raise RuntimeError("REVIEW_MCP_TOKEN is required.")

    items = collect_items(args.stream, args.cycle, args.feeds_base_url)
    req = urllib.request.Request(
        f"{args.worker_url.rstrip('/')}/api/sync",
        data=json.dumps({"items": items}).encode("utf-8"),
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
            "User-Agent": "filtergeist-review-sync/1.0",
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        print(resp.read().decode("utf-8"))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
