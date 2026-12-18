use crate::codec;
use crate::error::StoreError;
use crate::migrations::{SCHEMA, SEED_PRESETS};
use chrono::{DateTime, Utc};
use focus_core::protocol::DomainEntry;
use focus_core::{
    normalize_domain_or_wildcard, AppBlockEntry, AppBlockTarget, Preset, Schedule, Session,
    SessionMode, TemporaryAllowRecord,
};
use rusqlite::{params, Connection, OptionalExtension};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI64, Ordering};
use uuid::Uuid;

/// Every setting default is declared here and nowhere else. `migrate` seeds
/// these rows; the getters fall back to them when a row is missing.
const SETTING_DEFAULTS: &[(&str, &str)] = &[
    ("os_allowlist_enabled", "true"),
    ("stop_challenge_lockdown", "true"),
    ("stop_challenge_focus", "false"),
];

/// Ceiling on the blocklist and the whitelist. Comfortably inside Chrome's
/// documented 30,000 dynamic-rule ceiling at two rules per entry, and inside the
/// 1 MiB frame the native-messaging bridge carries the policy snapshot in.
pub const MAX_LIST_ENTRIES: usize = 2000;

pub struct FocusStore {
    conn: Connection,
    path: PathBuf,
    last_default_ts: AtomicI64,
}

impl FocusStore {
    pub fn open(path: impl AsRef<Path>) -> Result<Self, StoreError> {
        let path = path.as_ref();
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        // Opening can succeed while the first write (the schema pass) fails:
        // SQLite only touches the journal once it has something to write.
        match Self::open_store(path) {
            Ok(store) => Ok(store),
            Err(error) if is_journal_permission_error(&error) => {
                recover_journal_owned_by_another_account(path)?;
                Self::open_store(path)
            }
            Err(error) => Err(error),
        }
    }

    fn open_store(path: &Path) -> Result<Self, StoreError> {
        let conn = Self::connect(path)?;
        let store = Self {
            conn,
            path: path.to_path_buf(),
            last_default_ts: AtomicI64::new(0),
        };
        store.migrate()?;
        Ok(store)
    }

    fn connect(path: &Path) -> Result<Connection, StoreError> {
        let conn = Connection::open(path)?;
        conn.execute_batch(
            "PRAGMA foreign_keys = ON;
             PRAGMA journal_mode = WAL;
             PRAGMA busy_timeout = 5000;",
        )?;
        Ok(conn)
    }

