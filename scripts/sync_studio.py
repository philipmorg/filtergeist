#!/usr/bin/env python3
"""Two-way sync between local streams/ + out/ and the hosted Filtergeist Studio (Cloudflare Worker + D1).

Usage:
  python3 scripts/sync_studio.py push   # Upload local streams/*.json and out/<slug>/* to hosted D1
  python3 scripts/sync_studio.py pull   # Download edited stream configs from hosted D1 back into streams/*.json
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.request
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT))

from filtergeist import STREAMS_DIR, list_streams, load_stream, out_dir_for, save_stream
from filtergeist.render import (
    GUIDE_NAME,
    LEADERBOARD_NAME,
    PODCAST_FEED_NAME,
    REVIEW_NAME,
    TEXT_FEED_NAME,
)
from filtergeist.scoring import top_leaderboard_rows


def _get_token() -> str:
    tok = (os.environ.get("CURATED_FEED_REVIEW_MCP_TOKEN") or os.environ.get("REVIEW_MCP_TOKEN") or "").strip()
    if not tok:
        raise RuntimeError("CURATED_FEED_REVIEW_MCP_TOKEN (or REVIEW_MCP_TOKEN) is required.")
    return tok


def _api_call(url: str, token: str, method: str = "GET", payload: dict | None = None) -> dict:
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers = {
        "Authorization": f"Bearer {token}",
        "Content-Type": "application/json",
        "User-Agent": "FiltergeistStudioSync/1.0",
    }
    cf_id = (os.environ.get("CF_ACCESS_CLIENT_ID") or "").strip()
    cf_sec = (os.environ.get("CF_ACCESS_CLIENT_SECRET") or "").strip()
    if cf_id and cf_sec:
        headers["CF-Access-Client-Id"] = cf_id
        headers["CF-Access-Client-Secret"] = cf_sec
    req = urllib.request.Request(
        url,
        data=data,
        headers=headers,
        method=method,
    )
    with urllib.request.urlopen(req, timeout=60) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _compact_cycle_for_whatif(cyc_path: Path) -> dict:
    """Trim heavy raw article text from cycle JSON so it stays compact in D1 while preserving all What-If fields."""
    raw = json.loads(cyc_path.read_text(encoding="utf-8"))
    compact_cands = []
    for c in raw.get("candidates") or []:
        trimmed = {
            k: c.get(k)
            for k in (
                "canonical_url",
                "url",
                "title",
                "author",
                "source",
                "published_at",
                "lane",
                "platform",
                "category_hint",
                "final_score",
                "selected",
                "publisher_kind",
                "spine",
                "jev",
            )
            if k in c
        }
        if c.get("text"):
            trimmed["text"] = str(c["text"])[:2500]
        compact_cands.append(trimmed)
    return {
        "stream": raw.get("stream"),
        "cycle_start": raw.get("cycle_start"),
        "candidates": compact_cands,
    }


def push_studio(worker_url: str, token: str, streams_only: bool = False) -> dict:
    streams_payload = []
    outputs_payload = []

    for meta in list_streams(STREAMS_DIR):
        slug = meta["slug"]
        cfg = load_stream(slug, STREAMS_DIR)
        streams_payload.append({"slug": slug, "config": cfg})

        if streams_only:
            continue

        odir = out_dir_for(slug, REPO_ROOT / "out")
        if not odir.is_dir():
            continue

        cycles = sorted((p.stem.removeprefix("cycle-") for p in odir.glob("cycle-*.json")), reverse=True)
        open_build = (odir / "CURRENT_BUILD").read_text(encoding="utf-8").strip() if (odir / "CURRENT_BUILD").is_file() else None
        guide = (odir / GUIDE_NAME).read_text(encoding="utf-8") if (odir / GUIDE_NAME).is_file() else ""
        review = (odir / REVIEW_NAME).read_text(encoding="utf-8") if (odir / REVIEW_NAME).is_file() else ""
        text_xml = (odir / TEXT_FEED_NAME).read_text(encoding="utf-8") if (odir / TEXT_FEED_NAME).is_file() else ""
        pod_xml = (odir / PODCAST_FEED_NAME).read_text(encoding="utf-8") if (odir / PODCAST_FEED_NAME).is_file() else ""
        issue_jsons = sorted(odir.glob("issue-*.json"), reverse=True)
        latest_issue_json = issue_jsons[0].read_text(encoding="utf-8") if issue_jsons else ""
        lb_rows = top_leaderboard_rows(odir / LEADERBOARD_NAME, limit=25) if (odir / LEADERBOARD_NAME).is_file() else []

        latest_cycle_date = cycles[0] if cycles else None
        latest_cycle_json = None
        if latest_cycle_date:
            cyc_path = odir / f"cycle-{latest_cycle_date}.json"
            if cyc_path.is_file():
                latest_cycle_json = _compact_cycle_for_whatif(cyc_path)

        outputs_payload.append({
            "slug": slug,
            "cycles": cycles,
            "open_build": open_build,
            "guide_markdown": guide,
            "review_markdown": review[:180_000],
            "text_xml": text_xml,
            "podcast_xml": pod_xml,
            "issue_json": latest_issue_json[:180_000],
            "leaderboard": lb_rows,
            "latest_cycle_date": latest_cycle_date,
            "latest_cycle_json": latest_cycle_json,
        })

    return _api_call(
        f"{worker_url.rstrip('/')}/api/studio/sync",
        token,
        method="POST",
        payload={"streams": streams_payload, "outputs": outputs_payload},
    )


def pull_studio(worker_url: str, token: str) -> list[str]:
    data = _api_call(f"{worker_url.rstrip('/')}/api/studio/export", token, method="GET")
    saved = []
    for item in data.get("streams") or []:
        slug = item["slug"]
        cfg = item["config"]
        cfg["slug"] = slug
        path = save_stream(cfg, STREAMS_DIR)
        saved.append(str(path))
    return saved


def main() -> int:
    ap = argparse.ArgumentParser(description="Two-way sync for hosted Filtergeist Studio")
    ap.add_argument("action", choices=["push", "pull"])
    ap.add_argument(
        "--worker-url",
        default=os.environ.get("FILTERGEIST_WORKER_URL", ""),
        help="Hosted Worker base URL (or set FILTERGEIST_WORKER_URL)",
    )
    ap.add_argument("--streams-only", action="store_true", help="For push: sync stream configs only")
    args = ap.parse_args()
    if not args.worker_url:
        ap.error("--worker-url or FILTERGEIST_WORKER_URL is required")

    token = _get_token()
    if args.action == "push":
        res = push_studio(args.worker_url, token, streams_only=args.streams_only)
        print(json.dumps(res))
    else:
        saved = pull_studio(args.worker_url, token)
        print(json.dumps({"ok": True, "pulled": saved}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
