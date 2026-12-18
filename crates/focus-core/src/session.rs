use crate::AppBlockTarget;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use uuid::Uuid;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum SessionMode {
    Blocklist,
    Lockdown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum SessionStatus {
    Active,
    Completed,
    Stopped,
}

/// Why a session left the Active state. The only two legal exits.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum SessionEndReason {
    /// Reached its planned duration.
    Completed,
    /// Ended early by user request or service shutdown.
    Stopped,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct TemporaryAllowRecord {
    pub id: String,
    pub domain: String,
    pub reason: String,
    pub created_at: DateTime<Utc>,
    #[ts(type = "number")]
    pub duration_sec: u64,
    pub expires_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Session {
    pub id: Uuid,
    pub preset_id: Option<Uuid>,
    pub mode: SessionMode,
    pub started_at: DateTime<Utc>,
    pub ended_at: Option<DateTime<Utc>>,
    #[ts(type = "number")]
    pub planned_duration_sec: u64,
    pub status: SessionStatus,
    pub blocklist_snapshot: Vec<String>,
    pub whitelist_snapshot: Vec<String>,
    #[serde(default)]
    #[ts(as = "Option<Vec<AppBlockTarget>>", optional)]
    pub app_block_targets_snapshot: Vec<AppBlockTarget>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub scheduled_schedule_id: Option<String>,
    #[serde(default)]
    #[ts(as = "Option<Vec<TemporaryAllowRecord>>", optional)]
    pub temporary_allows: Vec<TemporaryAllowRecord>,
    #[serde(default)]
    #[ts(as = "Option<u32>", optional)]
    pub temp_allow_count: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Schedule {
    pub id: String,
    pub start_time: String,
    pub end_time: String,
    pub mode: SessionMode,
    #[serde(default)]
    pub days_of_week: Vec<u8>,
    #[serde(default)]
    pub ends_on: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Preset {
    pub id: Uuid,
    pub name: String,
    pub mode: SessionMode,
    pub duration_minutes: u32,
    pub blocklist: Vec<String>,
    pub whitelist: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ActiveSessionView {
    pub session: Session,
    #[ts(type = "number")]
    pub elapsed_sec: u64,
    #[ts(type = "number | null")]
    pub remaining_sec: Option<u64>,
}

impl Session {
    pub fn new(
        mode: SessionMode,
        planned_duration_sec: u64,
        blocklist: Vec<String>,
        whitelist: Vec<String>,
        app_block_targets: Vec<AppBlockTarget>,
        preset_id: Option<Uuid>,
    ) -> Self {
        Self {
            id: Uuid::new_v4(),
            preset_id,
            mode,
            started_at: Utc::now(),
            ended_at: None,
            planned_duration_sec,
            status: SessionStatus::Active,
            blocklist_snapshot: blocklist,
            whitelist_snapshot: whitelist,
            app_block_targets_snapshot: app_block_targets,
            scheduled_schedule_id: None,
            temporary_allows: Vec::new(),
            temp_allow_count: 0,
        }
    }

    pub fn with_scheduled_schedule_id(mut self, schedule_id: Option<String>) -> Self {
        self.scheduled_schedule_id = schedule_id;
        self
    }

    pub fn remaining_sec(&self) -> Option<u64> {
        self.remaining_sec_at(Utc::now())
    }

    pub fn remaining_sec_at(&self, now: DateTime<Utc>) -> Option<u64> {
        if self.planned_duration_sec == 0 {
            return None;
        }
        let elapsed = (now - self.started_at).num_seconds().max(0) as u64;
        self.planned_duration_sec.saturating_sub(elapsed).into()
    }

    pub fn is_expired(&self) -> bool {
        self.is_expired_at(Utc::now())
    }

    pub fn is_expired_at(&self, now: DateTime<Utc>) -> bool {
        if self.planned_duration_sec == 0 {
            return false;
        }
        let elapsed = (now - self.started_at).num_seconds().max(0) as u64;
        elapsed >= self.planned_duration_sec
    }

    /// The single lifecycle transition out of `Active`.
    ///
    /// Records the end timestamp and terminal status in one step. Returns
    /// `false` (and changes nothing) when the session already ended, making
    /// double-end impossible. Temporary allows remain on the record for
    /// history while active enforcement ignores ended sessions.
    pub fn end(&mut self, reason: SessionEndReason) -> bool {
        self.end_at(reason, Utc::now())
    }

    pub fn end_at(&mut self, reason: SessionEndReason, now: DateTime<Utc>) -> bool {
        if self.status != SessionStatus::Active {
            return false;
        }
        self.status = match reason {
            SessionEndReason::Completed => SessionStatus::Completed,
            SessionEndReason::Stopped => SessionStatus::Stopped,
        };
        self.ended_at = Some(now);
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_session() -> Session {
        Session::new(
            SessionMode::Blocklist,
            60,
            vec!["example.com".to_string()],
            vec![],
            vec![],
            None,
        )
    }

    #[test]
    fn end_records_timestamp_and_reason() {
        let mut session = sample_session();
        assert!(session.end(SessionEndReason::Completed));
        assert_eq!(session.status, SessionStatus::Completed);
        assert!(session.ended_at.is_some());
    }

    #[test]
    fn stop_reason_maps_to_stopped_status() {
        let mut session = sample_session();
        assert!(session.end(SessionEndReason::Stopped));
        assert_eq!(session.status, SessionStatus::Stopped);
        assert!(session.ended_at.is_some());
    }

    #[test]
    fn double_end_is_impossible() {
        let mut session = sample_session();
        assert!(session.end(SessionEndReason::Completed));
        let first_ended_at = session.ended_at;
        assert!(!session.end(SessionEndReason::Stopped));
        assert_eq!(session.status, SessionStatus::Completed);
        assert_eq!(session.ended_at, first_ended_at);
    }

    #[test]
    fn legacy_row_without_end_timestamp_loads_and_ends_once() {
        let json = r#"{
            "id": "00000000-0000-0000-0000-000000000001",
            "preset_id": null,
            "mode": "blocklist",
            "started_at": "2026-01-01T00:00:00Z",
            "planned_duration_sec": 60,
            "status": "active",
            "blocklist_snapshot": [],
            "whitelist_snapshot": [],
            "app_block_targets_snapshot": []
        }"#;
        let mut session: Session = serde_json::from_str(json).expect("legacy row must load");
        assert_eq!(session.status, SessionStatus::Active);
        assert!(session.ended_at.is_none());
        assert!(session.end(SessionEndReason::Stopped));
        assert!(!session.end(SessionEndReason::Stopped));
    }

    #[test]
    fn expired_session_reports_zero_remaining() {
        let mut session = sample_session();
        session.started_at = Utc::now() - chrono::Duration::seconds(120);
        assert_eq!(session.remaining_sec(), Some(0));
        assert!(session.is_expired());
    }

    #[test]
    fn fresh_session_has_positive_remaining_within_planned() {
        let session = sample_session();
        let remaining = session
            .remaining_sec()
            .expect("planned > 0 must yield remaining");
        assert!(remaining > 0 && remaining <= 60);
        assert!(!session.is_expired());
    }

    #[test]
    fn zero_planned_duration_never_expires_and_has_no_remaining() {
        let mut session = Session::new(SessionMode::Blocklist, 0, vec![], vec![], vec![], None);
        session.started_at = Utc::now() - chrono::Duration::seconds(120);
        assert_eq!(session.remaining_sec(), None);
        assert!(!session.is_expired());
    }

    #[test]
    fn future_started_at_clamps_elapsed_to_zero() {
        let mut session = sample_session();
        session.started_at = Utc::now() + chrono::Duration::seconds(60);
        assert_eq!(session.remaining_sec(), Some(60));
        assert!(!session.is_expired());
    }

    #[test]
    fn ended_session_serializes_to_stable_wire_shape() {
        let mut session = sample_session();
        session.end(SessionEndReason::Stopped);
        let value: serde_json::Value = serde_json::to_value(&session).unwrap();
        assert_eq!(value["status"], "stopped");
        assert!(value["ended_at"].is_string());
        assert!(value["started_at"].is_string());
    }

    #[test]
    fn ended_session_retains_temporary_allows_for_history() {
        let mut session = sample_session();
        let now = Utc::now();
        session.temporary_allows.push(TemporaryAllowRecord {
            id: "allow-1".into(),
            domain: "docs.rs".into(),
            reason: "check crate docs".into(),
            duration_sec: 300,
            created_at: now,
            expires_at: now + chrono::Duration::minutes(5),
        });
        assert!(session.end_at(SessionEndReason::Stopped, now));
        assert_eq!(session.temporary_allows.len(), 1);
        assert_eq!(session.temporary_allows[0].reason, "check crate docs");
    }
}