    pub fn default_path() -> PathBuf {
        PathBuf::from(std::env::var("PROGRAMDATA").unwrap_or_else(|_| "C:\\ProgramData".into()))
            .join("FocusBlock")
            .join("data.db")
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    fn migrate(&self) -> Result<(), StoreError> {
        self.conn.execute_batch(SCHEMA)?;
        self.add_domain_updated_at_column("blocklist_domains")?;
        self.add_domain_updated_at_column("whitelist_domains")?;
        self.add_sessions_app_target_snapshot_column()?;
        self.add_sessions_scheduled_schedule_id_column()?;
        self.add_sessions_temporary_allows_column()?;
        self.add_sessions_temp_allow_count_column()?;
        // Migrate and purge legacy folder targets so only executable and package remain
        self.conn.execute(
            "DELETE FROM app_block_targets WHERE target_kind = 'folder'",
            [],
        )?;

        let count: i64 = self
            .conn
            .query_row("SELECT COUNT(*) FROM presets", [], |r| r.get(0))?;
        // Seed exactly once, tracked in settings: a user who deletes every
        // preset must not see the samples reappear on the next start.
        let seeded: Option<String> = self
            .conn
            .query_row(
                "SELECT value FROM settings WHERE key = 'presets_seeded'",
                [],
                |r| r.get(0),
            )
            .optional()?;
        if seeded.as_deref() != Some("1") {
            if count == 0 {
                for (name, mode, duration, blocklist) in SEED_PRESETS {
                    let id = Uuid::new_v4();
                    self.conn.execute(
                        "INSERT INTO presets (id, name, mode, duration_minutes, blocklist_json) VALUES (?1, ?2, ?3, ?4, ?5)",
                        params![id.to_string(), name, mode, duration, blocklist],
                    )?;
                }
            }
            self.set_setting("presets_seeded", "1")?;
        }

        for (key, value) in SETTING_DEFAULTS {
            self.set_default_setting(key, value)?;
        }
        Ok(())
    }

    fn set_default_setting(&self, key: &str, value: &str) -> Result<(), StoreError> {
        self.conn.execute(
            "INSERT OR IGNORE INTO settings (key, value) VALUES (?1, ?2)",
            params![key, value],
        )?;
        Ok(())
    }

    pub fn get_setting(&self, key: &str) -> Result<Option<String>, StoreError> {
        let value = self.conn.query_row(
            "SELECT value FROM settings WHERE key = ?1",
            params![key],
            |r| r.get::<_, String>(0),
        );
        match value {
            Ok(v) => Ok(Some(v)),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(e) => Err(e.into()),
        }
    }

    pub fn get_setting_bool(&self, key: &str) -> Result<bool, StoreError> {
        match self.get_setting(key)? {
            Some(value) => Ok(value == "true"),
            // Declared default wins when no row exists; real DB errors above propagate.
            None => Ok(SETTING_DEFAULTS
                .iter()
                .find(|(k, _)| *k == key)
                .map(|(_, v)| *v == "true")
                .unwrap_or(false)),
        }
    }

    /// Numeric settings have no declared defaults yet; missing rows read as 0.
    pub fn get_setting_u64(&self, key: &str) -> Result<u64, StoreError> {
        match self.get_setting(key)? {
            Some(value) => Ok(value.parse().unwrap_or(0)),
            None => Ok(0),
        }
    }

    pub fn set_setting(&self, key: &str, value: &str) -> Result<(), StoreError> {
        self.conn.execute(
            "INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )?;
        Ok(())
    }

    // ── Domain lists ─────────────────────────────────────────────────────────
    //
    // Blocklist and whitelist share one implementation; the table is the only
    // difference between them. Public methods keep their names so callers and
    // the IPC surface are untouched.

    /// Generates a monotonic millisecond timestamp for internal/test convenience
    /// wrappers so sequential calls within the same millisecond remain ordered.
    fn next_default_ts(&self) -> i64 {
        let now = Utc::now().timestamp_millis();
        let mut prev = self.last_default_ts.load(Ordering::Relaxed);
        loop {
            let next = now.max(prev + 1);
            match self.last_default_ts.compare_exchange_weak(
                prev,
                next,
                Ordering::SeqCst,
                Ordering::Relaxed,
            ) {
                Ok(_) => return next,
                Err(actual) => prev = actual,
            }
        }
    }

    fn list_domains_in(&self, table: &'static str) -> Result<Vec<DomainEntry>, StoreError> {
        let mut stmt = self
            .conn
            .prepare(&format!("SELECT id, domain FROM {table} ORDER BY domain"))?;
        let mut rows = stmt.query([])?;
        let mut entries = Vec::new();
        while let Some(row) = rows.next()? {
            entries.push(DomainEntry {
                id: row.get(0)?,
                domain: row.get(1)?,
            });
        }
        Ok(entries)
    }

    // Tombstones are retained without TTL/count eviction because the Chrome
    // extension's offline sync queue has no expiry: pruning a tombstone could
    // let an older queued add resurrect a removed domain. Growth is bounded to
    // at most one small row per distinct removed domain string.
    fn add_domain_to_at(
        &self,
        table: &'static str,
        domain: &str,
        client_ts: i64,
    ) -> Result<i64, StoreError> {
        let domain = normalize_domain_or_wildcard(domain)
            .ok_or_else(|| StoreError::Message("invalid domain".into()))?;
        let tx = self.conn.unchecked_transaction()?;

        let existing: Option<(i64, i64)> = tx
            .query_row(
                &format!("SELECT id, updated_at FROM {table} WHERE domain = ?1"),
                params![&domain],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        let tombstone_ts: Option<i64> = tx
            .query_row(
                "SELECT deleted_at FROM domain_tombstones WHERE list = ?1 AND domain = ?2",
                params![table, &domain],
                |row| row.get(0),
            )
            .optional()?;

        if let Some((existing_id, existing_updated_at)) = existing {
            if client_ts <= existing_updated_at
                || tombstone_ts.is_some_and(|deleted_at| client_ts < deleted_at)
            {
                tx.commit()?;
                return Ok(existing_id);
            }
            tx.execute(
                &format!("UPDATE {table} SET updated_at = ?2 WHERE id = ?1"),
                params![existing_id, client_ts],
            )?;
            tx.execute(
                "DELETE FROM domain_tombstones WHERE list = ?1 AND domain = ?2",
                params![table, &domain],
            )?;
            tx.commit()?;
            return Ok(existing_id);
        }

        if tombstone_ts.is_some_and(|deleted_at| client_ts < deleted_at) {
            // Stale add suppressed by a newer removal tombstone.
            tx.commit()?;
            return Ok(0);
        }

        // A list has a hard ceiling. Two Chrome rules are generated per entry, so
        // an unbounded list both pushes the policy snapshot past the 1 MiB
        // native-messaging frame cap and, in the browser, walks the whole bridge
        // off Chrome's dynamic-rule ceiling (FB-SEC-006, FB-SEC-011).
        let count: i64 = tx.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
            row.get(0)
        })?;
        if count >= MAX_LIST_ENTRIES as i64 {
            return Err(StoreError::Message(format!(
                "this list is limited to {MAX_LIST_ENTRIES} entries"
            )));
        }

        tx.execute(
            &format!("INSERT INTO {table} (domain, updated_at) VALUES (?1, ?2)"),
            params![&domain, client_ts],
        )?;
        let id = tx.last_insert_rowid();
        tx.execute(
            "DELETE FROM domain_tombstones WHERE list = ?1 AND domain = ?2",
            params![table, &domain],
        )?;
        tx.commit()?;
        Ok(id)
    }

    fn apply_domain_removal(
        tx: &rusqlite::Transaction<'_>,
        table: &'static str,
        domain: &str,
        row_updated_at: Option<i64>,
        client_ts: i64,
    ) -> Result<(), StoreError> {
        let tombstone_ts: Option<i64> = tx
            .query_row(
                "SELECT deleted_at FROM domain_tombstones WHERE list = ?1 AND domain = ?2",
                params![table, domain],
                |row| row.get(0),
            )
            .optional()?;
        if row_updated_at.is_some_and(|updated_at| client_ts <= updated_at)
            || tombstone_ts.is_some_and(|deleted_at| client_ts <= deleted_at)
        {
            return Ok(());
        }
        tx.execute(
            &format!("DELETE FROM {table} WHERE domain = ?1"),
            params![domain],
        )?;
        tx.execute(
            "INSERT INTO domain_tombstones (list, domain, deleted_at) VALUES (?1, ?2, ?3)
             ON CONFLICT(list, domain) DO UPDATE SET deleted_at = excluded.deleted_at",
            params![table, domain, client_ts],
        )?;
        Ok(())
    }

    fn remove_domain_from_at(
        &self,
        table: &'static str,
        id: i64,
        client_ts: i64,
    ) -> Result<(), StoreError> {
        let tx = self.conn.unchecked_transaction()?;
        let row: Option<(String, i64)> = tx
            .query_row(
                &format!("SELECT domain, updated_at FROM {table} WHERE id = ?1"),
                params![id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        if let Some((domain, updated_at)) = row {
            Self::apply_domain_removal(&tx, table, &domain, Some(updated_at), client_ts)?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Delete by the normalized domain string. Browser mutations know the
    /// domain they displayed, never the database primary key, so matching on
    /// the same normalization used by `add_domain_to_at` is the only safe target.
    fn remove_domain_value_from_at(
        &self,
        table: &'static str,
        domain: &str,
        client_ts: i64,
    ) -> Result<(), StoreError> {
        let domain = normalize_domain_or_wildcard(domain)
            .ok_or_else(|| StoreError::Message("invalid domain".into()))?;
        let tx = self.conn.unchecked_transaction()?;
        let row_updated_at: Option<i64> = tx
            .query_row(
                &format!("SELECT updated_at FROM {table} WHERE domain = ?1"),
                params![&domain],
                |row| row.get(0),
            )
            .optional()?;
        Self::apply_domain_removal(&tx, table, &domain, row_updated_at, client_ts)?;
        tx.commit()?;
        Ok(())
    }

    pub fn list_blocklist(&self) -> Result<Vec<DomainEntry>, StoreError> {
        self.list_domains_in("blocklist_domains")
    }

    pub fn add_blocklist_at(&self, domain: &str, client_ts: i64) -> Result<i64, StoreError> {
        self.add_domain_to_at("blocklist_domains", domain, client_ts)
    }

    pub fn remove_blocklist_at(&self, id: i64, client_ts: i64) -> Result<(), StoreError> {
        self.remove_domain_from_at("blocklist_domains", id, client_ts)
    }

    pub fn remove_blocklist_domain_at(
        &self,
        domain: &str,
        client_ts: i64,
    ) -> Result<(), StoreError> {
        self.remove_domain_value_from_at("blocklist_domains", domain, client_ts)
    }

    /// Convenience helper for internal/test callers without an explicit timestamp.
    /// Assigns a monotonic current timestamp; service IPC handlers call `add_blocklist_at`.
    pub fn add_blocklist(&self, domain: &str) -> Result<i64, StoreError> {
        self.add_blocklist_at(domain, self.next_default_ts())
    }

    /// Convenience helper for internal/test callers without an explicit timestamp.
    /// Assigns a monotonic current timestamp; service IPC handlers call `remove_blocklist_at`.
    pub fn remove_blocklist(&self, id: i64) -> Result<(), StoreError> {
        self.remove_blocklist_at(id, self.next_default_ts())
    }

    /// Convenience helper for internal/test callers without an explicit timestamp.
    /// Assigns a monotonic current timestamp; service IPC handlers call `remove_blocklist_domain_at`.
    pub fn remove_blocklist_domain(&self, domain: &str) -> Result<(), StoreError> {
        self.remove_blocklist_domain_at(domain, self.next_default_ts())
    }

    pub fn list_app_block_targets(&self) -> Result<Vec<AppBlockEntry>, StoreError> {
        let mut stmt = self
            .conn
            .prepare("SELECT id, target_kind, target_value FROM app_block_targets ORDER BY id")?;
        let rows = stmt.query_map([], |row| {
            let id: i64 = row.get(0)?;
            let kind: String = row.get(1)?;
            let value: String = row.get(2)?;
            let target = AppBlockTarget::from_storage(&kind, value).map_err(|message| {
                rusqlite::Error::FromSqlConversionFailure(
                    1,
                    rusqlite::types::Type::Text,
                    Box::new(std::io::Error::new(
                        std::io::ErrorKind::InvalidData,
                        message,
                    )),
                )
            })?;
            Ok(AppBlockEntry { id, target })
        })?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    pub fn app_block_targets(&self) -> Result<Vec<AppBlockTarget>, StoreError> {
        Ok(self
            .list_app_block_targets()?
            .into_iter()
            .map(|entry| entry.target)
            .collect())
    }

    pub fn add_app_block_target(&self, target: &AppBlockTarget) -> Result<i64, StoreError> {
        let target = target.normalized().map_err(StoreError::Message)?;
        let (kind, value) = target.storage_parts();
        self.conn.execute(
            "INSERT OR IGNORE INTO app_block_targets (target_kind, target_value) VALUES (?1, ?2)",
            params![kind, value],
        )?;

        self.conn
            .query_row(
                "SELECT id FROM app_block_targets WHERE target_kind = ?1 AND target_value = ?2",
                params![kind, value],
                |row| row.get(0),
            )
            .map_err(StoreError::from)
    }

    pub fn remove_app_block_target(&self, id: i64) -> Result<(), StoreError> {
        self.conn
            .execute("DELETE FROM app_block_targets WHERE id = ?1", params![id])?;
        Ok(())
    }

    pub fn list_whitelist(&self) -> Result<Vec<DomainEntry>, StoreError> {
        self.list_domains_in("whitelist_domains")
    }

    pub fn add_whitelist_at(&self, domain: &str, client_ts: i64) -> Result<i64, StoreError> {
        self.add_domain_to_at("whitelist_domains", domain, client_ts)
    }

    pub fn remove_whitelist_at(&self, id: i64, client_ts: i64) -> Result<(), StoreError> {
        self.remove_domain_from_at("whitelist_domains", id, client_ts)
    }

    pub fn remove_whitelist_domain_at(
        &self,
        domain: &str,
        client_ts: i64,
    ) -> Result<(), StoreError> {
        self.remove_domain_value_from_at("whitelist_domains", domain, client_ts)
    }

    /// Convenience helper for internal/test callers without an explicit timestamp.
    /// Assigns a monotonic current timestamp; service IPC handlers call `add_whitelist_at`.
    pub fn add_whitelist(&self, domain: &str) -> Result<i64, StoreError> {
        self.add_whitelist_at(domain, self.next_default_ts())
    }

    /// Convenience helper for internal/test callers without an explicit timestamp.
    /// Assigns a monotonic current timestamp; service IPC handlers call `remove_whitelist_at`.
    pub fn remove_whitelist(&self, id: i64) -> Result<(), StoreError> {
        self.remove_whitelist_at(id, self.next_default_ts())
    }

    /// Convenience helper for internal/test callers without an explicit timestamp.
    /// Assigns a monotonic current timestamp; service IPC handlers call `remove_whitelist_domain_at`.
    pub fn remove_whitelist_domain(&self, domain: &str) -> Result<(), StoreError> {
        self.remove_whitelist_domain_at(domain, self.next_default_ts())
    }

    pub fn blocklist_domains(&self) -> Result<Vec<String>, StoreError> {
        Ok(self
            .list_blocklist()?
            .into_iter()
            .map(|d| d.domain)
            .collect())
    }

    pub fn whitelist_domains(&self) -> Result<Vec<String>, StoreError> {
        Ok(self
            .list_whitelist()?
            .into_iter()
            .map(|d| d.domain)
            .collect())
    }

    pub fn list_presets(&self) -> Result<Vec<Preset>, StoreError> {
        let mut stmt = self.conn.prepare(
            "SELECT id, name, mode, duration_minutes, blocklist_json, whitelist_json FROM presets ORDER BY name",
        )?;
        let mut rows = stmt.query([])?;
        let mut presets = Vec::new();
        while let Some(row) = rows.next()? {
            match row_to_preset(row) {
                Ok(preset) => presets.push(preset),
                Err(StoreError::CorruptRow(message)) => {
                    // Skip the broken row, keep the rest of the list usable.
                    tracing::warn!(reason = %message, "preset row corrupt, skipping it");
                    continue;
                }
                Err(e) => return Err(e),
            }
        }
        Ok(presets)
    }

    fn sanitize_preset_domains(
        list_name: &str,
        domains: Vec<String>,
    ) -> Result<Vec<String>, StoreError> {
        let mut seen = std::collections::HashSet::with_capacity(domains.len());
        let mut normalized = Vec::with_capacity(domains.len());
        for raw in domains {
            let domain = normalize_domain_or_wildcard(&raw).ok_or_else(|| {
                StoreError::Message(format!("invalid domain in {list_name}: {raw}"))
            })?;
            if seen.insert(domain.clone()) {
                if normalized.len() >= MAX_LIST_ENTRIES {
                    return Err(StoreError::Message(format!(
                        "{list_name} is limited to {MAX_LIST_ENTRIES} entries"
                    )));
                }
                normalized.push(domain);
            }
        }
        Ok(normalized)
    }

    pub fn create_preset(
        &self,
        name: &str,
        mode: SessionMode,
        duration_minutes: u32,
        blocklist: Vec<String>,
        whitelist: Vec<String>,
    ) -> Result<Preset, StoreError> {
        let blocklist = Self::sanitize_preset_domains("blocklist", blocklist)?;
        let whitelist = Self::sanitize_preset_domains("whitelist", whitelist)?;
        let preset = Preset {
            id: Uuid::new_v4(),
            name: name.to_string(),
            mode,
            duration_minutes,
            blocklist: blocklist.clone(),
            whitelist: whitelist.clone(),
        };
        let mode_str = codec::encode_mode(mode);
        self.conn.execute(
            "INSERT INTO presets (id, name, mode, duration_minutes, blocklist_json, whitelist_json) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                preset.id.to_string(),
                preset.name,
                mode_str,
                preset.duration_minutes,
                codec::encode_domain_list(&blocklist),
                codec::encode_domain_list(&whitelist),
            ],
        )?;
        Ok(preset)
    }

    pub fn delete_preset(&self, id: Uuid) -> Result<(), StoreError> {
        let deleted = self
            .conn
            .execute("DELETE FROM presets WHERE id = ?1", params![id.to_string()])?;
        if deleted == 0 {
            return Err(StoreError::Message("preset not found".into()));
        }
        Ok(())
    }

    pub fn get_preset(&self, id: Uuid) -> Result<Option<Preset>, StoreError> {
        let mut stmt = self.conn.prepare(
            "SELECT id, name, mode, duration_minutes, blocklist_json, whitelist_json FROM presets WHERE id = ?1",
        )?;
        let mut rows = stmt.query(params![id.to_string()])?;
        if let Some(row) = rows.next()? {
            Ok(Some(row_to_preset(row)?))
        } else {
            Ok(None)
        }
    }

    pub fn save_session(&self, session: &Session) -> Result<(), StoreError> {
        let mode_str = codec::encode_mode(session.mode);
        let status_str = codec::encode_status(session.status);
        self.conn.execute(
            "INSERT OR REPLACE INTO sessions (id, preset_id, mode, started_at, ended_at, planned_duration_sec, status, blocklist_snapshot, whitelist_snapshot, app_block_targets_snapshot, scheduled_schedule_id, temporary_allows, temp_allow_count) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
            params![
                session.id.to_string(),
                session.preset_id.map(|id| id.to_string()),
                mode_str,
                session.started_at.to_rfc3339(),
                session.ended_at.map(|t| t.to_rfc3339()),
                i64::try_from(session.planned_duration_sec).map_err(|_| {
                    StoreError::Message("planned_duration_sec exceeds SQLite INTEGER range".into())
                })?,
                status_str,
                serde_json::to_string(&session.blocklist_snapshot)?,
                serde_json::to_string(&session.whitelist_snapshot)?,
                serde_json::to_string(&session.app_block_targets_snapshot)?,
                session.scheduled_schedule_id,
                serde_json::to_string(&session.temporary_allows)?,
                i64::from(session.temp_allow_count),
            ],
        )?;
        Ok(())
    }

    pub fn get_active_session(&self) -> Result<Option<Session>, StoreError> {
        let mut stmt = self.conn.prepare(
            "SELECT id, preset_id, mode, started_at, ended_at, planned_duration_sec, status, blocklist_snapshot, whitelist_snapshot, app_block_targets_snapshot, scheduled_schedule_id, temporary_allows, temp_allow_count FROM sessions WHERE status = 'active' ORDER BY started_at DESC LIMIT 1",
        )?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            match row_to_session(row) {
                Ok(session) => return Ok(Some(session)),
                Err(StoreError::CorruptRow(message)) => {
                    tracing::warn!(reason = %message, "active session row corrupt, treating as none");
                    continue;
                }
                Err(e) => return Err(e),
            }
        }
        Ok(None)
    }

    pub fn list_history(&self, limit: u32) -> Result<Vec<Session>, StoreError> {
        let mut stmt = self.conn.prepare(
            "SELECT id, preset_id, mode, started_at, ended_at, planned_duration_sec, status, blocklist_snapshot, whitelist_snapshot, app_block_targets_snapshot, scheduled_schedule_id, temporary_allows, temp_allow_count FROM sessions WHERE status != 'active' ORDER BY started_at DESC LIMIT ?1",
        )?;
        let mut rows = stmt.query(params![limit])?;
        let mut sessions = Vec::new();
        while let Some(row) = rows.next()? {
            match row_to_session(row) {
                Ok(session) => sessions.push(session),
                // Skip the broken row, keep the rest of the history usable.
                Err(StoreError::CorruptRow(message)) => {
                    tracing::warn!(reason = %message, "history row corrupt, skipping it");
                    continue;
                }
                Err(e) => return Err(e),
            }
        }
        Ok(sessions)
    }

    pub fn clear_history(&self) -> Result<(), StoreError> {
        self.conn
            .execute("DELETE FROM sessions WHERE status != 'active'", [])?;
        Ok(())
    }

    /// Existing installations predate app blocking. SQLite's `CREATE TABLE IF
    /// NOT EXISTS` does not add new columns, so make that upgrade explicit and
    /// idempotent before any session is read or written.
    pub fn list_schedules(&self) -> Result<Vec<Schedule>, StoreError> {
        let mut stmt = self.conn.prepare(
            "SELECT id, start_time, end_time, mode, days_of_week, ends_on FROM schedules ORDER BY start_time, id",
        )?;
        let mut rows = stmt.query([])?;
        let mut schedules = Vec::new();
        while let Some(row) = rows.next()? {
            match row_to_schedule(row) {
                Ok(schedule) => schedules.push(schedule),
                Err(StoreError::CorruptRow(message)) => {
                    tracing::warn!(reason = %message, "schedule row corrupt, skipping it");
                    continue;
                }
                Err(e) => return Err(e),
            }
        }
        Ok(schedules)
    }

    pub fn create_schedule(&self, schedule: &Schedule) -> Result<(), StoreError> {
        let mode_str = codec::encode_mode(schedule.mode);
        let days_json = serde_json::to_string(&schedule.days_of_week)?;
        self.conn.execute(
            "INSERT INTO schedules (id, start_time, end_time, mode, days_of_week, ends_on) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                schedule.id,
                schedule.start_time,
                schedule.end_time,
                mode_str,
                days_json,
                schedule.ends_on,
            ],
        )?;
        Ok(())
    }

    pub fn update_schedule(&self, schedule: &Schedule) -> Result<(), StoreError> {
        let mode_str = codec::encode_mode(schedule.mode);
        let days_json = serde_json::to_string(&schedule.days_of_week)?;
        let rows_affected = self.conn.execute(
            "UPDATE schedules SET start_time = ?2, end_time = ?3, mode = ?4, days_of_week = ?5, ends_on = ?6 WHERE id = ?1",
            params![
                schedule.id,
                schedule.start_time,
                schedule.end_time,
                mode_str,
                days_json,
                schedule.ends_on,
            ],
        )?;
        if rows_affected == 0 {
            return Err(StoreError::Message(format!(
                "schedule not found: {}",
                schedule.id
            )));
        }
        Ok(())
    }

    pub fn delete_schedule(&self, id: &str) -> Result<(), StoreError> {
        self.conn
            .execute("DELETE FROM schedules WHERE id = ?1", params![id])?;
        Ok(())
    }

    pub fn get_schedule(&self, id: &str) -> Result<Option<Schedule>, StoreError> {
        let mut stmt = self.conn.prepare(
            "SELECT id, start_time, end_time, mode, days_of_week, ends_on FROM schedules WHERE id = ?1",
        )?;
        let mut rows = stmt.query(params![id])?;
        if let Some(row) = rows.next()? {
            Ok(Some(row_to_schedule(row)?))
        } else {
            Ok(None)
        }
    }

    fn add_domain_updated_at_column(&self, table: &str) -> Result<(), StoreError> {
        let mut stmt = self.conn.prepare(&format!("PRAGMA table_info({table})"))?;
        let columns = stmt
            .query_map([], |row| row.get::<_, String>(1))?
            .collect::<Result<Vec<_>, _>>()?;

        if !columns.iter().any(|column| column == "updated_at") {
            self.conn.execute_batch(&format!(
                "ALTER TABLE {table} ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;"
            ))?;
        }
        Ok(())
    }

    fn add_sessions_scheduled_schedule_id_column(&self) -> Result<(), StoreError> {
        let mut stmt = self.conn.prepare("PRAGMA table_info(sessions)")?;
        let columns = stmt
            .query_map([], |row| row.get::<_, String>(1))?
            .collect::<Result<Vec<_>, _>>()?;

        if !columns
            .iter()
            .any(|column| column == "scheduled_schedule_id")
        {
            self.conn
                .execute_batch("ALTER TABLE sessions ADD COLUMN scheduled_schedule_id TEXT;")?;
        }
        Ok(())
    }

    fn add_sessions_app_target_snapshot_column(&self) -> Result<(), StoreError> {
        let mut stmt = self.conn.prepare("PRAGMA table_info(sessions)")?;
        let columns = stmt
            .query_map([], |row| row.get::<_, String>(1))?
            .collect::<Result<Vec<_>, _>>()?;

        if !columns
            .iter()
            .any(|column| column == "app_block_targets_snapshot")
        {
            self.conn.execute_batch(
                "ALTER TABLE sessions ADD COLUMN app_block_targets_snapshot TEXT NOT NULL DEFAULT '[]';",
            )?;
        }
        Ok(())
    }

    fn add_sessions_temporary_allows_column(&self) -> Result<(), StoreError> {
        let mut stmt = self.conn.prepare("PRAGMA table_info(sessions)")?;
        let columns = stmt
            .query_map([], |row| row.get::<_, String>(1))?
            .collect::<Result<Vec<_>, _>>()?;

        if !columns.iter().any(|column| column == "temporary_allows") {
            self.conn.execute_batch(
                "ALTER TABLE sessions ADD COLUMN temporary_allows TEXT NOT NULL DEFAULT '[]';",
            )?;
        }
        Ok(())
    }

    fn add_sessions_temp_allow_count_column(&self) -> Result<(), StoreError> {
        let mut stmt = self.conn.prepare("PRAGMA table_info(sessions)")?;
        let columns = stmt
            .query_map([], |row| row.get::<_, String>(1))?
            .collect::<Result<Vec<_>, _>>()?;

        if !columns.iter().any(|column| column == "temp_allow_count") {
            self.conn.execute_batch(
                "ALTER TABLE sessions ADD COLUMN temp_allow_count INTEGER NOT NULL DEFAULT 0;",
            )?;
        }
        Ok(())
    }
}

fn row_to_preset(row: &rusqlite::Row<'_>) -> Result<Preset, StoreError> {
    let id_raw: String = row.get(0)?;
    let id = codec::parse_id(&id_raw).map_err(|e| StoreError::CorruptRow(e.to_string()))?;
    let mode = codec::parse_mode(&row.get::<_, String>(2)?);
    let blocklist = codec::parse_domain_list(&row.get::<_, String>(4)?);
    let whitelist = codec::parse_domain_list(&row.get::<_, String>(5)?);
    Ok(Preset {
        id,
        name: row.get(1)?,
        mode,
        duration_minutes: row.get(3)?,
        blocklist,
        whitelist,
    })
}

/// Ok(session) for a good row; Err(CorruptRow) marks a row that should be
/// skipped (e.g. broken identity, invalid timestamp, or negative duration);
/// other errors are real failures.
fn row_to_session(row: &rusqlite::Row<'_>) -> Result<Session, StoreError> {
    let mode = codec::parse_mode(&row.get::<_, String>(2)?);
    let status = codec::parse_status(&row.get::<_, String>(6)?);
    let started_at_raw: String = row.get(3)?;
    let ended_at_raw: Option<String> = row.get(4)?;
    let planned_duration_raw: i64 = row.get(5)?;

    let started_at = DateTime::parse_from_rfc3339(&started_at_raw)
        .map(|d| d.with_timezone(&Utc))
        .map_err(|e| {
            StoreError::CorruptRow(format!(
                "invalid started_at timestamp {started_at_raw:?}: {e}"
            ))
        })?;
    let ended_at = ended_at_raw
        .map(|s| {
            DateTime::parse_from_rfc3339(&s)
                .map(|d| d.with_timezone(&Utc))
                .map_err(|e| {
                    StoreError::CorruptRow(format!("invalid ended_at timestamp {s:?}: {e}"))
                })
        })
        .transpose()?;
    let planned_duration_sec = u64::try_from(planned_duration_raw).map_err(|_| {
        StoreError::CorruptRow(format!(
            "negative planned_duration_sec: {planned_duration_raw}"
        ))
    })?;

    let blocklist = codec::parse_domain_list(&row.get::<_, String>(7)?);
    let whitelist = codec::parse_domain_list(&row.get::<_, String>(8)?);
    let app_block_targets: Vec<AppBlockTarget> = serde_json::from_str(&row.get::<_, String>(9)?)
        .unwrap_or_else(|e| {
            tracing::warn!(
                "unparseable app_block_targets JSON in database ({e}), using empty list"
            );
            Vec::new()
        });
    let temporary_allows: Vec<TemporaryAllowRecord> = row
        .get::<_, Option<String>>(11)?
        .and_then(|raw| match serde_json::from_str(&raw) {
            Ok(parsed) => Some(parsed),
            Err(e) => {
                tracing::warn!(
                    "unparseable temporary_allows JSON in database ({e}), using empty list"
                );
                None
            }
        })
        .unwrap_or_default();
    let temp_allow_count: u32 = u32::try_from(row.get::<_, i64>(12)?.max(0)).unwrap_or(0);

    let id = codec::parse_id(&row.get::<_, String>(0)?)
        .map_err(|e| StoreError::CorruptRow(e.to_string()))?;
    let preset_id = match row.get::<_, Option<String>>(1)? {
        Some(s) => match codec::parse_id(&s) {
            Ok(id) => Some(id),
            // A broken reference doesn't invalidate the session itself.
            Err(_) => {
                tracing::warn!(preset_id = %s, "session references a corrupt preset id; dropping the link");
                None
            }
        },
        None => None,
    };

    Ok(Session {
        id,
        preset_id,
        mode,
        started_at,
        ended_at,
        planned_duration_sec,
        status,
        blocklist_snapshot: blocklist,
        whitelist_snapshot: whitelist,
        app_block_targets_snapshot: app_block_targets,
        scheduled_schedule_id: row.get(10)?,
        temporary_allows,
        temp_allow_count,
    })
}

fn row_to_schedule(row: &rusqlite::Row<'_>) -> Result<Schedule, StoreError> {
    let id: String = row.get(0)?;
    let start_time: String = row.get(1)?;
    let end_time: String = row.get(2)?;
    let mode = codec::parse_mode(&row.get::<_, String>(3)?);
    let days_json: String = row.get(4)?;
    let days_of_week: Vec<u8> = serde_json::from_str(&days_json)
        .map_err(|e| StoreError::CorruptRow(format!("days_of_week JSON error: {e}")))?;
    let ends_on: Option<String> = row.get(5)?;
    Ok(Schedule {
        id,
        start_time,
        end_time,
        mode,
        days_of_week,
        ends_on,
    })
}

/// `data.db` → `data.db-wal`, the same naming SQLite uses for its side files.
fn journal_path(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    PathBuf::from(name)
}

/// True when the database is intact but this account may not write its journal.
fn is_journal_permission_error(error: &StoreError) -> bool {
    match error {
        StoreError::Db(rusqlite::Error::SqliteFailure(kind, _)) => matches!(
            kind.code,
            rusqlite::ErrorCode::ReadOnly
                | rusqlite::ErrorCode::PermissionDenied
                | rusqlite::ErrorCode::CannotOpen
        ),
        StoreError::Io(error) => error.kind() == std::io::ErrorKind::PermissionDenied,
        _ => false,
    }
}

/// A WAL created by another account (an elevated run of the service) can be
/// read but not written, and SQLite then refuses the database outright with
/// "attempt to write a readonly database". One elevated run used to leave the
/// app unable to open its own data for every later run under the normal user.
///
/// The WAL holds committed rows that are not in the database file yet, so
/// dropping it would lose the user's rules. Instead the database and its WAL
/// are copied somewhere writable, the copy is checkpointed to fold the WAL into
/// the database file, and that result replaces the live database. The unusable
/// journal files are then removed; SQLite recreates them, owned by whoever runs
/// the app now.
fn recover_journal_owned_by_another_account(path: &Path) -> Result<(), StoreError> {
    let wal = journal_path(path, "-wal");
    let shm = journal_path(path, "-shm");
    if !wal.is_file() {
        return Err(StoreError::Message(format!(
            "{} is not writable and has no journal to recover",
            path.display()
        )));
    }

    let temp_dir = std::env::temp_dir().join(format!(
        "focusblock-recover-{}-{}",
        std::process::id(),
        Utc::now().timestamp_nanos_opt().unwrap_or_default()
    ));
    std::fs::create_dir_all(&temp_dir)?;
    let recovered = temp_dir.join("data.db");

    let result = (|| -> Result<(), StoreError> {
        std::fs::copy(path, &recovered)?;
        std::fs::copy(&wal, journal_path(&recovered, "-wal"))?;
        // Deliberately no `-shm`: SQLite rebuilds the WAL index from the WAL
        // itself, while a copy of another process's shared memory could be
        // read as a live lock.
        {
            let conn = Connection::open(&recovered)?;
            conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")?;
        }
        // Stage next to the live database and rename, so the database is never
        // observed half-copied.
        let staged = journal_path(path, ".recovered");
        std::fs::copy(&recovered, &staged)?;
        std::fs::rename(&staged, path)?;
        Ok(())
    })();
    let _ = std::fs::remove_dir_all(&temp_dir);
    result?;

    let _ = std::fs::remove_file(&wal);
    let _ = std::fs::remove_file(&shm);
    if wal.exists() {
        return Err(StoreError::Message(format!(
            "recovered the database but could not release {}; close FocusBlock and retry",
            wal.display()
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use focus_core::{SessionMode, SessionStatus};

    fn memory_store() -> FocusStore {
        FocusStore::open(":memory:").expect("in-memory store opens")
    }

    fn temp_case_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "focusblock-store-test-{name}-{}-{}",
            std::process::id(),
            Utc::now().timestamp_nanos_opt().unwrap_or_default()
        ));
        std::fs::create_dir_all(&dir).expect("temp dir");
        dir
    }

    #[test]
    fn journal_recovery_keeps_rows_that_only_live_in_the_wal() {
        // Reproduce the broken state: a database whose committed rows are still
        // in the WAL (the shape an elevated run leaves behind for the next,
        // unprivileged run of the app).
        let source_dir = temp_case_dir("wal-source");
        let source = source_dir.join("data.db");
        {
            let store = FocusStore::open(&source).expect("source opens");
            store.add_blocklist("news.com").expect("add blocklist");

            // Copy while the connection is live, so the copies really hold a hot
            // WAL instead of a checkpointed database.
            let copy_dir = temp_case_dir("wal-copy");
            let copy = copy_dir.join("data.db");
            std::fs::copy(&source, &copy).expect("copy db");

            // The row is not in the database file yet: only the WAL has it, and
            // that is exactly why recovery may not just delete the journal.
            {
                let db_only = FocusStore::open(&copy).expect("db-only copy opens");
                assert!(
                    db_only.list_blocklist().expect("list blocklist").is_empty(),
                    "the seeded row must live in the WAL, not the database file"
                );
            }
            let _ = std::fs::remove_file(journal_path(&copy, "-wal"));
            let _ = std::fs::remove_file(journal_path(&copy, "-shm"));

            std::fs::copy(journal_path(&source, "-wal"), journal_path(&copy, "-wal"))
                .expect("copy wal");

            recover_journal_owned_by_another_account(&copy).expect("recovery succeeds");

            let reopened = FocusStore::open(&copy).expect("recovered database opens");
            let domains: Vec<String> = reopened
                .list_blocklist()
                .expect("list blocklist")
                .into_iter()
                .map(|entry| entry.domain)
                .collect();
            assert_eq!(domains, vec!["news.com".to_string()]);
            drop(reopened);
            let _ = std::fs::remove_dir_all(&copy_dir);
        }
        let _ = std::fs::remove_dir_all(&source_dir);
    }

    #[test]
    fn journal_recovery_refuses_to_guess_when_no_journal_exists() {
        let dir = temp_case_dir("no-journal");
        let path = dir.join("data.db");
        std::fs::write(&path, b"not a database").expect("seed file");
        assert!(recover_journal_owned_by_another_account(&path).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn schedule_survives_round_trip() {
        let store = memory_store();
        let schedule = Schedule {
            id: "sched-1".into(),
            start_time: "09:00".into(),
            end_time: "17:00".into(),
            mode: SessionMode::Lockdown,
            days_of_week: vec![1, 2, 3, 4, 5],
            ends_on: Some("2026-12-31".into()),
        };
        store.create_schedule(&schedule).expect("create_schedule");

        let loaded = store
            .get_schedule("sched-1")
            .expect("get_schedule")
            .expect("exists");
        assert_eq!(loaded, schedule);

        let mut updated = schedule.clone();
        updated.end_time = "18:00".into();
        updated.mode = SessionMode::Blocklist;
        store.update_schedule(&updated).expect("update_schedule");

        let loaded_updated = store.get_schedule("sched-1").expect("get").expect("exists");
        assert_eq!(loaded_updated.end_time, "18:00");
        assert_eq!(loaded_updated.mode, SessionMode::Blocklist);

        let list = store.list_schedules().expect("list_schedules");
        assert_eq!(list.len(), 1);

        store.delete_schedule("sched-1").expect("delete_schedule");
        assert!(store.get_schedule("sched-1").expect("get").is_none());
        assert_eq!(store.list_schedules().expect("list").len(), 0);
    }

    #[test]
    fn corrupt_schedule_row_is_skipped_others_still_load() {
        let store = memory_store();
        let good = Schedule {
            id: "good-1".into(),
            start_time: "09:00".into(),
            end_time: "10:00".into(),
            mode: SessionMode::Blocklist,
            days_of_week: vec![1],
            ends_on: None,
        };
        store.create_schedule(&good).expect("create good schedule");

        store.conn.execute(
            "INSERT INTO schedules (id, start_time, end_time, mode, days_of_week, ends_on) VALUES ('corrupt-1', '08:00', '09:00', 'blocklist', 'not-json', NULL)",
            [],
        ).expect("insert corrupt schedule row");

        let list = store.list_schedules().expect("list_schedules succeeds");
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, "good-1");
    }

    #[test]
    fn lockdown_preset_survives_round_trip() {
        let store = memory_store();
        let created = store
            .create_preset(
                "Locked",
                SessionMode::Lockdown,
                45,
                vec![],
                vec!["mail.com".into()],
            )
            .expect("create");
        let loaded = store.get_preset(created.id).expect("get").expect("exists");
        assert_eq!(loaded.mode, SessionMode::Lockdown);
        assert_eq!(loaded.whitelist, vec!["mail.com".to_string()]);
    }

    #[test]
    fn duplicate_domain_add_reports_the_row_that_carries_it() {
        let store = memory_store();
        let first = store.add_blocklist("youtube.com").expect("first add");
        let second = store
            .add_blocklist("https://www.YouTube.com/watch?v=1")
            .expect("second add");
        assert_eq!(
            first, second,
            "a duplicate add must return the existing row's id"
        );

        let listed = store.list_blocklist().expect("list");
        assert_eq!(
            listed.len(),
            1,
            "a duplicate add must not create a second row"
        );
        assert_eq!(listed[0].id, first);
        assert_eq!(listed[0].domain, "youtube.com");

        // A later insert of a different domain must still get a fresh, distinct id.
        let other = store.add_blocklist("reddit.com").expect("other add");
        assert_ne!(other, first);
    }

    #[test]
    fn domains_can_be_removed_by_exact_string() {
        let store = memory_store();
        store
            .add_blocklist("https://www.YouTube.com/watch?v=1")
            .expect("seed blocklist");
        store
            .add_whitelist("https://www.Mail.example/inbox")
            .expect("seed whitelist");

        // Browser mutations carry the domain string, not the database id, and
        // may arrive with the same URL decoration the add accepted. Deleting
        // must resolve to the same normalized row.
        store
            .remove_blocklist_domain("https://www.YouTube.com/watch?v=1")
            .expect("remove blocklist domain");
        store
            .remove_whitelist_domain("MAIL.EXAMPLE")
            .expect("remove whitelist domain");

        assert!(
            store.list_blocklist().expect("list blocklist").is_empty(),
            "the exact blocklist domain must be gone"
        );
        assert!(
            store.list_whitelist().expect("list whitelist").is_empty(),
            "the exact whitelist domain must be gone"
        );

        // A replayed or stale deletion is a no-op, like id-based removal.
        store
            .remove_blocklist_domain("youtube.com")
            .expect("repeated removal is idempotent");
    }

    #[test]
    fn corrupt_preset_row_is_skipped_others_still_load() {
        let store = memory_store();
        let good = store
            .create_preset("Good", SessionMode::Blocklist, 25, vec![], vec![])
            .expect("create");
        store
            .conn
            .execute(
                "INSERT INTO presets (id, name, mode, duration_minutes) VALUES ('not-a-uuid', 'Bad', 'garbled', 10)",
                [],
            )
            .expect("insert corrupt row");

        let presets = store.list_presets().expect("list still loads");
        // Seed presets plus the good one; the corrupt row is gone.
        let loaded: Vec<_> = presets.iter().filter(|p| p.id == good.id).collect();
        assert_eq!(loaded.len(), 1);
        assert!(presets.iter().all(|p| p.id != Uuid::nil()));
    }

    #[test]
    fn corrupt_history_row_is_skipped_others_still_load() {
        let store = memory_store();
        let mut session = Session::new(SessionMode::Blocklist, 60, vec![], vec![], vec![], None);
        session.status = SessionStatus::Stopped;
        session.ended_at = Some(chrono::Utc::now());
        store.save_session(&session).expect("save");
        store
            .conn
            .execute(
                "INSERT INTO sessions (id, preset_id, mode, started_at, planned_duration_sec, status) VALUES ('broken-id', NULL, 'blocklist', '2026-01-01T00:00:00Z', 60, 'completed')",
                [],
            )
            .expect("insert corrupt row");

        let history = store.list_history(10).expect("history still loads");
        assert_eq!(history.len(), 1);
        assert_eq!(history[0].id, session.id);
    }

    #[test]
    fn corrupt_status_row_falls_back_to_stopped_in_history() {
        let store = memory_store();
        store
            .conn
            .execute(
                "INSERT INTO sessions (id, preset_id, mode, started_at, planned_duration_sec, status) VALUES ('00000000-0000-0000-0000-000000000009', NULL, 'blocklist', '2026-01-01T00:00:00Z', 60, 'garbled')",
                [],
            )
            .expect("insert corrupt row");
        let history = store.list_history(10).expect("history loads");
        assert_eq!(history.len(), 1);
        assert_eq!(history[0].status, focus_core::SessionStatus::Stopped);
        // And it can never surface as the active session.
        assert!(store.get_active_session().expect("ok").is_none());
    }

    #[test]
    fn legacy_row_without_end_timestamp_loads_unchanged() {
        let store = memory_store();
        store
            .conn
            .execute(
                "INSERT INTO sessions (id, preset_id, mode, started_at, planned_duration_sec, status) VALUES ('00000000-0000-0000-0000-000000000008', NULL, 'lockdown', '2026-01-01T00:00:00Z', 60, 'completed')",
                [],
            )
            .expect("insert legacy row");
        let history = store.list_history(10).expect("history loads");
        assert_eq!(history[0].mode, SessionMode::Lockdown);
        assert!(history[0].ended_at.is_none());
    }

    #[test]
    fn settings_default_declared_once_and_reads_propagate() {
        let store = memory_store();
        // Fresh database: declared default applies without a row existing.
        let enabled = store
            .get_setting_bool("os_allowlist_enabled")
            .expect("read ok");
        assert!(enabled);

        // Explicit value overrides default and persists.
        store
            .set_setting("os_allowlist_enabled", "false")
            .expect("write ok");
        let enabled = store
            .get_setting_bool("os_allowlist_enabled")
            .expect("read ok");
        assert!(!enabled);

        // Unknown key with no declared default reads as false.
        let unknown = store.get_setting_bool("no_such_setting").expect("read ok");
        assert!(!unknown);
    }

    #[test]
    fn domain_lists_behave_identically_for_both_kinds() {
        let store = memory_store();

        let first_block = store.add_blocklist("YouTube.com").expect("add");
        let first_white = store.add_whitelist("mail.com").expect("add");
        assert!(first_block > 0);
        assert!(first_white > 0);

        // Duplicate inserts are ignored (no error, no second row).
        let dup = store.add_blocklist("youtube.com").expect("dup add ok");
        assert_eq!(store.list_blocklist().expect("list").len(), 1);
        let _ = dup;

        // Invalid domains are loud.
        assert!(store.add_blocklist("not a domain!!").is_err());
        assert!(store.add_whitelist("").is_err());

        // Sort order is by normalized domain.
        store.add_blocklist("aaa.com").expect("add");
        let blocklist = store.list_blocklist().expect("list");
        let domains: Vec<&str> = blocklist.iter().map(|d| d.domain.as_str()).collect();
        assert_eq!(domains, vec!["aaa.com", "youtube.com"]);

        // Removal works per list and leaves the other untouched.
        let youtube_id = blocklist
            .iter()
            .find(|d| d.domain == "youtube.com")
            .expect("entry")
            .id;
        store.remove_blocklist(youtube_id).expect("remove");
        assert_eq!(store.list_blocklist().expect("list").len(), 1);
        assert_eq!(store.list_whitelist().expect("list").len(), 1);

        // Domain snapshots follow their tables.
        assert_eq!(
            store.blocklist_domains().expect("domains"),
            vec!["aaa.com".to_string()]
        );
        assert_eq!(
            store.whitelist_domains().expect("domains"),
            vec!["mail.com".to_string()]
        );
    }

    #[test]
    fn end_transition_persists_through_store() {
        use focus_core::SessionStatus;
        let store = memory_store();
        let mut session = Session::new(SessionMode::Blocklist, 60, vec![], vec![], vec![], None);
        store.save_session(&session).expect("save active");
        session.status = SessionStatus::Stopped;
        session.ended_at = Some(chrono::Utc::now());
        store.save_session(&session).expect("save stopped");
        let history = store.list_history(10).expect("history");
        assert_eq!(history.len(), 1);
        assert_eq!(history[0].status, SessionStatus::Stopped);
        assert!(store.get_active_session().expect("ok").is_none());
    }

    #[test]
    fn stop_challenge_setting_defaults_apply_even_when_rows_are_absent() {
        let store = memory_store();
        assert!(store
            .get_setting_bool("stop_challenge_lockdown")
            .expect("read"));
        assert!(!store
            .get_setting_bool("stop_challenge_focus")
            .expect("read"));

        store
            .conn
            .execute(
                "DELETE FROM settings WHERE key IN ('stop_challenge_lockdown', 'stop_challenge_focus')",
                [],
            )
            .expect("delete rows");
        assert!(store
            .get_setting_bool("stop_challenge_lockdown")
            .expect("fallback"));
        assert!(!store
            .get_setting_bool("stop_challenge_focus")
            .expect("fallback"));
    }

    #[test]
    fn temporary_allows_persist_across_store_reopen_and_legacy_rows_default_empty() {
        let dir = temp_case_dir("temp-allows");
        let db_path = dir.join("data.db");

        let mut session = Session::new(SessionMode::Lockdown, 600, vec![], vec![], vec![], None);
        session.temp_allow_count = 2;
        session.temporary_allows.push(TemporaryAllowRecord {
            id: "temp-1".into(),
            domain: "docs.com".into(),
            reason: "Read API docs".into(),
            created_at: Utc::now(),
            duration_sec: 300,
            expires_at: Utc::now() + chrono::Duration::seconds(300),
        });

        {
            let store = FocusStore::open(&db_path).expect("open store");
            store.save_session(&session).expect("save session");
            // Legacy row without temporary_allows/temp_allow_count populated explicitly
            store
                .conn
                .execute(
                    "INSERT INTO sessions (id, preset_id, mode, started_at, planned_duration_sec, status) VALUES ('00000000-0000-0000-0000-000000000099', NULL, 'blocklist', '2026-01-01T00:00:00Z', 60, 'completed')",
                    [],
                )
                .expect("insert legacy row");
        }

        let reopened = FocusStore::open(&db_path).expect("reopen store");
        let active = reopened
            .get_active_session()
            .expect("get active")
            .expect("active exists");
        assert_eq!(active.temp_allow_count, 2);
        assert_eq!(active.temporary_allows.len(), 1);
        assert_eq!(active.temporary_allows[0].domain, "docs.com");

        let history = reopened.list_history(10).expect("history");
        assert_eq!(history.len(), 1);
        assert!(history[0].temporary_allows.is_empty());
        assert_eq!(history[0].temp_allow_count, 0);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn newer_add_then_older_add_keeps_newer_timestamp() {
        let store = memory_store();
        let id1 = store
            .add_blocklist_at("youtube.com", 2_000)
            .expect("newer add");
        let id2 = store
            .add_blocklist_at("youtube.com", 1_000)
            .expect("older add is no-op");
        assert_eq!(id1, id2);

        let updated_at: i64 = store
            .conn
            .query_row(
                "SELECT updated_at FROM blocklist_domains WHERE id = ?1",
                params![id1],
                |row| row.get(0),
            )
            .expect("read updated_at");
        assert_eq!(updated_at, 2_000);

        // A removal at 1_500 must be rejected because updated_at stayed at 2_000.
        store
            .remove_blocklist_domain_at("youtube.com", 1_500)
            .expect("stale remove is no-op");
        assert_eq!(
            store.blocklist_domains().expect("domains"),
            vec!["youtube.com".to_string()]
        );
    }

    #[test]
    fn newer_remove_then_older_add_stays_removed_for_domain_and_id() {
        let store = memory_store();
        // Remove by domain when row exists, then replay older add.
        store
            .add_blocklist_at("youtube.com", 1_000)
            .expect("initial add");
        store
            .remove_blocklist_domain_at("youtube.com", 2_000)
            .expect("newer remove by domain");
        let stale_id = store
            .add_blocklist_at("youtube.com", 1_500)
            .expect("older add is no-op");
        assert_eq!(stale_id, 0);
        assert!(store.blocklist_domains().expect("domains").is_empty());

        // Remove by id, then replay older add.
        let white_id = store
            .add_whitelist_at("mail.example", 1_000)
            .expect("initial whitelist add");
        store
            .remove_whitelist_at(white_id, 2_000)
            .expect("newer remove by id");
        let stale_white_id = store
            .add_whitelist_at("mail.example", 1_500)
            .expect("older whitelist add is no-op");
        assert_eq!(stale_white_id, 0);
        assert!(store.whitelist_domains().expect("domains").is_empty());

        // Remove by domain even when no row exists records a tombstone that blocks older adds.
        store
            .remove_blocklist_domain_at("never-existed.com", 3_000)
            .expect("tombstone absent domain");
        assert_eq!(
            store
                .add_blocklist_at("never-existed.com", 2_500)
                .expect("older add suppressed"),
            0
        );
        assert!(store.blocklist_domains().expect("domains").is_empty());

        // An add at least as new as the tombstone clears it and succeeds.
        let resurrected = store
            .add_blocklist_at("never-existed.com", 3_000)
            .expect("equal ts add clears tombstone");
        assert!(resurrected > 0);
        assert_eq!(
            store.blocklist_domains().expect("domains"),
            vec!["never-existed.com".to_string()]
        );
    }

    #[test]
    fn older_remove_cannot_delete_newer_add() {
        let store = memory_store();
        let block_id = store
            .add_blocklist_at("reddit.com", 5_000)
            .expect("newer add");
        store
            .remove_blocklist_domain_at("reddit.com", 4_000)
            .expect("older domain remove is no-op");
        store
            .remove_blocklist_at(block_id, 4_500)
            .expect("older id remove is no-op");
        // Equal timestamp remove also loses to add.
        store
            .remove_blocklist_at(block_id, 5_000)
            .expect("equal ts remove is no-op");

        assert_eq!(
            store.blocklist_domains().expect("domains"),
            vec!["reddit.com".to_string()]
        );
    }

    #[test]
    fn unrelated_domains_edited_at_different_times_both_survive() {
        let store = memory_store();
        store
            .add_blocklist_at("later.example", 10_000)
            .expect("newer domain");
        // Older edit to a distinct domain must NOT be dropped by a list-wide watermark.
        store
            .add_blocklist_at("earlier.example", 2_000)
            .expect("older unrelated domain");

        assert_eq!(
            store.blocklist_domains().expect("domains"),
            vec!["earlier.example".to_string(), "later.example".to_string()]
        );
    }

    #[test]
    fn migrates_legacy_domain_tables_without_updated_at_or_tombstones() {
        let dir = temp_case_dir("domain-lww-migration");
        let db_path = dir.join("data.db");

        {
            let conn = Connection::open(&db_path).expect("open raw sqlite");
            conn.execute_batch(
                "CREATE TABLE blocklist_domains (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    domain TEXT NOT NULL UNIQUE,
                    created_at TEXT NOT NULL DEFAULT (datetime('now'))
                );
                CREATE TABLE whitelist_domains (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    domain TEXT NOT NULL UNIQUE,
                    created_at TEXT NOT NULL DEFAULT (datetime('now'))
                );
                INSERT INTO blocklist_domains (domain) VALUES ('legacy-block.com');
                INSERT INTO whitelist_domains (domain) VALUES ('legacy-allow.com');",
            )
            .expect("seed legacy schema");
        }

        let store = FocusStore::open(&db_path).expect("open migrated store");
        assert_eq!(
            store.blocklist_domains().expect("blocklist"),
            vec!["legacy-block.com".to_string()]
        );
        assert_eq!(
            store.whitelist_domains().expect("whitelist"),
            vec!["legacy-allow.com".to_string()]
        );

        let block_ts: i64 = store
            .conn
            .query_row(
                "SELECT updated_at FROM blocklist_domains WHERE domain = 'legacy-block.com'",
                [],
                |row| row.get(0),
            )
            .expect("legacy updated_at");
        assert_eq!(block_ts, 0);

        // Real timestamps > 0 apply cleanly on migrated rows and tombstones work.
        store
            .remove_blocklist_domain_at("legacy-block.com", 1_000)
            .expect("remove migrated row");
        assert!(store
            .blocklist_domains()
            .expect("blocklist empty")
            .is_empty());
        assert_eq!(
            store
                .add_blocklist_at("legacy-block.com", 500)
                .expect("stale add blocked by tombstone"),
            0
        );

        drop(store);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn domain_lists_accept_four_char_wildcards_and_reject_short_ones() {
        let store = memory_store();
        store
            .add_blocklist_at("  *Game ", 100)
            .expect("accept 4-char wildcard");
        store
            .add_whitelist_at("*google.com", 100)
            .expect("accept domain-like wildcard");
        assert!(store.add_blocklist_at("*e", 100).is_err());
        assert!(store.add_blocklist_at("*abc", 100).is_err());
        assert!(store.add_blocklist_at("nodot", 100).is_err());

        assert_eq!(
            store.blocklist_domains().expect("blocklist"),
            vec!["*game".to_string()]
        );
        assert_eq!(
            store.whitelist_domains().expect("whitelist"),
            vec!["*google.com".to_string()]
        );

        store
            .remove_blocklist_domain_at("*GAME", 200)
            .expect("remove wildcard by domain");
        assert!(store
            .blocklist_domains()
            .expect("blocklist empty")
            .is_empty());

        // Convenience default-timestamp helpers order sequentially within the same ms.
        store.add_blocklist("fast.example").expect("default add");
        store
            .remove_blocklist_domain("fast.example")
            .expect("default remove");
        assert!(store.blocklist_domains().expect("fast removed").is_empty());
    }

    fn read_session_row(store: &FocusStore, id: &str) -> Result<Session, StoreError> {
        let mut stmt = store.conn.prepare(
            "SELECT id, preset_id, mode, started_at, ended_at, planned_duration_sec, status, blocklist_snapshot, whitelist_snapshot, app_block_targets_snapshot, scheduled_schedule_id, temporary_allows, temp_allow_count FROM sessions WHERE id = ?1",
        )?;
        let mut rows = stmt.query(params![id])?;
        let row = rows.next()?.expect("seeded session row exists");
        row_to_session(row)
    }

    #[test]
    fn corrupt_session_started_at_returns_error_without_now_fallback() {
        let store = memory_store();
        let bad_active_id = "00000000-0000-0000-0000-000000000101";
        let bad_history_id = "00000000-0000-0000-0000-000000000102";

        store
            .conn
            .execute(
                "INSERT INTO sessions (id, preset_id, mode, started_at, planned_duration_sec, status) VALUES (?1, NULL, 'lockdown', 'not-a-timestamp', 600, 'active')",
                params![bad_active_id],
            )
            .expect("insert corrupt active row");
        store
            .conn
            .execute(
                "INSERT INTO sessions (id, preset_id, mode, started_at, planned_duration_sec, status) VALUES (?1, NULL, 'blocklist', 'garbage-ts', 300, 'completed')",
                params![bad_history_id],
            )
            .expect("insert corrupt history row");

        let mut valid_history =
            Session::new(SessionMode::Blocklist, 60, vec![], vec![], vec![], None);
        valid_history.status = SessionStatus::Completed;
        valid_history.ended_at = Some(Utc::now());
        store
            .save_session(&valid_history)
            .expect("save valid history");

        assert!(matches!(
            read_session_row(&store, bad_active_id),
            Err(StoreError::CorruptRow(_))
        ));
        assert!(matches!(
            read_session_row(&store, bad_history_id),
            Err(StoreError::CorruptRow(_))
        ));

        // Corrupt active row must not be resurrected with Utc::now().
        assert!(store.get_active_session().expect("query ok").is_none());

        // History skips the corrupt row and still serves valid rows.
        let history = store.list_history(10).expect("list history");
        assert_eq!(history.len(), 1);
        assert_eq!(history[0].id, valid_history.id);
    }

    #[test]
    fn corrupt_session_ended_at_returns_error() {
        let store = memory_store();
        let bad_ended_id = "00000000-0000-0000-0000-000000000103";

        store
            .conn
            .execute(
                "INSERT INTO sessions (id, preset_id, mode, started_at, ended_at, planned_duration_sec, status) VALUES (?1, NULL, 'blocklist', '2026-01-01T00:00:00Z', 'not-a-valid-end', 60, 'completed')",
                params![bad_ended_id],
            )
            .expect("insert corrupt ended_at row");

        assert!(matches!(
            read_session_row(&store, bad_ended_id),
            Err(StoreError::CorruptRow(_))
        ));
        assert!(store.list_history(10).expect("list history").is_empty());
    }

    #[test]
    fn negative_planned_duration_returns_error() {
        let store = memory_store();
        let neg_id = "00000000-0000-0000-0000-000000000104";

        store
            .conn
            .execute(
                "INSERT INTO sessions (id, preset_id, mode, started_at, planned_duration_sec, status) VALUES (?1, NULL, 'lockdown', '2026-01-01T00:00:00Z', -15, 'active')",
                params![neg_id],
            )
            .expect("insert negative duration row");

        assert!(matches!(
            read_session_row(&store, neg_id),
            Err(StoreError::CorruptRow(_))
        ));
        assert!(store.get_active_session().expect("query ok").is_none());
    }

    #[test]
    fn get_preset_queries_by_id_and_returns_none_when_absent() {
        let store = memory_store();
        let first = store
            .create_preset(
                "Alpha",
                SessionMode::Blocklist,
                25,
                vec!["example.com".into()],
                vec![],
            )
            .expect("create alpha");
        let second = store
            .create_preset(
                "Beta",
                SessionMode::Lockdown,
                40,
                vec![],
                vec!["docs.rs".into()],
            )
            .expect("create beta");

        // Even with another corrupt preset row in the table, direct lookup by id succeeds.
        store
            .conn
            .execute(
                "INSERT INTO presets (id, name, mode, duration_minutes) VALUES ('not-a-uuid', 'Broken', 'blocklist', 10)",
                [],
            )
            .expect("insert corrupt preset");

        let loaded_first = store
            .get_preset(first.id)
            .expect("get first")
            .expect("first exists");
        assert_eq!(loaded_first, first);

        let loaded_second = store
            .get_preset(second.id)
            .expect("get second")
            .expect("second exists");
        assert_eq!(loaded_second, second);

        assert!(store
            .get_preset(Uuid::new_v4())
            .expect("get absent")
            .is_none());
    }

    #[test]
    fn create_preset_enforces_max_list_entries_and_normalizes_domains() {
        let store = memory_store();
        let at_limit: Vec<String> = (0..MAX_LIST_ENTRIES)
            .map(|i| format!("site-{i}.example.com"))
            .collect();
        let preset = store
            .create_preset(
                "At Limit",
                SessionMode::Blocklist,
                25,
                at_limit,
                vec!["  DOCS.RS  ".into(), "docs.rs".into()],
            )
            .expect("preset at limit should succeed");
        assert_eq!(preset.blocklist.len(), MAX_LIST_ENTRIES);
        assert_eq!(preset.whitelist, vec!["docs.rs".to_string()]);

        let over_limit: Vec<String> = (0..=MAX_LIST_ENTRIES)
            .map(|i| format!("site-{i}.example.com"))
            .collect();
        let err = store
            .create_preset("Over Limit", SessionMode::Blocklist, 25, over_limit, vec![])
            .expect_err("preset over limit should be rejected");
        assert!(err.to_string().contains("2000"));

        let invalid = store
            .create_preset(
                "Bad Domain",
                SessionMode::Blocklist,
                25,
                vec!["not a domain".into()],
                vec![],
            )
            .expect_err("invalid domain in preset should be rejected");
        assert!(invalid.to_string().contains("invalid domain"));
    }
}
