use super::{session_expiry, store_error, SessionManager};
use chrono::{DateTime, Duration, Utc};
use focus_core::{
    normalize_domain_or_wildcard, IpcResponse, ResponseData, TemporaryAllowList,
    TemporaryAllowPrepareResult, TemporaryAllowRecord, TemporaryAllowUnit,
};
use tracing::error;
use uuid::Uuid;

const MAX_TEMPORARY_ALLOWS_PER_SESSION: u32 = 5;
const TEMP_ALLOW_WAIT_BASE_SEC: u64 = 30;
const TEMP_ALLOW_WAIT_STEP_SEC: u64 = 30;
const TEMP_ALLOW_WAIT_CEILING_SEC: u64 = 150;
const TEMP_ALLOW_ATTEMPT_TTL_SEC: i64 = 10 * 60;

#[derive(Debug, Clone)]
pub(super) struct PendingTempAllowAttempt {
    pub(super) id: String,
    pub(super) session_id: Uuid,
    pub(super) ready_at: DateTime<Utc>,
    pub(super) expires_at: DateTime<Utc>,
}

impl SessionManager {
    pub(super) fn prune_expired_temporary_allows(&mut self, now: DateTime<Utc>) {
        let Some(mut session) = self.active_session.clone() else {
            return;
        };
        let before = session.temporary_allows.len();
        session
            .temporary_allows
            .retain(|allow| allow.expires_at > now);
        if session.temporary_allows.len() != before {
            if let Err(error) = self.store.save_session(&session) {
                error!("failed to persist pruned temporary allows: {error}");
                return;
            }
            self.active_session = Some(session);
        }
    }

    pub(super) fn prepare_temporary_allow(&mut self) -> IpcResponse {
        let Some(session) = &self.active_session else {
            return IpcResponse::Err {
                message: "Start a focus session before adding a temporary allow.".into(),
            };
        };

        let used_count = session.temp_allow_count;
        if used_count >= MAX_TEMPORARY_ALLOWS_PER_SESSION {
            return IpcResponse::Err {
                message: format!(
                    "Temporary allow limit reached ({used_count} of {MAX_TEMPORARY_ALLOWS_PER_SESSION} used in this session). Stop the session to make more changes."
                ),
            };
        }

        let wait_sec = compute_temporary_allow_wait_sec(used_count);
        let now = self.now_utc();
        let ready_at = now + Duration::seconds(wait_sec as i64);
        let expires_at = ready_at + Duration::seconds(TEMP_ALLOW_ATTEMPT_TTL_SEC);
        let attempt = PendingTempAllowAttempt {
            id: Uuid::new_v4().to_string(),
            session_id: session.id,
            ready_at,
            expires_at,
        };
        let attempt_id = attempt.id.clone();
        self.pending_temp_allow = Some(attempt);

        IpcResponse::Ok {
            data: ResponseData::TemporaryAllowPrepared(TemporaryAllowPrepareResult {
                attempt_id,
                wait_sec,
                ready_at,
                used_count,
                max_count: MAX_TEMPORARY_ALLOWS_PER_SESSION,
                remaining_count: MAX_TEMPORARY_ALLOWS_PER_SESSION - used_count,
            }),
        }
    }

