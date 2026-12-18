use super::challenges::{MintedStopPass, ACTIVE_STOP_PASS_SETTING_KEY};
use super::{session_expiry, store_error, SessionManager};
use crate::app_enforcement::AppEnforcer;
use crate::enforcement::{Enforcement, NoopEnforcement};
use chrono::{DateTime, Duration, Utc};
use focus_core::{
    ActiveSessionView, BlockingPolicySnapshot, ChallengePass, IpcRequest, IpcResponse,
    PolicyTemporaryAllow, ResponseData, ServiceHealth, ServiceStatus, Session, SessionStarted,
};
use focus_store::FocusStore;
use std::path::PathBuf;
use std::sync::Arc;
use tracing::{error, info};

impl SessionManager {
    pub fn open(
        db_path: PathBuf,
        no_app_enforce: bool,
    ) -> Result<Self, Box<dyn std::error::Error + Send + Sync>> {
        if let Some(parent) = db_path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)?;
            }
        }
        let store = FocusStore::open(db_path)?;
        let enforcer: Box<dyn Enforcement> = if no_app_enforce {
            Box::new(NoopEnforcement)
        } else {
            Box::new(AppEnforcer::default())
        };
        Self::with_enforcement(store, enforcer)
    }

    /// Build a manager over a caller-supplied store and enforcement seam. The
    /// recovery rules live here so production and tests share one code path.
    pub(crate) fn with_enforcement(
        store: FocusStore,
        app_enforcer: Box<dyn Enforcement>,
    ) -> Result<Self, Box<dyn std::error::Error + Send + Sync>> {
        Self::with_enforcement_and_clock(store, app_enforcer, Arc::new(Utc::now))
    }

    pub(crate) fn with_enforcement_and_clock(
        store: FocusStore,
        app_enforcer: Box<dyn Enforcement>,
        clock: Arc<dyn Fn() -> DateTime<Utc> + Send + Sync>,
    ) -> Result<Self, Box<dyn std::error::Error + Send + Sync>> {
        let active_session = store.get_active_session()?;
        let now = clock();
        let mut schedule_suppressed_until = std::collections::HashMap::new();
        if let Some(json) = store.get_setting("scheduled_suppressions")? {
            if !json.is_empty() {
                match serde_json::from_str::<std::collections::HashMap<String, DateTime<Utc>>>(
                    &json,
                ) {
                    Ok(saved) => {
                        for (id, until) in saved {
                            if now < until {
                                schedule_suppressed_until.insert(id, until);
                            }
                        }
                    }
                    Err(error) => {
                        error!("failed to parse scheduled_suppressions setting: {error}");
                    }
                }
            }
        }

        let mut mgr = Self {
            store,
            active_session: None,
            app_enforcer,
            schedule_suppressed_until,
            active_stop_pass: None,
            pending_stop_challenge: None,
            pending_temp_allow: None,
            clock,
            last_fallback_ts: 0,
        };

        match active_session {
            Some(mut session) if session.is_expired_at(now) => {
                // Do not mark complete until app enforcement is cleared.
                mgr.app_enforcer.clear()?;
                let planned_end = session
                    .started_at
                    .checked_add_signed(Duration::seconds(session.planned_duration_sec as i64))
                    .unwrap_or(now);
                session.end_at(
                    focus_core::session::SessionEndReason::Completed,
                    planned_end,
                );
                mgr.store.save_session(&session)?;
                mgr.clear_active_stop_pass();
            }
            Some(mut session) => {
                // Prune any temporary allows that expired while the service was down.
                let before = session.temporary_allows.len();
                session
                    .temporary_allows
                    .retain(|allow| allow.expires_at > now);
                if session.temporary_allows.len() != before {
                    let _ = mgr.store.save_session(&session);
                }

                if let Ok(Some(raw_pass)) = mgr.store.get_setting(ACTIVE_STOP_PASS_SETTING_KEY) {
                    if !raw_pass.is_empty() {
                        if let Ok(saved_pass) = serde_json::from_str::<MintedStopPass>(&raw_pass) {
                            if saved_pass.session_id == session.id {
                                mgr.active_stop_pass = Some(saved_pass);
                            } else {
                                mgr.clear_active_stop_pass();
                            }
                        }
                    }
                }

                // Keep state if enforcement restore fails; the 1s service tick
                // retries and process termination remains enabled.
                mgr.active_session = Some(session.clone());
                if let Err(error) = mgr.app_enforcer.apply(&session.app_block_targets_snapshot) {
                    error!("failed to restore app enforcement; will retry: {error}");
                }
            }
            None => {
                mgr.clear_active_stop_pass();
                // A prior crash can leave a watcher behind in a previous process;
                // clearing here is a no-op on a healthy service and never touches
                // other programs or machine-wide policy.
                if let Err(error) = mgr.app_enforcer.clear() {
                    error!("failed to clear stale enforcement: {error}");
                }
            }
        }

        Ok(mgr)
    }

    pub(super) fn health(&self) -> ServiceHealth {
        ServiceHealth {
            running: true,
            version: env!("CARGO_PKG_VERSION").to_string(),
        }
    }

    pub(super) fn get_status(&self) -> IpcResponse {
        let now = self.now_utc();
        let session_view = self
            .active_session
            .clone()
            .map(|session| ActiveSessionView {
                elapsed_sec: (now - session.started_at).num_seconds().max(0) as u64,
                remaining_sec: session.remaining_sec_at(now),
                session,
            });
        IpcResponse::Ok {
            data: ResponseData::Status(ServiceStatus {
                health: self.health(),
                active_session: session_view,
                last_blocked_app: self.app_enforcer.last_blocked_app(),
                enforcement_mode: self.app_enforcer.mode(),
            }),
        }
    }

    pub(super) fn active_policy(&self) -> BlockingPolicySnapshot {
        match &self.active_session {
            Some(session) => {
                let now = self.now_utc();
                let active_allows: Vec<PolicyTemporaryAllow> = session
                    .temporary_allows
                    .iter()
                    .filter(|allow| allow.expires_at > now)
                    .map(|allow| PolicyTemporaryAllow {
                        domain: allow.domain.clone(),
                        expires_at: allow.expires_at,
                    })
                    .collect();
                let mut allowed_domains = session.whitelist_snapshot.clone();
                for allow in &active_allows {
                    if !allowed_domains.contains(&allow.domain) {
                        allowed_domains.push(allow.domain.clone());
                    }
                }
                BlockingPolicySnapshot {
                    active: true,
                    mode: Some(session.mode),
                    blocklist: session.blocklist_snapshot.clone(),
                    whitelist: session.whitelist_snapshot.clone(),
                    blocked_domains: session.blocklist_snapshot.clone(),
                    allowed_domains,
                    temporary_allows: active_allows,
                    version: env!("CARGO_PKG_VERSION").to_string(),
                    expires_at: session_expiry(session),
                    error: None,
                }
            }
            None => {
                // Issue #68: always push the live DB lists so the extension
                // popup reflects the desktop blocklist even outside a session.
                let blocklist = self.store.blocklist_domains().unwrap_or_default();
                let whitelist = self.store.whitelist_domains().unwrap_or_default();
                BlockingPolicySnapshot {
                    active: false,
                    mode: None,
                    blocklist: blocklist.clone(),
                    whitelist: whitelist.clone(),
                    blocked_domains: blocklist,
                    allowed_domains: whitelist,
                    temporary_allows: Vec::new(),
                    version: env!("CARGO_PKG_VERSION").to_string(),
                    expires_at: None,
                    error: None,
                }
            }
        }
    }

    pub(super) fn start_session(
        &mut self,
        mode: focus_core::SessionMode,
        duration_minutes: u32,
        preset_id: Option<uuid::Uuid>,
    ) -> IpcResponse {
        if self.active_session.is_some() {
            return IpcResponse::Err {
                message: "Session already active".into(),
            };
        }

        if duration_minutes == 0 && preset_id.is_none() {
            return IpcResponse::Err {
                message: "Duration must be greater than zero".into(),
            };
        }

        // A named preset must exist, and it owns the session's mode, duration,
        // and domain lists. Empty preset lists fall back to the store's global
        // lists so a preset can defer to whatever is configured right now.
        let mut mode = mode;
        let mut duration_minutes = duration_minutes;
        let mut preset_blocklist: Option<Vec<String>> = None;
        let mut preset_whitelist: Option<Vec<String>> = None;
        if let Some(preset_id) = preset_id {
            let preset = match self.store.get_preset(preset_id) {
                Ok(Some(preset)) => preset,
                Ok(None) => {
                    return IpcResponse::Err {
                        message: "Preset not found; it may have been deleted.".into(),
                    }
                }
                Err(error) => return store_error(error),
            };
            mode = preset.mode;
            duration_minutes = preset.duration_minutes;
            if !preset.blocklist.is_empty() {
                preset_blocklist = Some(preset.blocklist);
            }
            if !preset.whitelist.is_empty() {
                preset_whitelist = Some(preset.whitelist);
            }
        }

        let blocklist = match preset_blocklist {
            Some(list) => list,
            None => match self.store.blocklist_domains() {
                Ok(list) => list,
                Err(error) => return store_error(error),
            },
        };
        let whitelist = match preset_whitelist {
            Some(list) => list,
            None => match self.store.whitelist_domains() {
                Ok(list) => list,
                Err(error) => return store_error(error),
            },
        };
        if blocklist.len() > focus_store::MAX_LIST_ENTRIES {
            return IpcResponse::Err {
                message: format!(
                    "Session blocklist exceeds the {}-entry limit; trim the list or preset first.",
                    focus_store::MAX_LIST_ENTRIES
                ),
            };
        }
        if whitelist.len() > focus_store::MAX_LIST_ENTRIES {
            return IpcResponse::Err {
                message: format!(
                    "Session whitelist exceeds the {}-entry limit; trim the list or preset first.",
                    focus_store::MAX_LIST_ENTRIES
                ),
            };
        }
        let app_targets = match self.store.app_block_targets() {
            Ok(targets) => targets,
            Err(error) => return store_error(error),
        };
        let mut session = Session::new(
            mode,
            (duration_minutes as u64) * 60,
            blocklist,
            whitelist,
            app_targets,
            preset_id,
        );
        session.started_at = self.now_utc();

        let challenge_pass = match self.mint_stop_pass_for_session(&session) {
            Ok(pass) => pass,
            Err(error) => return store_error(error),
        };

        // Persist policy before applying app enforcement. A crash in the
        // narrow gap is recovered by service startup, never by the desktop UI.
        if let Err(error) = self.store.save_session(&session) {
            self.clear_active_stop_pass();
            return store_error(error);
        }
        if let Err(error) = self.app_enforcer.apply(&session.app_block_targets_snapshot) {
            let mut failed = session;
            failed.end_at(
                focus_core::session::SessionEndReason::Stopped,
                self.now_utc(),
            );
            let _ = self.store.save_session(&failed);
            self.clear_active_stop_pass();
            return IpcResponse::Err {
                message: format!("App enforcement failed: {error}"),
            };
        }

        self.active_session = Some(session);
        self.pending_stop_challenge = None;
        self.pending_temp_allow = None;
        IpcResponse::Ok {
            data: ResponseData::SessionStarted(SessionStarted { challenge_pass }),
        }
    }

    pub(super) fn stop_session(&mut self, pass: Option<ChallengePass>) -> IpcResponse {
        let Some(mut session) = self.active_session.clone() else {
            if pass.is_some() {
                return IpcResponse::Err {
                    message: "No active session; stop challenge pass is invalid or already used."
                        .into(),
                };
            }
            return IpcResponse::Ok {
                data: ResponseData::Unit(()),
            };
        };

        let now = self.now_utc();
        if let Err(message) = self.verify_stop_pass(&session, pass.as_ref(), now) {
            return IpcResponse::Err { message };
        }

        let previous_suppression = if let Some(sched_id) = &session.scheduled_schedule_id {
            let suppressed_until = session
                .started_at
                .checked_add_signed(Duration::seconds(session.planned_duration_sec as i64))
                .unwrap_or(now);
            let previous = self
                .schedule_suppressed_until
                .insert(sched_id.clone(), suppressed_until);
            if let Err(error) = self.persist_suppressions() {
                match previous {
                    Some(prev) => {
                        self.schedule_suppressed_until
                            .insert(sched_id.clone(), prev);
                    }
                    None => {
                        self.schedule_suppressed_until.remove(sched_id);
                    }
                }
                return IpcResponse::Err {
                    message: format!("Could not persist schedule suppression: {error}"),
                };
            }
            Some((sched_id.clone(), previous))
        } else {
            None
        };

        if let Err(error) = self.app_enforcer.clear() {
            if let Some((sched_id, previous)) = previous_suppression {
                match previous {
                    Some(prev) => {
                        self.schedule_suppressed_until.insert(sched_id, prev);
                    }
                    None => {
                        self.schedule_suppressed_until.remove(&sched_id);
                    }
                }
                let _ = self.persist_suppressions();
            }
            return IpcResponse::Err {
                message: format!("Could not remove app enforcement: {error}"),
            };
        }

        session.end_at(focus_core::session::SessionEndReason::Stopped, now);
        match self.store.save_session(&session) {
            Ok(()) => {
                self.active_session = None;
                self.clear_active_stop_pass();
                self.pending_stop_challenge = None;
                self.pending_temp_allow = None;
                IpcResponse::Ok {
                    data: ResponseData::Unit(()),
                }
            }
            Err(error) => IpcResponse::Err {
                message: format!(
                    "App enforcement was removed but session persistence failed: {error}"
                ),
            },
        }
    }

    pub(super) fn complete_expired_session(
        &mut self,
        session: Session,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        info!("Session expired; removing enforcement");
        self.app_enforcer.clear()?;
        let now = self.now_utc();
        let mut completed = session;
        completed.end_at(focus_core::session::SessionEndReason::Completed, now);
        self.store.save_session(&completed)?;
        self.active_session = None;
        self.clear_active_stop_pass();
        self.pending_stop_challenge = None;
        self.pending_temp_allow = None;
        Ok(())
    }

    /// A running session owns a frozen policy and schedule. Removing blocked
    /// targets, changing allowlists, or editing/deleting schedules mid-session
    /// would loosen that policy underneath the user, whether from the desktop
    /// UI or the browser.
    pub(super) fn session_locked_message(&self, request: &IpcRequest) -> Option<&'static str> {
        self.active_session.as_ref()?;
        match request {
            IpcRequest::RemoveBlocklist { .. } | IpcRequest::RemoveBlocklistDomain { .. } => {
                Some("Cannot remove blocked sites while a focus session is active")
            }
            IpcRequest::AddWhitelist { .. }
            | IpcRequest::RemoveWhitelist { .. }
            | IpcRequest::RemoveWhitelistDomain { .. } => {
                Some("Cannot change allowed sites while a focus session is active")
            }
            IpcRequest::RemoveAppBlockTarget { .. } => {
                Some("Cannot remove blocked apps while a focus session is active. Stop the session first.")
            }
            IpcRequest::UpdateSchedule { .. } => {
                Some("Cannot update schedules while a focus session is active. Stop the session first.")
            }
            IpcRequest::DeleteSchedule { .. } => {
                Some("Cannot delete schedules while a focus session is active. Stop the session first.")
            }
            _ => None,
        }
    }
}
