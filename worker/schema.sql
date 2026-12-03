CREATE TABLE IF NOT EXISTS review_items (
  id TEXT PRIMARY KEY,
  cycle_date TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  url TEXT NOT NULL,
  source TEXT,
  author TEXT,
  category TEXT,
  best_fit_reader TEXT,
  jev_prob REAL,
  llm_score REAL,
  thesis TEXT,
  why_it_matters TEXT,
  pov_hooks_json TEXT,
  quotes_json TEXT,
  primary_source_check TEXT,
  author_dossier_json TEXT,
  social_draft TEXT,
  audio_clip_url TEXT,
  deep_links_json TEXT,
  verdict TEXT NOT NULL DEFAULT 'unreviewed',
  feedback TEXT DEFAULT '',
  share_externally INTEGER NOT NULL DEFAULT 0,
  reviewed_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_review_items_verdict ON review_items(verdict);
CREATE INDEX IF NOT EXISTS idx_review_items_kind ON review_items(kind);
CREATE INDEX IF NOT EXISTS idx_review_items_cycle ON review_items(cycle_date);

CREATE TABLE IF NOT EXISTS studio_streams (
  slug TEXT PRIMARY KEY,
  config_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS studio_outputs (
  slug TEXT PRIMARY KEY,
  cycles_json TEXT NOT NULL DEFAULT '[]',
  open_build TEXT,
  guide_markdown TEXT DEFAULT '',
  review_markdown TEXT DEFAULT '',
  text_xml TEXT DEFAULT '',
  podcast_xml TEXT DEFAULT '',
  issue_json TEXT DEFAULT '',
  leaderboard_json TEXT NOT NULL DEFAULT '[]',
  latest_cycle_date TEXT,
  latest_cycle_json TEXT,
  updated_at TEXT NOT NULL
);
