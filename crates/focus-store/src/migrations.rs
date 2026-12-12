pub const SCHEMA: &str = r"
CREATE TABLE IF NOT EXISTS blocklist_domains (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    domain TEXT NOT NULL UNIQUE,
    updated_at INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS whitelist_domains (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    domain TEXT NOT NULL UNIQUE,
    updated_at INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS domain_tombstones (
    list TEXT NOT NULL,
    domain TEXT NOT NULL,
    deleted_at INTEGER NOT NULL,
    PRIMARY KEY (list, domain)
);

CREATE TABLE IF NOT EXISTS presets (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    mode TEXT NOT NULL,
    duration_minutes INTEGER NOT NULL,
    blocklist_json TEXT NOT NULL DEFAULT '[]',
    whitelist_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    preset_id TEXT,
    mode TEXT NOT NULL,
    started_at TEXT NOT NULL,
    ended_at TEXT,
    planned_duration_sec INTEGER NOT NULL,
    status TEXT NOT NULL,
    blocklist_snapshot TEXT NOT NULL DEFAULT '[]',
    whitelist_snapshot TEXT NOT NULL DEFAULT '[]',
    app_block_targets_snapshot TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS app_block_targets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    target_kind TEXT NOT NULL,
    target_value TEXT NOT NULL COLLATE NOCASE,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(target_kind, target_value)
);

CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS schedules (
    id TEXT PRIMARY KEY,
    start_time TEXT NOT NULL,
    end_time TEXT NOT NULL,
    mode TEXT NOT NULL,
    days_of_week TEXT NOT NULL DEFAULT '[]',
    ends_on TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

";

pub const SEED_PRESETS: &[(&str, &str, u32, &str)] = &[
    (
        "Deep Work",
        "blocklist",
        25,
        r#"["youtube.com","reddit.com","instagram.com","twitter.com","tiktok.com"]"#,
    ),
    (
        "Study",
        "blocklist",
        50,
        r#"["youtube.com","reddit.com","instagram.com"]"#,
    ),
    ("Offline Focus", "lockdown", 30, "[]"),
];