    pub(super) fn add_temporary_allow(
        &mut self,
        domain: &str,
        duration_value: u32,
        duration_unit: TemporaryAllowUnit,
        reason: &str,
        attempt_id: &str,
    ) -> IpcResponse {
        let Some(mut session) = self.active_session.clone() else {
            return IpcResponse::Err {
                message: "Start a focus session before adding a temporary allow.".into(),
            };
        };

        let used_count = session.temp_allow_count;
        if used_count >= MAX_TEMPORARY_ALLOWS_PER_SESSION {
            return IpcResponse::Err {
                message: format!(
                    "Temporary allow limit reached ({used_count} of {MAX_TEMPORARY_ALLOWS_PER_SESSION} used in this session). Stop the session to make more changes."
                ),
            };
        }

        let Some(attempt) = self.pending_temp_allow.clone() else {
            return IpcResponse::Err {
                message: "Temporary allow wait must be started and completed before adding a site."
                    .into(),
            };
        };
        if attempt.session_id != session.id || attempt.id != attempt_id {
            return IpcResponse::Err {
                message: "Temporary allow wait must be started and completed before adding a site."
                    .into(),
            };
        }

        let now = self.now_utc();
        if now > attempt.expires_at {
            self.pending_temp_allow = None;
            return IpcResponse::Err {
                message: "Temporary allow attempt expired. Start the wait again.".into(),
            };
        }
        if now < attempt.ready_at {
            let remaining_ms = (attempt.ready_at - now).num_milliseconds().max(1);
            let remaining_sec = (remaining_ms + 999) / 1000;
            return IpcResponse::Err {
                message: format!("Wait {remaining_sec}s more before adding a temporary allow."),
            };
        }

        let Some(norm_domain) = normalize_domain_or_wildcard(domain) else {
            return IpcResponse::Err {
                message: "Enter a valid site or wildcard such as *game.".into(),
            };
        };

        let trimmed_reason = reason.trim();
        if trimmed_reason.is_empty() {
            return IpcResponse::Err {
                message: "Enter a written reason for this temporary allow.".into(),
            };
        }
        if trimmed_reason.chars().count() > 500 {
            return IpcResponse::Err {
                message: "Reason must be 500 characters or fewer.".into(),
            };
        }

        let duration_sec = match validate_temporary_allow_duration(duration_value, duration_unit) {
            Ok(secs) => secs,
            Err(message) => return IpcResponse::Err { message },
        };

        let requested_expires_at = now + Duration::seconds(duration_sec as i64);
        let expires_at = match session_expiry(&session) {
            Some(session_end) if session_end > now => requested_expires_at.min(session_end),
            _ => requested_expires_at,
        };

        let entry = TemporaryAllowRecord {
            id: format!("temp-{}", Uuid::new_v4()),
            domain: norm_domain,
            reason: trimmed_reason.to_string(),
            created_at: now,
            duration_sec,
            expires_at,
        };

        session
            .temporary_allows
            .retain(|allow| allow.expires_at > now);
        session.temporary_allows.push(entry.clone());
        session.temp_allow_count = used_count + 1;

        if let Err(error) = self.store.save_session(&session) {
            return store_error(error);
        }
        self.active_session = Some(session);
        self.pending_stop_challenge = None;
        self.pending_temp_allow = None;

        IpcResponse::Ok {
            data: ResponseData::TemporaryAllow(entry),
        }
    }

    pub(super) fn list_temporary_allows(&mut self) -> IpcResponse {
        let Some(mut session) = self.active_session.clone() else {
            self.pending_temp_allow = None;
            return IpcResponse::Ok {
                data: ResponseData::TemporaryAllows(TemporaryAllowList {
                    temporary_allows: Vec::new(),
                }),
            };
        };

        let now = self.now_utc();
        let before = session.temporary_allows.len();
        session
            .temporary_allows
            .retain(|allow| allow.expires_at > now);
        if session.temporary_allows.len() != before {
            if let Err(error) = self.store.save_session(&session) {
                return store_error(error);
            }
            self.active_session = Some(session.clone());
        }

        IpcResponse::Ok {
            data: ResponseData::TemporaryAllows(TemporaryAllowList {
                temporary_allows: session.temporary_allows,
            }),
        }
    }

    pub(super) fn remove_temporary_allow(&mut self, id: &str) -> IpcResponse {
        if id.trim().is_empty() {
            return IpcResponse::Err {
                message: "Missing temporary allow id.".into(),
            };
        }
        let Some(mut session) = self.active_session.clone() else {
            return IpcResponse::Ok {
                data: ResponseData::Unit(()),
            };
        };

        let before = session.temporary_allows.len();
        session.temporary_allows.retain(|entry| entry.id != id);
        if session.temporary_allows.len() != before {
            if let Err(error) = self.store.save_session(&session) {
                return store_error(error);
            }
            self.active_session = Some(session);
        }

        IpcResponse::Ok {
            data: ResponseData::Unit(()),
        }
    }
}

fn compute_temporary_allow_wait_sec(used_count: u32) -> u64 {
    (TEMP_ALLOW_WAIT_BASE_SEC + u64::from(used_count) * TEMP_ALLOW_WAIT_STEP_SEC)
        .min(TEMP_ALLOW_WAIT_CEILING_SEC)
}

fn validate_temporary_allow_duration(value: u32, unit: TemporaryAllowUnit) -> Result<u64, String> {
    if value < 1 {
        return Err("Choose a whole-number duration of at least 1.".into());
    }
    match unit {
        TemporaryAllowUnit::Seconds => {
            if value > 60 {
                return Err("Seconds duration must be between 1 and 60.".into());
            }
            Ok(u64::from(value))
        }
        TemporaryAllowUnit::Minutes => {
            if value > 60 {
                return Err("Minutes duration must be between 1 and 60.".into());
            }
            Ok(u64::from(value) * 60)
        }
        TemporaryAllowUnit::Hours => {
            if value > 24 {
                return Err("Hours duration must be between 1 and 24.".into());
            }
            Ok(u64::from(value) * 3600)
        }
    }
}
