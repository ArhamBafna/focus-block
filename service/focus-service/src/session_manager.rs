use crate::app_enforcement::AppEnforcer;
use crate::enforcement::{Enforcement, NoopEnforcement};
use chrono::{DateTime, Duration, Utc};
use focus_core::{
    normalize_domain_or_wildcard, ActiveSessionView, AppBlockTargetList, AppSettings,
    BlockingPolicySnapshot, ChallengePass, ChallengePassView, ChallengeProof, IpcRequest,
    IpcResponse, MathChallengeOp, PolicyTemporaryAllow, ResponseData, Schedule, ScheduleList,
    ServiceHealth, ServiceStatus, Session, SessionStarted, StopChallengeType, StopChallengeView,
    TemporaryAllowList, TemporaryAllowPrepareResult, TemporaryAllowRecord, TemporaryAllowUnit,
};
use focus_store::FocusStore;
use std::path::PathBuf;
use std::sync::Arc;
use tracing::{error, info};
use uuid::Uuid;

const MAX_TEMPORARY_ALLOWS_PER_SESSION: u32 = 5;
const TEMP_ALLOW_WAIT_BASE_SEC: u64 = 30;
const TEMP_ALLOW_WAIT_STEP_SEC: u64 = 30;
const TEMP_ALLOW_WAIT_CEILING_SEC: u64 = 150;
const TEMP_ALLOW_ATTEMPT_TTL_SEC: i64 = 10 * 60;
const ACTIVE_STOP_PASS_SETTING_KEY: &str = "active_stop_pass";
const STOP_CHALLENGE_TTL_SEC: i64 = 15 * 60;
const DEFAULT_COUNTDOWN_DURATION_SEC: u32 = 30;
const TYPING_CHALLENGE_TEXT: &str = "I'm stopping this focus session early because I'm letting a quick urge get the better of me. I know I set up this block when I was thinking clearly, to help me get things done. By turning it off now, I'm choosing to waste my time on cheap distractions instead of doing the actual work I promised myself I would do. I know I'll regret this choice as soon as I close this screen, but I'm still doing it. I'm giving in to this urge and giving up the progress I would make if I stayed in this session.";

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
struct MintedStopPass {
    token: String,
    session_id: Uuid,
    expires_at: Option<DateTime<Utc>>,
    used: bool,
    required: bool,
}

#[derive(Debug, Clone)]
struct PendingStopChallenge {
    challenge_id: String,
    session_id: Uuid,
    challenge_type: StopChallengeType,
    minted_at: DateTime<Utc>,
    expires_at: DateTime<Utc>,
    countdown_duration_sec: Option<u32>,
}

#[derive(Debug, Clone)]
struct PendingTempAllowAttempt {
    id: String,
    session_id: Uuid,
    ready_at: DateTime<Utc>,
    expires_at: DateTime<Utc>,
}

pub struct SessionManager {
    store: FocusStore,
    active_session: Option<Session>,
    app_enforcer: Box<dyn Enforcement>,
    pub schedule_suppressed_until: std::collections::HashMap<String, DateTime<Utc>>,
    active_stop_pass: Option<MintedStopPass>,
    pending_stop_challenge: Option<PendingStopChallenge>,
    pending_temp_allow: Option<PendingTempAllowAttempt>,
    clock: Arc<dyn Fn() -> DateTime<Utc> + Send + Sync>,
    last_fallback_ts: i64,
}

/// The real, machine-wide state this service owns. Tests must never reach it:
/// opening this database and merely constructing a manager re-applies any saved
/// active session, which terminates the user's blocked applications.
pub fn default_db_path() -> PathBuf {
    PathBuf::from(std::env::var("ALLUSERSPROFILE").unwrap_or_else(|_| "C:\\ProgramData".into()))
        .join("FocusBlock")
        .join("data.db")
}

impl SessionManager {
    fn now_utc(&self) -> DateTime<Utc> {
        (self.clock)()
    }

    /// Resolve a site-list mutation timestamp: positive client timestamps are
    /// honored directly; `<= 0` (legacy/unordered callers) falls back to the
    /// service clock in millis, bumped monotonically within the same ms.
    fn resolve_client_ts(&mut self, client_ts: i64) -> i64 {
        if client_ts > 0 {
            return client_ts;
        }
        let ts = self
            .now_utc()
            .timestamp_millis()
            .max(self.last_fallback_ts + 1);
        self.last_fallback_ts = ts;
        ts
    }

    fn persist_suppressions(&self) -> Result<(), focus_store::StoreError> {
        let json = serde_json::to_string(&self.schedule_suppressed_until)?;
        self.store.set_setting("scheduled_suppressions", &json)?;
        Ok(())
    }

    fn clear_active_stop_pass(&mut self) {
        self.active_stop_pass = None;
        if let Err(error) = self.store.set_setting(ACTIVE_STOP_PASS_SETTING_KEY, "") {
            error!("failed to clear active stop pass in store: {error}");
        }
    }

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

    pub fn handle_request(&mut self, req: IpcRequest) -> IpcResponse {
        // The service is the authority: reject list mutations that would change
        // what an active session blocks before anything is written. Checking
        // here also covers browser-originated requests forwarded by the native
        // messaging host, so neither interface can bypass the session lock.
        if let Some(message) = self.session_locked_message(&req) {
            return IpcResponse::Err {
                message: message.to_string(),
            };
        }

        match req {
            IpcRequest::Ping => IpcResponse::Ok {
                data: ResponseData::Unit(()),
            },
            IpcRequest::Health => IpcResponse::Ok {
                data: ResponseData::Health(self.health()),
            },
            IpcRequest::GetStatus => {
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
            IpcRequest::GetActivePolicy => IpcResponse::Ok {
                data: ResponseData::Policy(self.active_policy()),
            },
            IpcRequest::ListBlocklist => self
                .store
                .list_blocklist()
                .map(|domains| IpcResponse::Ok {
                    data: ResponseData::Domains(domains),
                })
                .unwrap_or_else(store_error),
            IpcRequest::AddBlocklist { domain, client_ts } => {
                let ts = self.resolve_client_ts(client_ts);
                match self.store.add_blocklist_at(&domain, ts) {
                    Ok(id) => match self.sync_active_site_lists() {
                        Ok(()) => IpcResponse::Ok {
                            data: ResponseData::Id(id),
                        },
                        Err(message) => IpcResponse::Err { message },
                    },
                    Err(error) => store_error(error),
                }
            }
            IpcRequest::RemoveBlocklist { id, client_ts } => {
                let ts = self.resolve_client_ts(client_ts);
                match self.store.remove_blocklist_at(id, ts) {
                    Ok(()) => match self.sync_active_site_lists() {
                        Ok(()) => IpcResponse::Ok {
                            data: ResponseData::Unit(()),
                        },
                        Err(message) => IpcResponse::Err { message },
                    },
                    Err(error) => store_error(error),
                }
            }
            IpcRequest::RemoveBlocklistDomain { domain, client_ts } => {
                let ts = self.resolve_client_ts(client_ts);
                match self.store.remove_blocklist_domain_at(&domain, ts) {
                    Ok(()) => match self.sync_active_site_lists() {
                        Ok(()) => IpcResponse::Ok {
                            data: ResponseData::Unit(()),
                        },
                        Err(message) => IpcResponse::Err { message },
                    },
                    Err(error) => store_error(error),
                }
            }
            IpcRequest::ListAppBlockTargets => self
                .store
                .list_app_block_targets()
                .map(|targets| IpcResponse::Ok {
                    data: ResponseData::AppTargets(AppBlockTargetList { targets }),
                })
                .unwrap_or_else(store_error),
            IpcRequest::AddAppBlockTarget { target } => {
                let target = match AppEnforcer::validate_target(&target) {
                    Ok(target) => target,
                    Err(message) => return IpcResponse::Err { message },
                };
                match self.store.add_app_block_target(&target) {
                    Ok(id) => match self.sync_active_app_targets() {
                        Ok(()) => IpcResponse::Ok {
                            data: ResponseData::Id(id),
                        },
                        Err(message) => IpcResponse::Err { message },
                    },
                    Err(error) => store_error(error),
                }
            }
            IpcRequest::RemoveAppBlockTarget { id } => match self.store.remove_app_block_target(id)
            {
                Ok(()) => match self.sync_active_app_targets() {
                    Ok(()) => IpcResponse::Ok {
                        data: ResponseData::Unit(()),
                    },
                    Err(message) => IpcResponse::Err { message },
                },
                Err(error) => store_error(error),
            },
            IpcRequest::ListWhitelist => self
                .store
                .list_whitelist()
                .map(|domains| IpcResponse::Ok {
                    data: ResponseData::Domains(domains),
                })
                .unwrap_or_else(store_error),
            IpcRequest::AddWhitelist { domain, client_ts } => {
                let ts = self.resolve_client_ts(client_ts);
                match self.store.add_whitelist_at(&domain, ts) {
                    Ok(id) => match self.sync_active_site_lists() {
                        Ok(()) => IpcResponse::Ok {
                            data: ResponseData::Id(id),
                        },
                        Err(message) => IpcResponse::Err { message },
                    },
                    Err(error) => store_error(error),
                }
            }
            IpcRequest::RemoveWhitelist { id, client_ts } => {
                let ts = self.resolve_client_ts(client_ts);
                match self.store.remove_whitelist_at(id, ts) {
                    Ok(()) => match self.sync_active_site_lists() {
                        Ok(()) => IpcResponse::Ok {
                            data: ResponseData::Unit(()),
                        },
                        Err(message) => IpcResponse::Err { message },
                    },
                    Err(error) => store_error(error),
                }
            }
            IpcRequest::RemoveWhitelistDomain { domain, client_ts } => {
                let ts = self.resolve_client_ts(client_ts);
                match self.store.remove_whitelist_domain_at(&domain, ts) {
                    Ok(()) => match self.sync_active_site_lists() {
                        Ok(()) => IpcResponse::Ok {
                            data: ResponseData::Unit(()),
                        },
                        Err(message) => IpcResponse::Err { message },
                    },
                    Err(error) => store_error(error),
                }
            }
            IpcRequest::ListPresets => self
                .store
                .list_presets()
                .map(|presets| IpcResponse::Ok {
                    data: ResponseData::Presets(presets),
                })
                .unwrap_or_else(store_error),
            IpcRequest::CreatePreset {
                name,
                mode,
                duration_minutes,
                blocklist,
                whitelist,
            } => self
                .store
                .create_preset(&name, mode, duration_minutes, blocklist, whitelist)
                .map(|_| IpcResponse::Ok {
                    data: ResponseData::Unit(()),
                })
                .unwrap_or_else(store_error),
            IpcRequest::DeletePreset { id } => self
                .store
                .delete_preset(id)
                .map(|_| IpcResponse::Ok {
                    data: ResponseData::Unit(()),
                })
                .unwrap_or_else(store_error),
            IpcRequest::StartSession {
                mode,
                duration_minutes,
                preset_id,
            } => self.start_session(mode, duration_minutes, preset_id),
            IpcRequest::StopSession { pass } => self.stop_session(pass),
            IpcRequest::MintStopChallenge => self.mint_stop_challenge(),
            IpcRequest::VerifyStopChallenge { proof } => self.verify_stop_challenge(proof),
            IpcRequest::PrepareTemporaryAllow => self.prepare_temporary_allow(),
            IpcRequest::AddTemporaryAllow {
                domain,
                duration_value,
                duration_unit,
                reason,
                attempt_id,
            } => self.add_temporary_allow(
                &domain,
                duration_value,
                duration_unit,
                &reason,
                &attempt_id,
            ),
            IpcRequest::ListTemporaryAllows => self.list_temporary_allows(),
            IpcRequest::RemoveTemporaryAllow { id } => self.remove_temporary_allow(&id),
            IpcRequest::ListHistory { limit } => self
                .store
                .list_history(limit)
                .map(|sessions| IpcResponse::Ok {
                    data: ResponseData::Sessions(sessions),
                })
                .unwrap_or_else(store_error),
            IpcRequest::ClearHistory => self
                .store
                .clear_history()
                .map(|()| IpcResponse::Ok {
                    data: ResponseData::Unit(()),
                })
                .unwrap_or_else(store_error),
            IpcRequest::GetSettings => self.get_settings(),
            IpcRequest::UpdateSettings {
                os_allowlist_enabled,
                stop_challenge_lockdown,
                stop_challenge_focus,
            } => self.update_settings(
                os_allowlist_enabled,
                stop_challenge_lockdown,
                stop_challenge_focus,
            ),
            IpcRequest::ClearLastBlockedApp => {
                self.app_enforcer.clear_last_blocked_app();
                IpcResponse::Ok {
                    data: ResponseData::Unit(()),
                }
            }
            IpcRequest::ListSchedules => self
                .store
                .list_schedules()
                .map(|schedules| IpcResponse::Ok {
                    data: ResponseData::Schedules(ScheduleList { schedules }),
                })
                .unwrap_or_else(store_error),
            IpcRequest::CreateSchedule { schedule } => {
                let schedules = match self.store.list_schedules() {
                    Ok(s) => s,
                    Err(e) => return store_error(e),
                };
                if let Err(message) = validate_schedule(&schedule, &schedules) {
                    return IpcResponse::Err { message };
                }
                // A schedule whose window is active or starts before the running
                // session ends would take over on a tick, ending the session
                // with no stop challenge.
                let now_local = self.now_utc().with_timezone(&chrono::Local);
                if let Some(session) = &self.active_session {
                    if schedule_overlaps_active_session(&schedule, session, &now_local) {
                        return IpcResponse::Err {
                            message: "Cannot create an immediately active schedule or one overlapping an active focus session. Stop the session first.".into(),
                        };
                    }
                }
                match self.store.create_schedule(&schedule) {
                    Ok(()) => {
                        let now_utc = self.now_utc();
                        let now_local = now_utc.with_timezone(&chrono::Local);
                        if let Err(e) = self.evaluate_schedules_at(&now_local, &now_utc) {
                            let _ = self.store.delete_schedule(&schedule.id);
                            return IpcResponse::Err {
                                message: e.to_string(),
                            };
                        }
                        IpcResponse::Ok {
                            data: ResponseData::Unit(()),
                        }
                    }
                    Err(e) => store_error(e),
                }
            }
            IpcRequest::UpdateSchedule { schedule } => {
                let schedules = match self.store.list_schedules() {
                    Ok(s) => s,
                    Err(e) => return store_error(e),
                };
                if let Err(message) = validate_schedule(&schedule, &schedules) {
                    return IpcResponse::Err { message };
                }
                let now_local = self.now_utc().with_timezone(&chrono::Local);
                if let Some(session) = &self.active_session {
                    if schedule_overlaps_active_session(&schedule, session, &now_local) {
                        return IpcResponse::Err {
                            message: "Cannot move a schedule into an active focus session window. Stop the session first.".into(),
                        };
                    }
                }
                if let Err(e) = self.store.update_schedule(&schedule) {
                    return store_error(e);
                }

                IpcResponse::Ok {
                    data: ResponseData::Unit(()),
                }
            }
            IpcRequest::DeleteSchedule { id } => self.delete_schedule(&id),
        }
    }

    pub fn tick(&mut self) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        let now_utc = self.now_utc();
        if let Some(session) = self.active_session.clone() {
            if session.is_expired_at(now_utc) {
                self.complete_expired_session(session)?;
            } else {
                self.prune_expired_temporary_allows(now_utc);
                if let Err(error) = self.app_enforcer.tick() {
                    error!("app enforcement tick failed; will retry: {error}");
                }
            }
        }

        let now_local = now_utc.with_timezone(&chrono::Local);
        self.evaluate_schedules_at(&now_local, &now_utc)?;
        Ok(())
    }

    pub fn evaluate_schedules_at(
        &mut self,
        now_local: &chrono::DateTime<chrono::Local>,
        now_utc: &chrono::DateTime<Utc>,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        let prev_len = self.schedule_suppressed_until.len();
        self.schedule_suppressed_until
            .retain(|_, until| now_utc < until);
        if self.schedule_suppressed_until.len() != prev_len {
            self.persist_suppressions()?;
        }

        let schedules = self.store.list_schedules()?;

        for schedule in &schedules {
            if let Some(until) = self.schedule_suppressed_until.get(&schedule.id) {
                if now_utc < until {
                    continue;
                }
            }

            if let Some((_start_utc, end_utc)) = schedule_is_active_at(schedule, now_local) {
                if let Some(active) = &self.active_session {
                    if active.scheduled_schedule_id.as_deref() == Some(&schedule.id) {
                        return Ok(());
                    }
                }

                let remaining_sec = (end_utc - *now_utc).num_seconds().max(1) as u64;
                let blocklist = self.store.blocklist_domains()?;
                let whitelist = self.store.whitelist_domains()?;
                let app_targets = self.store.app_block_targets()?;

                if let Some(active) = &self.active_session {
                    tracing::info!(
                        "Scheduled session {} taking over active session",
                        schedule.id
                    );
                    self.app_enforcer.clear()?;
                    let mut old = active.clone();
                    old.end_at(focus_core::session::SessionEndReason::Stopped, *now_utc);
                    self.store.save_session(&old)?;
                    self.active_session = None;
                    self.clear_active_stop_pass();
                    self.pending_stop_challenge = None;
                    self.pending_temp_allow = None;
                }

                let mut session = Session::new(
                    schedule.mode,
                    remaining_sec,
                    blocklist,
                    whitelist,
                    app_targets,
                    None,
                )
                .with_scheduled_schedule_id(Some(schedule.id.clone()));
                session.started_at = *now_utc;

                if let Err(error) = self.store.save_session(&session) {
                    return Err(Box::new(error));
                }
                if let Err(error) = self.mint_stop_pass_for_session(&session) {
                    return Err(Box::new(error));
                }

                if let Err(error) = self.app_enforcer.apply(&session.app_block_targets_snapshot) {
                    tracing::error!("App enforcement for scheduled session failed: {error}");
                    let mut failed = session;
                    failed.end_at(focus_core::session::SessionEndReason::Stopped, *now_utc);
                    let _ = self.store.save_session(&failed);
                    self.clear_active_stop_pass();
                    return Ok(());
                }

                self.active_session = Some(session);
                self.pending_stop_challenge = None;
                self.pending_temp_allow = None;
                tracing::info!("Activated scheduled session {}", schedule.id);
                return Ok(());
            }
        }

        Ok(())
    }

    /// A Windows service stop/restart must preserve active policy. Active session
    /// snapshot and enforcement targets are rehydrated on next start.
    pub fn shutdown(&mut self) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        Ok(())
    }

    fn health(&self) -> ServiceHealth {
        ServiceHealth {
            running: true,
            version: env!("CARGO_PKG_VERSION").to_string(),
        }
    }

    fn active_policy(&self) -> BlockingPolicySnapshot {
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

    fn start_session(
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

    fn delete_schedule(&mut self, id: &str) -> IpcResponse {
        let previous = self.schedule_suppressed_until.remove(id);
        if previous.is_some() {
            if let Err(e) = self.persist_suppressions() {
                if let Some(until) = previous {
                    self.schedule_suppressed_until.insert(id.to_string(), until);
                }
                return store_error(e);
            }
        }
        if let Err(e) = self.store.delete_schedule(id) {
            if let Some(until) = previous {
                self.schedule_suppressed_until.insert(id.to_string(), until);
                let _ = self.persist_suppressions();
            }
            return store_error(e);
        }
        IpcResponse::Ok {
            data: ResponseData::Unit(()),
        }
    }

    fn stop_session(&mut self, pass: Option<ChallengePass>) -> IpcResponse {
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

    fn complete_expired_session(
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

    fn mint_stop_pass_for_session(
        &mut self,
        session: &Session,
    ) -> Result<Option<ChallengePassView>, focus_store::StoreError> {
        let setting_key = match session.mode {
            focus_core::SessionMode::Lockdown => "stop_challenge_lockdown",
            focus_core::SessionMode::Blocklist => "stop_challenge_focus",
        };
        let required = self.store.get_setting_bool(setting_key)?;
        let expires_at = session_expiry(session);
        let minted = if required {
            MintedStopPass {
                token: format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple()),
                session_id: session.id,
                expires_at,
                used: false,
                required: true,
            }
        } else {
            MintedStopPass {
                token: String::new(),
                session_id: session.id,
                expires_at,
                used: false,
                required: false,
            }
        };
        let serialized = serde_json::to_string(&minted)?;
        self.store
            .set_setting(ACTIVE_STOP_PASS_SETTING_KEY, &serialized)?;
        self.active_stop_pass = Some(minted.clone());
        Ok(if required {
            Some(ChallengePassView {
                token: minted.token,
                session_id: session.id,
                expires_at,
            })
        } else {
            None
        })
    }

    fn verify_stop_pass(
        &self,
        session: &Session,
        pass: Option<&ChallengePass>,
        now: DateTime<Utc>,
    ) -> Result<(), String> {
        match &self.active_stop_pass {
            Some(minted) if minted.session_id == session.id => {
                if !minted.required {
                    return Ok(());
                }
                let Some(provided) = pass else {
                    return Err(
                        "A valid stop challenge pass is required to end this session.".into(),
                    );
                };
                let valid = !minted.used
                    && provided.session_id == session.id
                    && !provided.token.is_empty()
                    && provided.token == minted.token
                    && minted.expires_at.is_none_or(|exp| now <= exp);
                if !valid {
                    return Err(
                        "A valid stop challenge pass is required to end this session.".into(),
                    );
                }
                Ok(())
            }
            _ => {
                let setting_key = match session.mode {
                    focus_core::SessionMode::Lockdown => "stop_challenge_lockdown",
                    focus_core::SessionMode::Blocklist => "stop_challenge_focus",
                };
                let required = self
                    .store
                    .get_setting_bool(setting_key)
                    .map_err(|e| e.to_string())?;
                if required {
                    Err("A valid stop challenge pass is required to end this session.".into())
                } else {
                    Ok(())
                }
            }
        }
    }

    fn mint_stop_challenge(&mut self) -> IpcResponse {
        let Some(session) = self.active_session.clone() else {
            self.pending_stop_challenge = None;
            return IpcResponse::Err {
                message: "No active session.".into(),
            };
        };

        let setting_key = match session.mode {
            focus_core::SessionMode::Lockdown => "stop_challenge_lockdown",
            focus_core::SessionMode::Blocklist => "stop_challenge_focus",
        };
        let required = match self.store.get_setting_bool(setting_key) {
            Ok(v) => v,
            Err(error) => return store_error(error),
        };
        if !required {
            return IpcResponse::Err {
                message: "No stop challenge is required for this session.".into(),
            };
        }

        let challenge_type = match (Uuid::new_v4().as_u128() % 5) as u8 {
            0 => StopChallengeType::Countdown,
            1 => StopChallengeType::Typing,
            2 => StopChallengeType::Pattern,
            3 => StopChallengeType::Math,
            _ => StopChallengeType::Reflection,
        };
        let now = self.now_utc();
        let countdown_duration_sec = if challenge_type == StopChallengeType::Countdown {
            Some(DEFAULT_COUNTDOWN_DURATION_SEC)
        } else {
            None
        };
        let challenge = PendingStopChallenge {
            challenge_id: Uuid::new_v4().to_string(),
            session_id: session.id,
            challenge_type,
            minted_at: now,
            expires_at: now + Duration::seconds(STOP_CHALLENGE_TTL_SEC),
            countdown_duration_sec,
        };
        let view = StopChallengeView {
            challenge_id: challenge.challenge_id.clone(),
            session_id: challenge.session_id,
            challenge_type: challenge.challenge_type,
            minted_at: challenge.minted_at,
            expires_at: challenge.expires_at,
            countdown_duration_sec: challenge.countdown_duration_sec,
        };
        self.pending_stop_challenge = Some(challenge);
        IpcResponse::Ok {
            data: ResponseData::StopChallenge(view),
        }
    }

    fn verify_stop_challenge(&mut self, proof: ChallengeProof) -> IpcResponse {
        let Some(session) = self.active_session.clone() else {
            self.pending_stop_challenge = None;
            return IpcResponse::Err {
                message: "No active session.".into(),
            };
        };

        let Some(challenge) = self.pending_stop_challenge.clone() else {
            return IpcResponse::Err {
                message: "No pending stop challenge. Start the stop challenge first.".into(),
            };
        };
        if challenge.session_id != session.id {
            self.pending_stop_challenge = None;
            return IpcResponse::Err {
                message: "Stop challenge belongs to a different session.".into(),
            };
        }
        let now = self.now_utc();
        if now > challenge.expires_at {
            self.pending_stop_challenge = None;
            return IpcResponse::Err {
                message: "Stop challenge expired. Please try again.".into(),
            };
        }

        if let Err(message) = validate_challenge_proof(&challenge, &proof, now) {
            return IpcResponse::Err { message };
        }

        match self.mint_stop_pass_for_session(&session) {
            Ok(Some(pass)) => {
                self.pending_stop_challenge = None;
                IpcResponse::Ok {
                    data: ResponseData::ChallengePass(pass),
                }
            }
            Ok(None) => IpcResponse::Err {
                message: "No stop challenge is required for this session.".into(),
            },
            Err(error) => store_error(error),
        }
    }

    fn get_settings(&self) -> IpcResponse {
        // Real database errors surface instead of silently reading as a default.
        let os_allowlist_enabled = match self.store.get_setting_bool("os_allowlist_enabled") {
            Ok(v) => v,
            Err(e) => return store_error(e),
        };
        let stop_challenge_lockdown = match self.store.get_setting_bool("stop_challenge_lockdown") {
            Ok(v) => v,
            Err(e) => return store_error(e),
        };
        let stop_challenge_focus = match self.store.get_setting_bool("stop_challenge_focus") {
            Ok(v) => v,
            Err(e) => return store_error(e),
        };
        IpcResponse::Ok {
            data: ResponseData::Settings(AppSettings {
                os_allowlist_enabled,
                stop_challenge_lockdown,
                stop_challenge_focus,
            }),
        }
    }

    fn update_settings(
        &mut self,
        os_allowlist_enabled: bool,
        stop_challenge_lockdown: bool,
        stop_challenge_focus: bool,
    ) -> IpcResponse {
        // ADR 0002 clause 5: the challenge in force is the one the session
        // started with. Changing it mid-session is itself a loosening action.
        if self.active_session.is_some() {
            let current_lockdown = match self.store.get_setting_bool("stop_challenge_lockdown") {
                Ok(v) => v,
                Err(e) => return store_error(e),
            };
            let current_focus = match self.store.get_setting_bool("stop_challenge_focus") {
                Ok(v) => v,
                Err(e) => return store_error(e),
            };
            if stop_challenge_lockdown != current_lockdown || stop_challenge_focus != current_focus
            {
                return IpcResponse::Err {
                    message: "Cannot change stop challenge settings while a focus session is active. Stop the session first.".into(),
                };
            }
        }

        let bool_str = |v: bool| if v { "true" } else { "false" };
        if let Err(e) = self
            .store
            .set_setting("os_allowlist_enabled", bool_str(os_allowlist_enabled))
        {
            return store_error(e);
        }
        if let Err(e) = self
            .store
            .set_setting("stop_challenge_lockdown", bool_str(stop_challenge_lockdown))
        {
            return store_error(e);
        }
        if let Err(e) = self
            .store
            .set_setting("stop_challenge_focus", bool_str(stop_challenge_focus))
        {
            return store_error(e);
        }
        IpcResponse::Ok {
            data: ResponseData::Unit(()),
        }
    }

    fn prune_expired_temporary_allows(&mut self, now: DateTime<Utc>) {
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

    fn prepare_temporary_allow(&mut self) -> IpcResponse {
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

    fn add_temporary_allow(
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

    fn list_temporary_allows(&mut self) -> IpcResponse {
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

    fn remove_temporary_allow(&mut self, id: &str) -> IpcResponse {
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

    fn sync_active_app_targets(&mut self) -> Result<(), String> {
        let Some(previous_session) = self.active_session.clone() else {
            return Ok(());
        };
        let targets = self
            .store
            .app_block_targets()
            .map_err(|error| error.to_string())?;
        let mut candidate_session = previous_session.clone();
        candidate_session.app_block_targets_snapshot = targets;

        // Apply app enforcement first. If persistence then fails, restore previous policy so
        // disk snapshot and active enforcement never diverge across a restart.
        self.app_enforcer
            .apply(&candidate_session.app_block_targets_snapshot)?;
        if let Err(error) = self.store.save_session(&candidate_session) {
            return match self
                .app_enforcer
                .apply(&previous_session.app_block_targets_snapshot)
            {
                Ok(()) => Err(error.to_string()),
                Err(rollback_error) => Err(format!(
                    "session persistence failed: {error}; enforcement rollback also failed: {rollback_error}"
                )),
            };
        }
        self.active_session = Some(candidate_session);
        Ok(())
    }

    /// A running session owns a frozen policy and schedule. Removing blocked
    /// targets, changing allowlists, or editing/deleting schedules mid-session
    /// would loosen that policy underneath the user, whether from the desktop
    /// UI or the browser.
    fn session_locked_message(&self, request: &IpcRequest) -> Option<&'static str> {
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

    /// Browser rules use the active session snapshot supplied through native
    /// messaging. Keep that snapshot current when either permanent site list
    /// changes, including changes mirrored from the Chrome extension.
    fn sync_active_site_lists(&mut self) -> Result<(), String> {
        let Some(previous_session) = self.active_session.clone() else {
            return Ok(());
        };
        let blocklist = self
            .store
            .blocklist_domains()
            .map_err(|error| error.to_string())?;
        let whitelist = self
            .store
            .whitelist_domains()
            .map_err(|error| error.to_string())?;
        let mut candidate_session = previous_session;
        candidate_session.blocklist_snapshot = blocklist;
        candidate_session.whitelist_snapshot = whitelist;
        self.store
            .save_session(&candidate_session)
            .map_err(|error| error.to_string())?;
        self.active_session = Some(candidate_session);
        Ok(())
    }
}

fn validate_challenge_proof(
    challenge: &PendingStopChallenge,
    proof: &ChallengeProof,
    now: DateTime<Utc>,
) -> Result<(), String> {
    if let ChallengeProof::Bypass { clicks } = proof {
        if *clicks < 5 {
            return Err("Challenge bypass requirements not met.".into());
        }
        return Ok(());
    }

    let proof_type = match proof {
        ChallengeProof::Countdown => StopChallengeType::Countdown,
        ChallengeProof::Typing { .. } => StopChallengeType::Typing,
        ChallengeProof::Pattern { .. } => StopChallengeType::Pattern,
        ChallengeProof::Math { .. } => StopChallengeType::Math,
        ChallengeProof::Reflection { .. } => StopChallengeType::Reflection,
        ChallengeProof::Bypass { .. } => unreachable!(),
    };
    if proof_type != challenge.challenge_type {
        return Err("Challenge proof type does not match active challenge.".into());
    }

    match proof {
        ChallengeProof::Countdown => {
            let wait_sec = i64::from(
                challenge
                    .countdown_duration_sec
                    .unwrap_or(DEFAULT_COUNTDOWN_DURATION_SEC),
            );
            if now < challenge.minted_at + Duration::seconds(wait_sec) {
                return Err("Countdown challenge is not finished yet.".into());
            }
            Ok(())
        }
        ChallengeProof::Typing { text } => {
            if text != TYPING_CHALLENGE_TEXT {
                return Err("Typing challenge text does not match.".into());
            }
            Ok(())
        }
        ChallengeProof::Pattern { sequence } => {
            let valid = sequence.len() == 10 && sequence.iter().all(|&n| (0..=8).contains(&n));
            if !valid {
                return Err("Pattern challenge is not completed.".into());
            }
            Ok(())
        }
        ChallengeProof::Math { answers } => {
            let valid = answers.len() == 3
                && answers.iter().all(|item| match item.op {
                    MathChallengeOp::Mul => {
                        (10..=99).contains(&item.a)
                            && (2..=9).contains(&item.b)
                            && item.answer == item.a * item.b
                    }
                    MathChallengeOp::Sub => {
                        (100..=999).contains(&item.a)
                            && (10..=99).contains(&item.b)
                            && item.answer == item.a - item.b
                    }
                });
            if !valid {
                return Err("Math challenge answers are incorrect.".into());
            }
            Ok(())
        }
        ChallengeProof::Reflection { text } => {
            if !is_valid_reflection_text(text) {
                return Err("Reflection challenge requirements are not met.".into());
            }
            Ok(())
        }
        ChallengeProof::Bypass { .. } => unreachable!(),
    }
}

fn is_valid_reflection_text(text: &str) -> bool {
    let char_count = text.chars().count();
    if !(80..=400).contains(&char_count) {
        return false;
    }

    let mut prev: Option<char> = None;
    let mut run = 0usize;
    for ch in text.chars() {
        if prev == Some(ch) {
            run += 1;
            if run >= 4 {
                return false;
            }
        } else {
            prev = Some(ch);
            run = 1;
        }
    }

    let lower = text.to_lowercase();
    let words: Vec<&str> = lower.split_whitespace().collect();
    if words.len() < 15 {
        return false;
    }
    let unique: std::collections::HashSet<&str> = words.iter().copied().collect();
    unique.len() * 2 >= words.len()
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

fn session_expiry(session: &Session) -> Option<chrono::DateTime<Utc>> {
    if session.planned_duration_sec == 0 {
        return None;
    }
    let seconds = i64::try_from(session.planned_duration_sec).ok()?;
    session
        .started_at
        .checked_add_signed(Duration::seconds(seconds))
}

fn store_error(error: focus_store::StoreError) -> IpcResponse {
    IpcResponse::Err {
        message: error.to_string(),
    }
}

pub fn parse_time_hh_mm(value: &str) -> Option<(u32, u32)> {
    let parts: Vec<&str> = value.split(':').collect();
    if parts.len() != 2 {
        return None;
    }
    let h: u32 = parts[0].parse().ok()?;
    let m: u32 = parts[1].parse().ok()?;
    if h < 24 && m < 60 {
        Some((h, m))
    } else {
        None
    }
}

pub fn schedule_overlaps_active_session(
    schedule: &Schedule,
    session: &Session,
    now: &chrono::DateTime<chrono::Local>,
) -> bool {
    use chrono::Datelike;
    if schedule_is_active_at(schedule, now).is_some() {
        return true;
    }
    if session.planned_duration_sec == 0 {
        return true;
    }
    let session_end_utc =
        session.started_at + Duration::seconds(session.planned_duration_sec as i64);
    let now_utc = now.with_timezone(&Utc);
    for offset in 0..8 {
        let candidate = *now + Duration::days(offset);
        let day_of_week = candidate.weekday().num_days_from_sunday() as u8;
        if !schedule.days_of_week.contains(&day_of_week) {
            continue;
        }
        let today_key = format!(
            "{:04}-{:02}-{:02}",
            candidate.year(),
            candidate.month(),
            candidate.day()
        );
        if let Some(ends_on) = &schedule.ends_on {
            if &today_key > ends_on {
                continue;
            }
        }
        let Some((sh, sm)) = parse_time_hh_mm(&schedule.start_time) else {
            continue;
        };
        let Some((eh, em)) = parse_time_hh_mm(&schedule.end_time) else {
            continue;
        };
        let Some(start_time) = chrono::NaiveTime::from_hms_opt(sh, sm, 0) else {
            continue;
        };
        let Some(end_time) = chrono::NaiveTime::from_hms_opt(eh, em, 0) else {
            continue;
        };
        if start_time >= end_time {
            continue;
        }
        let date = candidate.date_naive();
        let Some(start_utc) = date
            .and_time(start_time)
            .and_local_timezone(chrono::Local)
            .earliest()
            .map(|dt| dt.with_timezone(&Utc))
        else {
            continue;
        };
        let Some(end_utc) = date
            .and_time(end_time)
            .and_local_timezone(chrono::Local)
            .earliest()
            .map(|dt| dt.with_timezone(&Utc))
        else {
            continue;
        };
        if end_utc > now_utc && start_utc < session_end_utc {
            return true;
        }
    }
    false
}

pub fn schedule_is_active_at(
    schedule: &Schedule,
    now: &chrono::DateTime<chrono::Local>,
) -> Option<(chrono::DateTime<Utc>, chrono::DateTime<Utc>)> {
    use chrono::{Datelike, TimeZone};

    let today_key = format!("{:04}-{:02}-{:02}", now.year(), now.month(), now.day());
    if let Some(ends_on) = &schedule.ends_on {
        if &today_key > ends_on {
            return None;
        }
    }

    let day_of_week = now.weekday().num_days_from_sunday() as u8;
    if !schedule.days_of_week.contains(&day_of_week) {
        return None;
    }

    let (sh, sm) = parse_time_hh_mm(&schedule.start_time)?;
    let (eh, em) = parse_time_hh_mm(&schedule.end_time)?;

    let now_time = now.time();
    let start_time = chrono::NaiveTime::from_hms_opt(sh, sm, 0)?;
    let end_time = chrono::NaiveTime::from_hms_opt(eh, em, 0)?;

    if start_time <= now_time && now_time < end_time {
        let naive_date = now.date_naive();
        let start_naive = naive_date.and_time(start_time);
        let end_naive = naive_date.and_time(end_time);
        let start_dt = now
            .timezone()
            .from_local_datetime(&start_naive)
            .earliest()?
            .with_timezone(&Utc);
        let end_dt = now
            .timezone()
            .from_local_datetime(&end_naive)
            .earliest()?
            .with_timezone(&Utc);
        Some((start_dt, end_dt))
    } else {
        None
    }
}

pub fn validate_schedule(schedule: &Schedule, existing: &[Schedule]) -> Result<(), String> {
    use chrono::Datelike;

    let (sh, sm) = parse_time_hh_mm(&schedule.start_time)
        .ok_or_else(|| "Enter valid start and end times.".to_string())?;
    let (eh, em) = parse_time_hh_mm(&schedule.end_time)
        .ok_or_else(|| "Enter valid start and end times.".to_string())?;

    let start_mins = sh * 60 + sm;
    let end_mins = eh * 60 + em;

    if start_mins >= end_mins {
        return Err("End time must be after start time.".into());
    }

    if schedule.days_of_week.is_empty() {
        return Err("Choose at least one day.".into());
    }

    for day in &schedule.days_of_week {
        if *day > 6 {
            return Err("Days of week must be between 0 and 6.".into());
        }
    }

    let today = chrono::Local::now();
    let today_key = format!(
        "{:04}-{:02}-{:02}",
        today.year(),
        today.month(),
        today.day()
    );

    if let Some(ends_on) = &schedule.ends_on {
        if chrono::NaiveDate::parse_from_str(ends_on, "%Y-%m-%d").is_err() {
            return Err("Choose a valid end date.".into());
        }
        if ends_on < &today_key {
            return Err("End date cannot be in the past.".into());
        }
    }

    for other in existing {
        if other.id == schedule.id {
            continue;
        }

        let first_ends_on = schedule.ends_on.as_deref();
        let second_ends_on = other.ends_on.as_deref();
        let dates_overlap = (first_ends_on.is_none()
            || first_ends_on.unwrap() >= today_key.as_str())
            && (second_ends_on.is_none() || second_ends_on.unwrap() >= today_key.as_str());

        if !dates_overlap {
            continue;
        }

        let days_intersect = schedule
            .days_of_week
            .iter()
            .any(|d| other.days_of_week.contains(d));
        if !days_intersect {
            continue;
        }

        if let (Some((osh, osm)), Some((oeh, oem))) = (
            parse_time_hh_mm(&other.start_time),
            parse_time_hh_mm(&other.end_time),
        ) {
            let o_start = osh * 60 + osm;
            let o_end = oeh * 60 + oem;
            if start_mins < o_end && end_mins > o_start {
                return Err(format!(
                    "Schedule overlaps with {}–{} on shared days.",
                    other.start_time, other.end_time
                ));
            }
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::{FakeEnforcer, TempDb};
    use focus_core::{AppBlockTarget, EnforcementMode, SessionStatus};
    use uuid::Uuid;

    const TEST_EXE: &str = r"C:\Program Files\Example\example.exe";

    fn target() -> AppBlockTarget {
        AppBlockTarget::Executable {
            path: TEST_EXE.into(),
        }
    }

    /// A session already written to the store, with a controllable age, so the
    /// recovery and expiry paths are deterministic instead of sleep-based.
    fn seed_session(
        store: &FocusStore,
        age_sec: i64,
        duration_sec: u64,
        targets: Vec<AppBlockTarget>,
    ) -> Session {
        let mut session = Session::new(
            focus_core::SessionMode::Lockdown,
            duration_sec,
            Vec::new(),
            Vec::new(),
            targets,
            None,
        );
        session.started_at = Utc::now() - Duration::seconds(age_sec);
        store.save_session(&session).expect("seed session");
        session
    }

    fn status(manager: &mut SessionManager) -> focus_core::ServiceStatus {
        match manager.handle_request(IpcRequest::GetStatus) {
            IpcResponse::Ok {
                data: ResponseData::Status(status),
            } => status,
            other => panic!("status request failed: {other:?}"),
        }
    }

    fn history(manager: &mut SessionManager) -> Vec<Session> {
        match manager.handle_request(IpcRequest::ListHistory { limit: 20 }) {
            IpcResponse::Ok {
                data: ResponseData::Sessions(sessions),
            } => sessions,
            other => panic!("history request failed: {other:?}"),
        }
    }

    fn domains(manager: &mut SessionManager, request: IpcRequest) -> Vec<String> {
        match manager.handle_request(request) {
            IpcResponse::Ok {
                data: ResponseData::Domains(entries),
            } => entries.into_iter().map(|entry| entry.domain).collect(),
            other => panic!("domain list request failed: {other:?}"),
        }
    }

    fn domain_lists(manager: &mut SessionManager) -> (Vec<String>, Vec<String>) {
        (
            domains(manager, IpcRequest::ListBlocklist),
            domains(manager, IpcRequest::ListWhitelist),
        )
    }

    #[test]
    fn start_session_applies_saved_targets_and_reports_mode() {
        let db = TempDb::new();
        let store = db.open();
        store.add_app_block_target(&target()).expect("seed target");

        let (fake, log) = FakeEnforcer::new(EnforcementMode::KernelEvents);
        let mut manager = SessionManager::with_enforcement(store, Box::new(fake)).expect("manager");
        reset(&log);

        let response = manager.handle_request(IpcRequest::StartSession {
            mode: focus_core::SessionMode::Lockdown,
            duration_minutes: 25,
            preset_id: None,
        });
        assert!(matches!(response, IpcResponse::Ok { .. }), "{response:?}");

        let log = log.lock().unwrap();
        assert_eq!(log.applied, vec![vec![target()]]);
        assert_eq!(log.events, vec!["apply:1".to_string()]);
        drop(log);

        let status = status(&mut manager);
        assert!(status.active_session.is_some());
        assert_eq!(status.enforcement_mode, EnforcementMode::KernelEvents);
    }

    #[test]
    fn start_session_with_unknown_preset_is_rejected() {
        let db = TempDb::new();
        let store = db.open();

        let (fake, log) = FakeEnforcer::new(EnforcementMode::KernelEvents);
        let mut manager = SessionManager::with_enforcement(store, Box::new(fake)).expect("manager");
        reset(&log);

        let response = manager.handle_request(IpcRequest::StartSession {
            mode: focus_core::SessionMode::Blocklist,
            duration_minutes: 25,
            preset_id: Some(Uuid::nil()),
        });
        match response {
            IpcResponse::Err { message } => {
                assert!(message.contains("Preset not found"), "{message}");
            }
            other => panic!("a missing preset must not start a session: {other:?}"),
        }

        assert!(
            status(&mut manager).active_session.is_none(),
            "no session may be left active after a rejected preset start"
        );
        assert_eq!(log.lock().unwrap().events, Vec::<String>::new());
    }

    #[test]
    fn start_session_uses_the_preset_domain_lists() {
        let db = TempDb::new();
        let store = db.open();
        store
            .add_blocklist("global.example.com")
            .expect("seed global blocklist");
        store
            .add_whitelist("global-allow.example.com")
            .expect("seed global whitelist");
        let preset = store
            .create_preset(
                "Deep Work",
                focus_core::SessionMode::Blocklist,
                40,
                vec!["preset.example.com".into()],
                vec!["preset-allow.example.com".into()],
            )
            .expect("create preset");

        let (fake, _log) = FakeEnforcer::new(EnforcementMode::KernelEvents);
        let mut manager = SessionManager::with_enforcement(store, Box::new(fake)).expect("manager");

        let response = manager.handle_request(IpcRequest::StartSession {
            mode: focus_core::SessionMode::Lockdown,
            duration_minutes: 5,
            preset_id: Some(preset.id),
        });
        assert!(matches!(response, IpcResponse::Ok { .. }), "{response:?}");

        let view = status(&mut manager)
            .active_session
            .expect("preset session is active");
        // The preset owns mode, duration, and lists; the request's own values
        // and the store's global lists must not leak into the session.
        assert_eq!(view.session.mode, focus_core::SessionMode::Blocklist);
        assert_eq!(view.session.planned_duration_sec, 40 * 60);
        assert_eq!(
            view.session.blocklist_snapshot,
            vec!["preset.example.com".to_string()]
        );
        assert_eq!(
            view.session.whitelist_snapshot,
            vec!["preset-allow.example.com".to_string()]
        );
    }

    #[test]
    fn start_session_rejects_oversized_preset_snapshot() {
        let db = TempDb::new();
        let store = db.open();
        let oversized: Vec<String> = (0..=focus_store::MAX_LIST_ENTRIES)
            .map(|i| format!("site-{i}.example.com"))
            .collect();
        let json = serde_json::to_string(&oversized).expect("serialize oversized list");
        let preset_id = uuid::Uuid::new_v4();
        let conn = rusqlite::Connection::open(db.path()).expect("open db");
        conn.execute(
            "INSERT INTO presets (id, name, mode, duration_minutes, blocklist_json, whitelist_json) VALUES (?1, 'Legacy Oversized', 'blocklist', 25, ?2, '[]')",
            rusqlite::params![preset_id.to_string(), json],
        )
        .expect("insert oversized legacy preset");

        let (fake, _log) = FakeEnforcer::new(EnforcementMode::KernelEvents);
        let mut manager = SessionManager::with_enforcement(store, Box::new(fake)).expect("manager");
        let response = manager.handle_request(IpcRequest::StartSession {
            mode: focus_core::SessionMode::Blocklist,
            duration_minutes: 25,
            preset_id: Some(preset_id),
        });
        assert!(
            matches!(response, IpcResponse::Err { ref message } if message.contains("2000")),
            "expected oversized preset rejection, got {response:?}"
        );
    }

    #[test]
    fn start_session_with_empty_preset_lists_falls_back_to_global_lists() {
        let db = TempDb::new();
        let store = db.open();
        store
            .add_blocklist("global.example.com")
            .expect("seed global blocklist");
        let preset = store
            .create_preset(
                "Quick Focus",
                focus_core::SessionMode::Blocklist,
                25,
                vec![],
                vec![],
            )
            .expect("create preset");

        let (fake, _log) = FakeEnforcer::new(EnforcementMode::KernelEvents);
        let mut manager = SessionManager::with_enforcement(store, Box::new(fake)).expect("manager");

        let response = manager.handle_request(IpcRequest::StartSession {
            mode: focus_core::SessionMode::Blocklist,
            duration_minutes: 25,
            preset_id: Some(preset.id),
        });
        assert!(matches!(response, IpcResponse::Ok { .. }), "{response:?}");

        let view = status(&mut manager)
            .active_session
            .expect("preset session is active");
        assert_eq!(
            view.session.blocklist_snapshot,
            vec!["global.example.com".to_string()]
        );
    }

    #[test]
    fn domain_keyed_removals_are_dispatchable_over_ipc() {
        let db = TempDb::new();
        let store = db.open();
        let (fake, _log) = FakeEnforcer::new(EnforcementMode::KernelEvents);
        let mut manager = SessionManager::with_enforcement(store, Box::new(fake)).expect("manager");

        let blocklist_id = match manager.handle_request(IpcRequest::AddBlocklist {
            domain: "youtube.com".into(),
            client_ts: 0,
        }) {
            IpcResponse::Ok {
                data: ResponseData::Id(id),
            } => id,
            other => panic!("add blocklist failed: {other:?}"),
        };
        assert!(matches!(
            manager.handle_request(IpcRequest::AddWhitelist {
                domain: "mail.example".into(),
                client_ts: 0,
            }),
            IpcResponse::Ok { .. }
        ));

        // A browser sends the exact string it displayed. Normalization on the
        // service side must still land on the same row.
        assert!(matches!(
            manager.handle_request(IpcRequest::RemoveBlocklistDomain {
                domain: "https://www.YOUTUBE.com/watch?v=1".into(),
                client_ts: 0,
            }),
            IpcResponse::Ok {
                data: ResponseData::Unit(())
            }
        ));
        assert!(matches!(
            manager.handle_request(IpcRequest::RemoveWhitelistDomain {
                domain: "mail.example".into(),
                client_ts: 0,
            }),
            IpcResponse::Ok {
                data: ResponseData::Unit(())
            }
        ));

        let (blocklist, whitelist) = domain_lists(&mut manager);
        assert!(
            blocklist.is_empty(),
            "blocklist should be empty: {blocklist:?}"
        );
        assert!(
            whitelist.is_empty(),
            "whitelist should be empty: {whitelist:?}"
        );

        // A duplicate add after removal is still a single row, not an error.
        let again = match manager.handle_request(IpcRequest::AddBlocklist {
            domain: "youtube.com".into(),
            client_ts: 0,
        }) {
            IpcResponse::Ok {
                data: ResponseData::Id(id),
            } => id,
            other => panic!("re-add failed: {other:?}"),
        };
        assert_ne!(
            again, blocklist_id,
            "the removed row's id must not be reused"
        );
        let (blocklist, _) = domain_lists(&mut manager);
        assert_eq!(blocklist, vec!["youtube.com".to_string()]);
    }

    #[test]
    fn stale_site_list_ipc_mutations_are_noops_and_newer_ones_apply() {
        let db = TempDb::new();
        let store = db.open();
        let (fake, _log) = FakeEnforcer::new(EnforcementMode::KernelEvents);
        let now = Utc::now();
        let now_cell = std::sync::Arc::new(std::sync::Mutex::new(now));
        let reader = now_cell.clone();
        let mut manager = SessionManager::with_enforcement_and_clock(
            store,
            Box::new(fake),
            std::sync::Arc::new(move || *reader.lock().unwrap()),
        )
        .expect("manager");

        let base_ts = now.timestamp_millis();

        // Add at base_ts + 2000; stale remove at base_ts + 1000 is an Ok no-op.
        assert!(matches!(
            manager.handle_request(IpcRequest::AddBlocklist {
                domain: "youtube.com".into(),
                client_ts: base_ts + 2000,
            }),
            IpcResponse::Ok { .. }
        ));
        assert!(matches!(
            manager.handle_request(IpcRequest::RemoveBlocklistDomain {
                domain: "youtube.com".into(),
                client_ts: base_ts + 1000,
            }),
            IpcResponse::Ok { .. }
        ));
        // Legacy caller (client_ts = 0) gets base_ts, which is older than base_ts + 2000.
        assert!(matches!(
            manager.handle_request(IpcRequest::RemoveBlocklistDomain {
                domain: "youtube.com".into(),
                client_ts: 0,
            }),
            IpcResponse::Ok { .. }
        ));
        let (blocklist, _) = domain_lists(&mut manager);
        assert_eq!(blocklist, vec!["youtube.com".to_string()]);

        // Newer remove at base_ts + 3000 deletes it; stale add at base_ts + 2500 is a no-op.
        assert!(matches!(
            manager.handle_request(IpcRequest::RemoveBlocklistDomain {
                domain: "youtube.com".into(),
                client_ts: base_ts + 3000,
            }),
            IpcResponse::Ok { .. }
        ));
        assert!(matches!(
            manager.handle_request(IpcRequest::AddBlocklist {
                domain: "youtube.com".into(),
                client_ts: base_ts + 2500,
            }),
            IpcResponse::Ok { .. }
        ));
        let (blocklist, _) = domain_lists(&mut manager);
        assert!(
            blocklist.is_empty(),
            "stale add must not resurrect removed domain"
        );

        // Newer add at base_ts + 4000 applies cleanly.
        assert!(matches!(
            manager.handle_request(IpcRequest::AddBlocklist {
                domain: "youtube.com".into(),
                client_ts: base_ts + 4000,
            }),
            IpcResponse::Ok { .. }
        ));
        let (blocklist, _) = domain_lists(&mut manager);
        assert_eq!(blocklist, vec!["youtube.com".to_string()]);
    }

    #[test]
    fn active_session_rejects_list_mutations_that_change_blocking() {
        let db = TempDb::new();
        let store = db.open();
        let seeded = store.add_blocklist("youtube.com").expect("seed blocklist");
        store.add_whitelist("mail.example").expect("seed whitelist");
        let (fake, _log) = FakeEnforcer::new(EnforcementMode::KernelEvents);
        let mut manager = SessionManager::with_enforcement(store, Box::new(fake)).expect("manager");
        let _session = start(&mut manager);

        for request in [
            IpcRequest::RemoveBlocklistDomain {
                domain: "youtube.com".into(),
                client_ts: 0,
            },
            IpcRequest::RemoveBlocklist {
                id: seeded,
                client_ts: 0,
            },
            IpcRequest::AddWhitelist {
                domain: "social.example".into(),
                client_ts: 0,
            },
            IpcRequest::RemoveWhitelistDomain {
                domain: "mail.example".into(),
                client_ts: 0,
            },
        ] {
            match manager.handle_request(request.clone()) {
                IpcResponse::Err { message } => assert!(
                    message.contains("focus session is active"),
                    "session lock must explain the rejection: {message}"
                ),
                other => panic!("mutation must be rejected during a session: {other:?}"),
            }
        }

        let (blocklist, whitelist) = domain_lists(&mut manager);
        assert_eq!(blocklist, vec!["youtube.com".to_string()]);
        assert_eq!(whitelist, vec!["mail.example".to_string()]);

        let active = status(&mut manager)
            .active_session
            .expect("session survived rejected mutations")
            .session;
        assert_eq!(active.blocklist_snapshot, vec!["youtube.com".to_string()]);
        assert_eq!(active.whitelist_snapshot, vec!["mail.example".to_string()]);
    }

    #[test]
    fn stop_session_releases_enforcement_and_records_history() {
        let db = TempDb::new();
        let store = db.open();
        store.add_app_block_target(&target()).expect("seed target");

        let (fake, log) = FakeEnforcer::new(EnforcementMode::KernelEvents);
        let mut manager = SessionManager::with_enforcement(store, Box::new(fake)).expect("manager");
        reset(&log);
        let (started, pass) = start_with_pass(&mut manager, focus_core::SessionMode::Lockdown, 25);

        let response = manager.handle_request(IpcRequest::StopSession { pass });
        assert!(matches!(response, IpcResponse::Ok { .. }), "{response:?}");

        let events = log.lock().unwrap().events.clone();
        assert_eq!(events, vec!["apply:1".to_string(), "clear".to_string()]);

        let status = status(&mut manager);
        assert!(status.active_session.is_none());
        assert_eq!(status.enforcement_mode, EnforcementMode::Inactive);

        let saved = history(&mut manager)
            .into_iter()
            .find(|session| session.id == started.id)
            .expect("stopped session in history");
        assert_eq!(saved.status, SessionStatus::Stopped);
        assert!(saved.ended_at.is_some());
    }

    #[test]
    fn expired_session_is_completed_on_recovery_without_replacing_it() {
        let db = TempDb::new();
        let store = db.open();
        let seeded = seed_session(&store, 120, 60, vec![target()]);

        let (fake, log) = FakeEnforcer::new(EnforcementMode::KernelEvents);
        let mut manager = SessionManager::with_enforcement(store, Box::new(fake)).expect("manager");

        // Expiry is cleaned up before any session starts, and never by writing a
        // brand new session over the saved one.
        assert_eq!(log.lock().unwrap().events, vec!["clear".to_string()]);
        assert!(status(&mut manager).active_session.is_none());

        let saved = history(&mut manager)
            .into_iter()
            .find(|session| session.id == seeded.id)
            .expect("the same session must remain in history");
        assert_eq!(saved.status, SessionStatus::Completed);

        let response = manager.handle_request(IpcRequest::StopSession { pass: None });
        assert!(matches!(response, IpcResponse::Ok { .. }));
        assert_eq!(
            log.lock().unwrap().events,
            vec!["clear".to_string()],
            "stopping with no active session must not touch enforcement"
        );
    }

    #[test]
    fn reopening_restores_the_saved_session_identity_and_policy() {
        let db = TempDb::new();
        let store = db.open();
        let seeded = seed_session(&store, 10, 600, vec![target()]);

        let (fake, log) = FakeEnforcer::new(EnforcementMode::KernelEvents);
        let mut manager = SessionManager::with_enforcement(store, Box::new(fake)).expect("manager");

        assert_eq!(log.lock().unwrap().applied, vec![vec![target()]]);
        let active = status(&mut manager)
            .active_session
            .expect("the saved session must be restored");
        assert_eq!(active.session.id, seeded.id);
        assert_eq!(active.session.status, SessionStatus::Active);
    }

    #[test]
    fn expiry_during_a_tick_completes_the_saved_session() {
        let db = TempDb::new();
        let store = db.open();
        // Active on recovery, but its deadline passes while the manager runs.
        let seeded = seed_session(&store, 0, 1, vec![target()]);

        let (fake, log) = FakeEnforcer::new(EnforcementMode::KernelEvents);
        let mut manager = SessionManager::with_enforcement(store, Box::new(fake)).expect("manager");
        assert_eq!(log.lock().unwrap().applied.len(), 1);

        std::thread::sleep(std::time::Duration::from_millis(1100));
        manager.tick().expect("tick");

        let events = log.lock().unwrap().events.clone();
        assert_eq!(events, vec!["apply:1".to_string(), "clear".to_string()]);
        let status = status(&mut manager);
        assert!(status.active_session.is_none());
        assert_eq!(
            status.enforcement_mode,
            EnforcementMode::Inactive,
            "an expired session must leave nothing enforcing, so a newly launched app survives"
        );
        let saved = history(&mut manager)
            .into_iter()
            .find(|session| session.id == seeded.id)
            .expect("completed session in history");
        assert_eq!(saved.status, SessionStatus::Completed);
    }

    #[test]
    fn enforcement_failure_marks_the_session_stopped_and_surfaces_the_error() {
        let db = TempDb::new();
        let store = db.open();
        store.add_app_block_target(&target()).expect("seed target");

        let (fake, log) = FakeEnforcer::failing_apply("subscription refused");
        let mut manager = SessionManager::with_enforcement(store, Box::new(fake)).expect("manager");
        reset(&log);

        let response = manager.handle_request(IpcRequest::StartSession {
            mode: focus_core::SessionMode::Lockdown,
            duration_minutes: 25,
            preset_id: None,
        });
        match response {
            IpcResponse::Err { message } => {
                assert!(message.contains("App enforcement failed"), "{message}");
                assert!(message.contains("subscription refused"), "{message}");
            }
            other => panic!("a failed apply must not be accepted: {other:?}"),
        }

        assert!(status(&mut manager).active_session.is_none());
        assert_eq!(
            log.lock().unwrap().events,
            vec!["apply-failed".to_string()],
            "a failed apply must not be recorded as applied"
        );
    }

    #[test]
    fn rapid_start_stop_cycles_never_apply_before_releasing() {
        let db = TempDb::new();
        let store = db.open();
        store.add_app_block_target(&target()).expect("seed target");

        let (fake, log) = FakeEnforcer::new(EnforcementMode::KernelEvents);
        let mut manager = SessionManager::with_enforcement(store, Box::new(fake)).expect("manager");
        reset(&log);

        for _ in 0..3 {
            let (_session, pass) =
                start_with_pass(&mut manager, focus_core::SessionMode::Lockdown, 25);
            assert!(matches!(
                manager.handle_request(IpcRequest::StopSession { pass }),
                IpcResponse::Ok { .. }
            ));
        }

        assert_eq!(
            log.lock().unwrap().events,
            vec!["apply:1", "clear", "apply:1", "clear", "apply:1", "clear"]
        );
    }

    #[test]
    fn a_session_with_no_app_targets_reports_inactive_enforcement() {
        let db = TempDb::new();
        let store = db.open();
        let (fake, _log) = FakeEnforcer::new(EnforcementMode::KernelEvents);
        let mut manager = SessionManager::with_enforcement(store, Box::new(fake)).expect("manager");

        start(&mut manager);
        let status = status(&mut manager);
        assert!(status.active_session.is_some());
        assert_eq!(
            status.enforcement_mode,
            EnforcementMode::Inactive,
            "with nothing to enforce, the service must not claim kernel-event enforcement"
        );
    }

    #[test]
    fn degraded_blocking_is_visible_in_status_instead_of_looking_healthy() {
        let db = TempDb::new();
        let store = db.open();
        store.add_app_block_target(&target()).expect("seed target");

        let (fake, _log) = FakeEnforcer::in_fallback_mode();
        let mut manager = SessionManager::with_enforcement(store, Box::new(fake)).expect("manager");
        start(&mut manager);

        assert_eq!(
            status(&mut manager).enforcement_mode,
            EnforcementMode::PollingFallback,
            "a run enforced by the 2.5s sweep must be distinguishable from instant blocking"
        );
    }

    #[test]
    fn a_failed_release_keeps_enforcement_and_says_so() {
        let db = TempDb::new();
        let store = db.open();
        store.add_app_block_target(&target()).expect("seed target");

        let (fake, _log) = FakeEnforcer::failing_clear("watcher would not stop");
        let mut manager = SessionManager::with_enforcement(store, Box::new(fake)).expect("manager");
        let (started, pass) = start_with_pass(&mut manager, focus_core::SessionMode::Lockdown, 25);

        match manager.handle_request(IpcRequest::StopSession { pass }) {
            IpcResponse::Err { message } => {
                assert!(
                    message.contains("Could not remove app enforcement"),
                    "{message}"
                );
                assert!(message.contains("watcher would not stop"), "{message}");
            }
            other => panic!("a failed release must not report success: {other:?}"),
        }

        // Still active, and still recorded as active: the session cannot be
        // reported as stopped while enforcement is still in place.
        let status = status(&mut manager);
        assert_eq!(
            status.active_session.map(|view| view.session.id),
            Some(started.id)
        );
        let saved = db
            .open()
            .get_active_session()
            .expect("read active session")
            .expect("the session must still be persisted as active");
        assert_eq!(saved.id, started.id);
    }

    /// Construction clears stale enforcement when no session is saved, which is
    /// correct production behavior but not the subject of the test that follows.
    fn reset(log: &std::sync::Arc<std::sync::Mutex<crate::test_support::FakeLog>>) {
        let mut log = log.lock().unwrap();
        log.events.clear();
        log.applied.clear();
    }

    #[test]
    fn construction_without_a_saved_session_clears_stale_enforcement() {
        let db = TempDb::new();
        let store = db.open();
        let (fake, log) = FakeEnforcer::new(EnforcementMode::KernelEvents);

        let manager = SessionManager::with_enforcement(store, Box::new(fake)).expect("manager");
        assert!(manager.active_session.is_none());
        assert_eq!(log.lock().unwrap().events, vec!["clear".to_string()]);
    }

    fn start_with_pass(
        manager: &mut SessionManager,
        mode: focus_core::SessionMode,
        duration_minutes: u32,
    ) -> (Session, Option<ChallengePass>) {
        let response = manager.handle_request(IpcRequest::StartSession {
            mode,
            duration_minutes,
            preset_id: None,
        });
        let pass = match response {
            IpcResponse::Ok {
                data: ResponseData::SessionStarted(started),
            } => started.challenge_pass.map(Into::into),
            other => panic!("start session failed: {other:?}"),
        };
        let session = status(manager)
            .active_session
            .expect("session is active")
            .session;
        (session, pass)
    }

    fn start(manager: &mut SessionManager) -> Session {
        start_with_pass(manager, focus_core::SessionMode::Lockdown, 25).0
    }

    fn active_pass_for_test(manager: &SessionManager) -> Option<ChallengePass> {
        manager.active_stop_pass.as_ref().and_then(|minted| {
            if minted.required {
                Some(ChallengePass {
                    token: minted.token.clone(),
                    session_id: minted.session_id,
                })
            } else {
                None
            }
        })
    }

    #[test]
    fn schedule_ipc_crud_and_active_deletion_refuses_while_session_active() {
        let db = TempDb::new();
        let store = db.open();
        let (fake, log) = FakeEnforcer::new(EnforcementMode::KernelEvents);
        let mut manager = SessionManager::with_enforcement(store, Box::new(fake)).expect("manager");
        reset(&log);

        let sched = Schedule {
            id: "sched-123".into(),
            start_time: "09:00".into(),
            end_time: "17:00".into(),
            mode: focus_core::SessionMode::Lockdown,
            days_of_week: vec![1, 2, 3],
            ends_on: None,
        };

        // Create
        let resp = manager.handle_request(IpcRequest::CreateSchedule {
            schedule: sched.clone(),
        });
        assert_eq!(
            resp,
            IpcResponse::Ok {
                data: ResponseData::Unit(())
            }
        );

        // List
        let resp = manager.handle_request(IpcRequest::ListSchedules);
        match resp {
            IpcResponse::Ok {
                data: ResponseData::Schedules(list),
            } => {
                assert_eq!(list.schedules.len(), 1);
                assert_eq!(list.schedules[0].id, "sched-123");
            }
            other => panic!("unexpected list response: {other:?}"),
        }

        // Update while idle succeeds
        let mut updated = sched.clone();
        updated.end_time = "18:00".into();
        let resp = manager.handle_request(IpcRequest::UpdateSchedule { schedule: updated });
        assert_eq!(
            resp,
            IpcResponse::Ok {
                data: ResponseData::Unit(())
            }
        );

        // Seed an active session started by this schedule
        let mut active = Session::new(
            focus_core::SessionMode::Lockdown,
            3600,
            vec![],
            vec![],
            vec![],
            None,
        )
        .with_scheduled_schedule_id(Some("sched-123".into()));
        active.status = SessionStatus::Active;
        manager
            .store
            .save_session(&active)
            .expect("save active session");
        manager
            .mint_stop_pass_for_session(&active)
            .expect("mint pass");
        manager.active_session = Some(active);

        // Deleting schedule while session is active must be refused
        let resp = manager.handle_request(IpcRequest::DeleteSchedule {
            id: "sched-123".into(),
        });
        match resp {
            IpcResponse::Err { message } => {
                assert!(
                    message
                        .to_ascii_lowercase()
                        .contains("stop the session first"),
                    "{message}"
                );
            }
            other => panic!("expected refusal while active, got {other:?}"),
        }
        assert!(manager.active_session.is_some());

        // Stop the session with its pass, then deleting succeeds
        let pass = active_pass_for_test(&manager);
        let stop_resp = manager.handle_request(IpcRequest::StopSession { pass });
        assert!(matches!(stop_resp, IpcResponse::Ok { .. }), "{stop_resp:?}");

        let resp = manager.handle_request(IpcRequest::DeleteSchedule {
            id: "sched-123".into(),
        });
        assert_eq!(
            resp,
            IpcResponse::Ok {
                data: ResponseData::Unit(())
            }
        );

        // List is now empty
        let resp = manager.handle_request(IpcRequest::ListSchedules);
        match resp {
            IpcResponse::Ok {
                data: ResponseData::Schedules(list),
            } => {
                assert_eq!(list.schedules.len(), 0);
            }
            other => panic!("unexpected list response: {other:?}"),
        }
    }

    #[test]
    fn scheduled_session_triggers_and_manual_stop_suppresses_retriggering() {
        use chrono::TimeZone;
        let db = TempDb::new();
        let store = db.open();
        let (fake, log) = FakeEnforcer::new(EnforcementMode::KernelEvents);
        // Set time: Monday 2026-08-24 at 10:00:00 Local (inside schedule)
        let monday_local = chrono::Local
            .with_ymd_and_hms(2026, 8, 24, 10, 0, 0)
            .single()
            .unwrap();
        let monday_utc = monday_local.with_timezone(&Utc);
        let (_now_cell, clock) = fake_clock(monday_utc);
        let mut manager = SessionManager::with_enforcement_and_clock(store, Box::new(fake), clock)
            .expect("manager");
        reset(&log);

        // Schedule: Monday to Friday (1..=5), 09:00 to 17:00
        let sched = Schedule {
            id: "sched-work".into(),
            start_time: "09:00".into(),
            end_time: "17:00".into(),
            mode: focus_core::SessionMode::Lockdown,
            days_of_week: vec![1, 2, 3, 4, 5],
            ends_on: None,
        };
        manager
            .store
            .create_schedule(&sched)
            .expect("save schedule");
        manager
            .store
            .add_app_block_target(&target())
            .expect("add target");

        // 1. Evaluate schedule -> triggers scheduled session
        manager
            .evaluate_schedules_at(&monday_local, &monday_utc)
            .expect("eval");
        assert!(manager.active_session.is_some());
        let active = manager.active_session.as_ref().unwrap();
        assert_eq!(active.scheduled_schedule_id.as_deref(), Some("sched-work"));
        assert_eq!(active.mode, focus_core::SessionMode::Lockdown);
        assert_eq!(log.lock().unwrap().applied.len(), 1);

        // 2. Tokenless stop of scheduled Lockdown session is refused; valid pass succeeds and suppresses until 17:00
        let tokenless = manager.handle_request(IpcRequest::StopSession { pass: None });
        assert!(
            matches!(tokenless, IpcResponse::Err { .. }),
            "{tokenless:?}"
        );
        assert!(manager.active_session.is_some());

        let pass = active_pass_for_test(&manager);
        let stop_resp = manager.handle_request(IpcRequest::StopSession { pass });
        assert!(matches!(stop_resp, IpcResponse::Ok { .. }), "{stop_resp:?}");
        assert!(manager.active_session.is_none());
        assert!(manager.schedule_suppressed_until.contains_key("sched-work"));

        // 3. Immediately evaluate again at 10:01:00 -> MUST NOT retrigger
        let next_local = chrono::Local
            .with_ymd_and_hms(2026, 8, 24, 10, 1, 0)
            .single()
            .unwrap();
        let next_utc = next_local.with_timezone(&Utc);
        manager
            .evaluate_schedules_at(&next_local, &next_utc)
            .expect("eval");
        assert!(
            manager.active_session.is_none(),
            "Must stay suppressed after manual stop"
        );

        // 4. Advance time past 17:00 (e.g. 17:01) -> suppression clears
        let evening_local = chrono::Local
            .with_ymd_and_hms(2026, 8, 24, 17, 1, 0)
            .single()
            .unwrap();
        let evening_utc = evening_local.with_timezone(&Utc);
        manager
            .evaluate_schedules_at(&evening_local, &evening_utc)
            .expect("eval");
        assert!(manager.schedule_suppressed_until.is_empty());
        assert!(manager.active_session.is_none());
    }

    #[test]
    fn scheduled_session_supersedes_running_manual_session() {
        use chrono::TimeZone;
        let db = TempDb::new();
        let store = db.open();
        let (fake, log) = FakeEnforcer::new(EnforcementMode::KernelEvents);
        let mut manager = SessionManager::with_enforcement(store, Box::new(fake)).expect("manager");
        reset(&log);

        let sched = Schedule {
            id: "sched-takeover".into(),
            start_time: "14:00".into(),
            end_time: "16:00".into(),
            mode: focus_core::SessionMode::Lockdown,
            days_of_week: vec![1, 2, 3, 4, 5],
            ends_on: None,
        };
        manager
            .store
            .create_schedule(&sched)
            .expect("save schedule");

        // Start a manual blocklist session
        start(&mut manager);
        assert_eq!(
            manager
                .active_session
                .as_ref()
                .unwrap()
                .scheduled_schedule_id,
            None
        );

        // Schedule window opens at 14:00 Monday
        let monday_local = chrono::Local
            .with_ymd_and_hms(2026, 8, 24, 14, 0, 0)
            .single()
            .unwrap();
        let monday_utc = monday_local.with_timezone(&Utc);

        manager
            .evaluate_schedules_at(&monday_local, &monday_utc)
            .expect("eval");
        let active = manager.active_session.as_ref().unwrap();
        assert_eq!(
            active.scheduled_schedule_id.as_deref(),
            Some("sched-takeover")
        );
        assert_eq!(active.mode, focus_core::SessionMode::Lockdown);
    }

    #[test]
    fn stopping_schedule_a_does_not_suppress_schedule_b() {
        use chrono::TimeZone;
        let db = TempDb::new();
        let store = db.open();
        let (fake, log) = FakeEnforcer::new(EnforcementMode::KernelEvents);
        let mut manager = SessionManager::with_enforcement(store, Box::new(fake)).expect("manager");
        reset(&log);

        let sched_a = Schedule {
            id: "sched-a".into(),
            start_time: "09:00".into(),
            end_time: "12:00".into(),
            mode: focus_core::SessionMode::Blocklist,
            days_of_week: vec![1],
            ends_on: None,
        };
        let sched_b = Schedule {
            id: "sched-b".into(),
            start_time: "10:00".into(),
            end_time: "15:00".into(),
            mode: focus_core::SessionMode::Lockdown,
            days_of_week: vec![1],
            ends_on: None,
        };
        manager
            .store
            .create_schedule(&sched_a)
            .expect("save sched_a");
        manager
            .store
            .create_schedule(&sched_b)
            .expect("save sched_b");

        let t1_local = chrono::Local
            .with_ymd_and_hms(2026, 8, 24, 9, 30, 0)
            .single()
            .unwrap();
        let t1_utc = t1_local.with_timezone(&Utc);
        manager
            .evaluate_schedules_at(&t1_local, &t1_utc)
            .expect("eval");
        assert_eq!(
            manager
                .active_session
                .as_ref()
                .unwrap()
                .scheduled_schedule_id
                .as_deref(),
            Some("sched-a")
        );

        manager.handle_request(IpcRequest::StopSession { pass: None });
        assert!(manager.active_session.is_none());
        assert!(manager.schedule_suppressed_until.contains_key("sched-a"));
        assert!(!manager.schedule_suppressed_until.contains_key("sched-b"));

        let t2_local = chrono::Local
            .with_ymd_and_hms(2026, 8, 24, 10, 15, 0)
            .single()
            .unwrap();
        let t2_utc = t2_local.with_timezone(&Utc);
        manager
            .evaluate_schedules_at(&t2_local, &t2_utc)
            .expect("eval");
        assert!(manager.active_session.is_some());
        assert_eq!(
            manager
                .active_session
                .as_ref()
                .unwrap()
                .scheduled_schedule_id
                .as_deref(),
            Some("sched-b")
        );
    }

    #[test]
    fn service_restart_restores_suppression_for_stopped_scheduled_session() {
        let db = TempDb::new();
        let store = db.open();
        let (fake, _log) = FakeEnforcer::new(EnforcementMode::KernelEvents);
        let mut manager = SessionManager::with_enforcement(store, Box::new(fake)).expect("manager");

        let sched = Schedule {
            id: "sched-restart".into(),
            start_time: "09:00".into(),
            end_time: "17:00".into(),
            mode: focus_core::SessionMode::Lockdown,
            days_of_week: vec![1],
            ends_on: None,
        };
        manager
            .store
            .create_schedule(&sched)
            .expect("save schedule");

        let mut session = Session::new(
            focus_core::SessionMode::Lockdown,
            7200,
            vec![],
            vec![],
            vec![],
            None,
        )
        .with_scheduled_schedule_id(Some("sched-restart".into()));
        session.started_at = Utc::now();
        session.status = SessionStatus::Active;
        manager.store.save_session(&session).expect("save session");
        manager
            .mint_stop_pass_for_session(&session)
            .expect("mint pass");
        manager.active_session = Some(session);

        // Deliberate user stop records suppression
        let pass = active_pass_for_test(&manager);
        let resp = manager.handle_request(IpcRequest::StopSession { pass });
        assert!(matches!(resp, IpcResponse::Ok { .. }), "{resp:?}");
        assert!(manager
            .schedule_suppressed_until
            .contains_key("sched-restart"));

        // Restart service: suppression restored
        let store2 = db.open();
        let (fake2, _log2) = FakeEnforcer::new(EnforcementMode::KernelEvents);
        let manager2 =
            SessionManager::with_enforcement(store2, Box::new(fake2)).expect("new manager");

        assert!(manager2
            .schedule_suppressed_until
            .contains_key("sched-restart"));
    }

    #[test]
    fn failed_enforcement_does_not_suppress_schedule_on_restart() {
        let db = TempDb::new();
        let store = db.open();
        let (fake, _log) = FakeEnforcer::new(EnforcementMode::KernelEvents);
        let manager = SessionManager::with_enforcement(store, Box::new(fake)).expect("manager");

        let sched = Schedule {
            id: "sched-failed".into(),
            start_time: "09:00".into(),
            end_time: "17:00".into(),
            mode: focus_core::SessionMode::Lockdown,
            days_of_week: vec![1],
            ends_on: None,
        };
        manager
            .store
            .create_schedule(&sched)
            .expect("save schedule");

        // Simulate failed enforcement saving session as Stopped
        let mut failed = Session::new(
            focus_core::SessionMode::Lockdown,
            7200,
            vec![],
            vec![],
            vec![],
            None,
        )
        .with_scheduled_schedule_id(Some("sched-failed".into()));
        failed.started_at = Utc::now();
        failed.status = SessionStatus::Stopped;
        failed.ended_at = Some(Utc::now());
        manager.store.save_session(&failed).expect("save session");

        // Restart service: schedule must NOT be suppressed because this was not a user stop!
        let store2 = db.open();
        let (fake2, _log2) = FakeEnforcer::new(EnforcementMode::KernelEvents);
        let manager2 =
            SessionManager::with_enforcement(store2, Box::new(fake2)).expect("new manager");

        assert!(!manager2
            .schedule_suppressed_until
            .contains_key("sched-failed"));
    }

    #[test]
    fn deleting_schedule_is_refused_while_session_active_and_clears_suppression_after_stop() {
        let db = TempDb::new();
        let store = db.open();
        let (fake, _log) = FakeEnforcer::new(EnforcementMode::KernelEvents);
        let mut manager = SessionManager::with_enforcement(store, Box::new(fake)).expect("manager");

        let sched = Schedule {
            id: "sched-del".into(),
            start_time: "09:00".into(),
            end_time: "17:00".into(),
            mode: focus_core::SessionMode::Lockdown,
            days_of_week: vec![1],
            ends_on: None,
        };
        manager
            .store
            .create_schedule(&sched)
            .expect("save schedule");

        let mut active = Session::new(
            focus_core::SessionMode::Lockdown,
            3600,
            vec![],
            vec![],
            vec![],
            None,
        )
        .with_scheduled_schedule_id(Some("sched-del".into()));
        active.status = SessionStatus::Active;
        manager.store.save_session(&active).expect("save session");
        manager
            .mint_stop_pass_for_session(&active)
            .expect("mint pass");
        manager.active_session = Some(active);

        let refused = manager.handle_request(IpcRequest::DeleteSchedule {
            id: "sched-del".into(),
        });
        assert!(matches!(refused, IpcResponse::Err { .. }), "{refused:?}");
        assert!(manager.active_session.is_some());

        let pass = active_pass_for_test(&manager);
        let stop_resp = manager.handle_request(IpcRequest::StopSession { pass });
        assert!(matches!(stop_resp, IpcResponse::Ok { .. }), "{stop_resp:?}");
        assert!(manager.schedule_suppressed_until.contains_key("sched-del"));

        let deleted = manager.handle_request(IpcRequest::DeleteSchedule {
            id: "sched-del".into(),
        });
        assert!(matches!(deleted, IpcResponse::Ok { .. }), "{deleted:?}");
        assert!(!manager.schedule_suppressed_until.contains_key("sched-del"));
    }

    #[test]
    fn schedule_validation_rejects_invalid_and_overlapping() {
        let db = TempDb::new();
        let store = db.open();
        let (fake, _log) = FakeEnforcer::new(EnforcementMode::KernelEvents);
        let mut manager = SessionManager::with_enforcement(store, Box::new(fake)).expect("manager");

        let valid = Schedule {
            id: "s1".into(),
            start_time: "09:00".into(),
            end_time: "12:00".into(),
            mode: focus_core::SessionMode::Lockdown,
            days_of_week: vec![1, 2],
            ends_on: None,
        };
        let resp = manager.handle_request(IpcRequest::CreateSchedule { schedule: valid });
        assert_eq!(
            resp,
            IpcResponse::Ok {
                data: ResponseData::Unit(())
            }
        );

        // Overlapping on shared day 2
        let overlap = Schedule {
            id: "s2".into(),
            start_time: "10:00".into(),
            end_time: "14:00".into(),
            mode: focus_core::SessionMode::Blocklist,
            days_of_week: vec![2, 3],
            ends_on: None,
        };
        let resp = manager.handle_request(IpcRequest::CreateSchedule { schedule: overlap });
        assert!(matches!(resp, IpcResponse::Err { .. }));

        // Invalid time
        let invalid_time = Schedule {
            id: "s3".into(),
            start_time: "15:00".into(),
            end_time: "12:00".into(),
            mode: focus_core::SessionMode::Blocklist,
            days_of_week: vec![4],
            ends_on: None,
        };
        let resp = manager.handle_request(IpcRequest::CreateSchedule {
            schedule: invalid_time,
        });
        assert!(matches!(resp, IpcResponse::Err { .. }));
    }

    #[test]
    fn updating_schedule_while_session_active_is_refused() {
        let db = TempDb::new();
        let store = db.open();
        let (fake, _log) = FakeEnforcer::new(EnforcementMode::KernelEvents);
        let mut manager = SessionManager::with_enforcement(store, Box::new(fake)).expect("manager");

        let sched = Schedule {
            id: "sched-update".into(),
            start_time: "09:00".into(),
            end_time: "17:00".into(),
            mode: focus_core::SessionMode::Blocklist,
            days_of_week: vec![0, 1, 2, 3, 4, 5, 6],
            ends_on: None,
        };
        manager
            .store
            .create_schedule(&sched)
            .expect("save schedule");

        let mut active = Session::new(
            focus_core::SessionMode::Blocklist,
            8 * 3600,
            vec![],
            vec![],
            vec![],
            None,
        )
        .with_scheduled_schedule_id(Some("sched-update".into()));
        active.status = SessionStatus::Active;
        manager.store.save_session(&active).expect("save session");
        manager.active_session = Some(active);

        let updated = Schedule {
            id: "sched-update".into(),
            start_time: "00:00".into(),
            end_time: "23:59".into(),
            mode: focus_core::SessionMode::Lockdown,
            days_of_week: vec![0, 1, 2, 3, 4, 5, 6],
            ends_on: None,
        };
        let resp = manager.handle_request(IpcRequest::UpdateSchedule { schedule: updated });
        match resp {
            IpcResponse::Err { message } => {
                assert!(
                    message
                        .to_ascii_lowercase()
                        .contains("stop the session first"),
                    "{message}"
                );
            }
            other => panic!("expected refusal, got {other:?}"),
        }
        assert!(manager.active_session.is_some());
        assert_eq!(
            manager.active_session.as_ref().unwrap().mode,
            focus_core::SessionMode::Blocklist
        );
        let stored = manager
            .store
            .get_schedule("sched-update")
            .expect("get schedule")
            .expect("schedule still exists");
        assert_eq!(stored, sched);
    }

    type ClockCell = std::sync::Arc<std::sync::Mutex<chrono::DateTime<Utc>>>;
    type SharedClock = std::sync::Arc<dyn Fn() -> chrono::DateTime<Utc> + Send + Sync>;

    fn fake_clock(initial: chrono::DateTime<Utc>) -> (ClockCell, SharedClock) {
        let cell = std::sync::Arc::new(std::sync::Mutex::new(initial));
        let reader = std::sync::Arc::clone(&cell);
        let clock: SharedClock = std::sync::Arc::new(move || *reader.lock().unwrap());
        (cell, clock)
    }

    #[test]
    fn tokenless_stop_refused_when_lockdown_on_and_pass_accepted_exactly_once() {
        let db = TempDb::new();
        let store = db.open();
        let (fake, _log) = FakeEnforcer::new(EnforcementMode::KernelEvents);
        let mut manager = SessionManager::with_enforcement(store, Box::new(fake)).expect("manager");

        let (started, pass) = start_with_pass(&mut manager, focus_core::SessionMode::Lockdown, 25);
        let pass = pass.expect("lockdown session must mint a challenge pass");
        assert_eq!(pass.session_id, started.id);

        // Tokenless stop is refused
        let tokenless = manager.handle_request(IpcRequest::StopSession { pass: None });
        match tokenless {
            IpcResponse::Err { message } => {
                assert!(message.to_ascii_lowercase().contains("pass"), "{message}");
            }
            other => panic!("tokenless stop must fail: {other:?}"),
        }
        assert!(manager.active_session.is_some());

        // Wrong token is refused
        let wrong = manager.handle_request(IpcRequest::StopSession {
            pass: Some(ChallengePass {
                token: "wrong-token".into(),
                session_id: started.id,
            }),
        });
        assert!(matches!(wrong, IpcResponse::Err { .. }));
        assert!(manager.active_session.is_some());

        // Valid pass is accepted once
        let ok = manager.handle_request(IpcRequest::StopSession {
            pass: Some(pass.clone()),
        });
        assert!(matches!(ok, IpcResponse::Ok { .. }), "{ok:?}");
        assert!(manager.active_session.is_none());

        // Second use of the same pass fails (both immediately and on a new session)
        let replay_idle = manager.handle_request(IpcRequest::StopSession {
            pass: Some(pass.clone()),
        });
        assert!(matches!(replay_idle, IpcResponse::Err { .. }));

        let (_s2, _p2) = start_with_pass(&mut manager, focus_core::SessionMode::Lockdown, 25);
        let replay_new = manager.handle_request(IpcRequest::StopSession { pass: Some(pass) });
        assert!(matches!(replay_new, IpcResponse::Err { .. }));
        assert!(manager.active_session.is_some());
    }

    #[test]
    fn focus_blocklist_stop_without_pass_succeeds_when_setting_off() {
        let db = TempDb::new();
        let store = db.open();
        let (fake, _log) = FakeEnforcer::new(EnforcementMode::KernelEvents);
        let mut manager = SessionManager::with_enforcement(store, Box::new(fake)).expect("manager");

        let (_started, pass) =
            start_with_pass(&mut manager, focus_core::SessionMode::Blocklist, 25);
        assert!(pass.is_none(), "focus default is off so no pass is needed");

        let ok = manager.handle_request(IpcRequest::StopSession { pass: None });
        assert!(matches!(ok, IpcResponse::Ok { .. }), "{ok:?}");
        assert!(manager.active_session.is_none());

        // When stop_challenge_focus is turned ON, blocklist sessions require a pass too
        let upd = manager.handle_request(IpcRequest::UpdateSettings {
            os_allowlist_enabled: true,
            stop_challenge_lockdown: true,
            stop_challenge_focus: true,
        });
        assert!(matches!(upd, IpcResponse::Ok { .. }));

        let (_s2, p2) = start_with_pass(&mut manager, focus_core::SessionMode::Blocklist, 25);
        assert!(p2.is_some());
        let refused = manager.handle_request(IpcRequest::StopSession { pass: None });
        assert!(matches!(refused, IpcResponse::Err { .. }));
        let stopped = manager.handle_request(IpcRequest::StopSession { pass: p2 });
        assert!(matches!(stopped, IpcResponse::Ok { .. }));
    }

    #[test]
    fn mid_session_remove_app_target_update_schedule_and_delete_schedule_are_refused() {
        let db = TempDb::new();
        let store = db.open();
        let app_id = store
            .add_app_block_target(&target())
            .expect("seed app target");
        let sched = Schedule {
            id: "sched-lock".into(),
            start_time: "09:00".into(),
            end_time: "17:00".into(),
            mode: focus_core::SessionMode::Lockdown,
            days_of_week: vec![1, 2, 3],
            ends_on: None,
        };
        store.create_schedule(&sched).expect("seed schedule");

        let (fake, _log) = FakeEnforcer::new(EnforcementMode::KernelEvents);
        let mut manager = SessionManager::with_enforcement(store, Box::new(fake)).expect("manager");
        let (_started, pass) = start_with_pass(&mut manager, focus_core::SessionMode::Lockdown, 25);

        let mut edited_sched = sched.clone();
        edited_sched.end_time = "18:00".into();

        for req in [
            IpcRequest::RemoveAppBlockTarget { id: app_id },
            IpcRequest::UpdateSchedule {
                schedule: edited_sched,
            },
            IpcRequest::DeleteSchedule {
                id: "sched-lock".into(),
            },
        ] {
            match manager.handle_request(req) {
                IpcResponse::Err { message } => {
                    assert!(
                        message
                            .to_ascii_lowercase()
                            .contains("stop the session first"),
                        "expected stop-first refusal, got: {message}"
                    );
                }
                other => panic!("expected refusal, got {other:?}"),
            }
        }

        // Lists and schedules are completely unchanged
        assert_eq!(manager.store.app_block_targets().unwrap(), vec![target()]);
        assert_eq!(manager.store.list_schedules().unwrap(), vec![sched.clone()]);

        // Once stopped, all mutations succeed
        let stop = manager.handle_request(IpcRequest::StopSession { pass });
        assert!(matches!(stop, IpcResponse::Ok { .. }));
        assert!(matches!(
            manager.handle_request(IpcRequest::RemoveAppBlockTarget { id: app_id }),
            IpcResponse::Ok { .. }
        ));
        assert!(matches!(
            manager.handle_request(IpcRequest::DeleteSchedule {
                id: "sched-lock".into()
            }),
            IpcResponse::Ok { .. }
        ));
    }

    #[test]
    fn creating_an_immediately_active_schedule_is_refused_mid_session() {
        let db = TempDb::new();
        let store = db.open();
        let (fake, _log) = FakeEnforcer::new(EnforcementMode::KernelEvents);
        let mut manager = SessionManager::with_enforcement(store, Box::new(fake)).expect("manager");
        let (_started, pass) = start_with_pass(&mut manager, focus_core::SessionMode::Lockdown, 25);

        // A window that covers today would take over on the next tick and end
        // the running session without a stop challenge.
        let always_on = Schedule {
            id: "sched-now".into(),
            start_time: "00:00".into(),
            end_time: "23:59".into(),
            mode: focus_core::SessionMode::Blocklist,
            days_of_week: vec![0, 1, 2, 3, 4, 5, 6],
            ends_on: None,
        };
        match manager.handle_request(IpcRequest::CreateSchedule {
            schedule: always_on.clone(),
        }) {
            IpcResponse::Err { message } => {
                assert!(message.contains("immediately active schedule"), "{message}")
            }
            other => panic!("expected refusal, got {other:?}"),
        }
        assert!(manager.store.list_schedules().unwrap().is_empty());
        assert!(manager.active_session.is_some());

        // After the session ends the same schedule is allowed again.
        assert!(matches!(
            manager.handle_request(IpcRequest::StopSession { pass }),
            IpcResponse::Ok { .. }
        ));
        assert!(matches!(
            manager.handle_request(IpcRequest::CreateSchedule {
                schedule: always_on
            }),
            IpcResponse::Ok { .. }
        ));
    }

    #[test]
    fn future_schedule_overlap_detects_before_session_end_and_allows_after() {
        use chrono::TimeZone;
        let now_local = chrono::Local
            .with_ymd_and_hms(2026, 6, 15, 10, 0, 0)
            .single()
            .expect("valid local timestamp");
        let mut session = focus_core::Session::new(
            focus_core::SessionMode::Lockdown,
            60 * 60,
            vec![],
            vec![],
            vec![],
            None,
        );
        session.started_at = now_local.with_timezone(&Utc); // ends at 11:00 local

        let overlaps_future = Schedule {
            id: "sched-overlap".into(),
            start_time: "10:30".into(),
            end_time: "11:30".into(),
            mode: focus_core::SessionMode::Blocklist,
            days_of_week: vec![0, 1, 2, 3, 4, 5, 6],
            ends_on: None,
        };
        assert!(schedule_overlaps_active_session(
            &overlaps_future,
            &session,
            &now_local
        ));

        let at_session_end = Schedule {
            id: "sched-exact-end".into(),
            start_time: "11:00".into(),
            end_time: "12:00".into(),
            mode: focus_core::SessionMode::Blocklist,
            days_of_week: vec![0, 1, 2, 3, 4, 5, 6],
            ends_on: None,
        };
        assert!(!schedule_overlaps_active_session(
            &at_session_end,
            &session,
            &now_local
        ));

        let after_session = Schedule {
            id: "sched-after".into(),
            start_time: "11:05".into(),
            end_time: "12:00".into(),
            mode: focus_core::SessionMode::Blocklist,
            days_of_week: vec![0, 1, 2, 3, 4, 5, 6],
            ends_on: None,
        };
        assert!(!schedule_overlaps_active_session(
            &after_session,
            &session,
            &now_local
        ));
    }

    #[test]
    fn temporary_allow_enforces_cap_wait_reason_and_duration_bounds() {
        let db = TempDb::new();
        let store = db.open();
        let (fake, _log) = FakeEnforcer::new(EnforcementMode::KernelEvents);
        let (now_cell, clock) = fake_clock(Utc::now());
        let mut manager = SessionManager::with_enforcement_and_clock(store, Box::new(fake), clock)
            .expect("manager");

        // No active session -> refused
        assert!(matches!(
            manager.handle_request(IpcRequest::PrepareTemporaryAllow),
            IpcResponse::Err { .. }
        ));

        let (_s, _p) = start_with_pass(&mut manager, focus_core::SessionMode::Lockdown, 60);

        // First prepare: 30s wait; early add is refused
        let prep1 = match manager.handle_request(IpcRequest::PrepareTemporaryAllow) {
            IpcResponse::Ok {
                data: ResponseData::TemporaryAllowPrepared(res),
            } => res,
            other => panic!("prepare 1 failed: {other:?}"),
        };
        assert_eq!(prep1.wait_sec, 30);
        assert_eq!(prep1.used_count, 0);
        assert_eq!(prep1.max_count, 5);
        assert_eq!(prep1.remaining_count, 5);

        *now_cell.lock().unwrap() += Duration::seconds(29);
        let early = manager.handle_request(IpcRequest::AddTemporaryAllow {
            domain: "docs.com".into(),
            duration_value: 5,
            duration_unit: TemporaryAllowUnit::Minutes,
            reason: "Check docs".into(),
            attempt_id: prep1.attempt_id.clone(),
        });
        match early {
            IpcResponse::Err { message } => assert!(message.contains("Wait"), "{message}"),
            other => panic!("early add must be refused: {other:?}"),
        }

        // Advance past wait: blank reason & duration bounds fail
        *now_cell.lock().unwrap() += Duration::seconds(1);
        let blank_reason = manager.handle_request(IpcRequest::AddTemporaryAllow {
            domain: "docs.com".into(),
            duration_value: 5,
            duration_unit: TemporaryAllowUnit::Minutes,
            reason: "   ".into(),
            attempt_id: prep1.attempt_id.clone(),
        });
        assert!(matches!(blank_reason, IpcResponse::Err { .. }));

        for (val, unit) in [
            (0, TemporaryAllowUnit::Seconds),
            (61, TemporaryAllowUnit::Seconds),
            (61, TemporaryAllowUnit::Minutes),
            (25, TemporaryAllowUnit::Hours),
        ] {
            let bad = manager.handle_request(IpcRequest::AddTemporaryAllow {
                domain: "docs.com".into(),
                duration_value: val,
                duration_unit: unit,
                reason: "Valid reason".into(),
                attempt_id: prep1.attempt_id.clone(),
            });
            assert!(
                matches!(bad, IpcResponse::Err { .. }),
                "duration {val} {unit:?} should be rejected"
            );
        }

        // Valid add #1
        let allow1 = match manager.handle_request(IpcRequest::AddTemporaryAllow {
            domain: "https://www.Docs.com/guide".into(),
            duration_value: 20,
            duration_unit: TemporaryAllowUnit::Minutes,
            reason: "Read API guide".into(),
            attempt_id: prep1.attempt_id,
        }) {
            IpcResponse::Ok {
                data: ResponseData::TemporaryAllow(entry),
            } => entry,
            other => panic!("add 1 failed: {other:?}"),
        };
        assert_eq!(allow1.domain, "docs.com");

        // Grants #2..#5 verify wait progression 60, 90, 120, 150
        for (idx, expected_wait) in [(1u32, 60u64), (2, 90), (3, 120), (4, 150)] {
            let prep = match manager.handle_request(IpcRequest::PrepareTemporaryAllow) {
                IpcResponse::Ok {
                    data: ResponseData::TemporaryAllowPrepared(res),
                } => res,
                other => panic!("prepare failed at {idx}: {other:?}"),
            };
            assert_eq!(prep.wait_sec, expected_wait);
            assert_eq!(prep.used_count, idx);
            assert_eq!(prep.remaining_count, 5 - idx);
            *now_cell.lock().unwrap() += Duration::seconds(expected_wait as i64);

            let added = manager.handle_request(IpcRequest::AddTemporaryAllow {
                domain: format!("site{idx}.com"),
                duration_value: 20,
                duration_unit: TemporaryAllowUnit::Minutes,
                reason: "Needed for task".into(),
                attempt_id: prep.attempt_id,
            });
            assert!(matches!(added, IpcResponse::Ok { .. }), "{added:?}");
        }

        // Remove one allow -> list has 4 entries, yet 6th prepare is STILL refused
        assert!(matches!(
            manager.handle_request(IpcRequest::RemoveTemporaryAllow { id: allow1.id }),
            IpcResponse::Ok { .. }
        ));
        let listed = match manager.handle_request(IpcRequest::ListTemporaryAllows) {
            IpcResponse::Ok {
                data: ResponseData::TemporaryAllows(list),
            } => list.temporary_allows,
            other => panic!("list failed: {other:?}"),
        };
        assert_eq!(listed.len(), 4);

        let sixth = manager.handle_request(IpcRequest::PrepareTemporaryAllow);
        match sixth {
            IpcResponse::Err { message } => {
                assert!(message.contains("5 of 5 used"), "{message}");
            }
            other => panic!("sixth allow must be refused: {other:?}"),
        }
    }

    #[test]
    fn temporary_allows_affect_policy_snapshot_persist_across_restart_and_clear_on_stop_or_expiry()
    {
        let db = TempDb::new();
        let store = db.open();
        store.add_whitelist("mail.example").expect("seed whitelist");
        let (fake, _log) = FakeEnforcer::new(EnforcementMode::KernelEvents);
        let (now_cell, clock) = fake_clock(Utc::now());
        let mut manager =
            SessionManager::with_enforcement_and_clock(store, Box::new(fake), clock.clone())
                .expect("manager");

        let (_s, pass) = start_with_pass(&mut manager, focus_core::SessionMode::Lockdown, 30);

        // Grant two allows: short (90s so it outlives the 60s wait for #2) and long (24h, clamped to 30m session)
        let p1 = match manager.handle_request(IpcRequest::PrepareTemporaryAllow) {
            IpcResponse::Ok {
                data: ResponseData::TemporaryAllowPrepared(res),
            } => res,
            other => panic!("{other:?}"),
        };
        *now_cell.lock().unwrap() += Duration::seconds(p1.wait_sec as i64);
        assert!(matches!(
            manager.handle_request(IpcRequest::AddTemporaryAllow {
                domain: "short.com".into(),
                duration_value: 2,
                duration_unit: TemporaryAllowUnit::Minutes,
                reason: "Quick lookup".into(),
                attempt_id: p1.attempt_id,
            }),
            IpcResponse::Ok { .. }
        ));

        let p2 = match manager.handle_request(IpcRequest::PrepareTemporaryAllow) {
            IpcResponse::Ok {
                data: ResponseData::TemporaryAllowPrepared(res),
            } => res,
            other => panic!("{other:?}"),
        };
        *now_cell.lock().unwrap() += Duration::seconds(p2.wait_sec as i64);
        assert!(matches!(
            manager.handle_request(IpcRequest::AddTemporaryAllow {
                domain: "longer.com".into(),
                duration_value: 24,
                duration_unit: TemporaryAllowUnit::Hours,
                reason: "Reference docs".into(),
                attempt_id: p2.attempt_id,
            }),
            IpcResponse::Ok { .. }
        ));

        // Policy snapshot has both in allowed_domains & temporary_allows, without mutating permanent whitelist
        let policy = match manager.handle_request(IpcRequest::GetActivePolicy) {
            IpcResponse::Ok {
                data: ResponseData::Policy(p),
            } => p,
            other => panic!("{other:?}"),
        };
        assert_eq!(policy.whitelist, vec!["mail.example".to_string()]);
        assert_eq!(
            policy.allowed_domains,
            vec![
                "mail.example".to_string(),
                "short.com".to_string(),
                "longer.com".to_string()
            ]
        );
        assert_eq!(policy.temporary_allows.len(), 2);

        // Restart service: temporary allows & used count survive
        let store2 = db.open();
        let (fake2, _log2) = FakeEnforcer::new(EnforcementMode::KernelEvents);
        let mut manager2 =
            SessionManager::with_enforcement_and_clock(store2, Box::new(fake2), clock.clone())
                .expect("restarted manager");
        let p3 = match manager2.handle_request(IpcRequest::PrepareTemporaryAllow) {
            IpcResponse::Ok {
                data: ResponseData::TemporaryAllowPrepared(res),
            } => res,
            other => panic!("{other:?}"),
        };
        assert_eq!(p3.used_count, 2);
        assert_eq!(p3.wait_sec, 90);

        // Advance past short.com's 2m expiry -> tick prunes it and policy drops it
        *now_cell.lock().unwrap() += Duration::seconds(61);
        manager2.tick().expect("tick");
        let policy_after_prune = match manager2.handle_request(IpcRequest::GetActivePolicy) {
            IpcResponse::Ok {
                data: ResponseData::Policy(p),
            } => p,
            other => panic!("{other:?}"),
        };
        assert_eq!(
            policy_after_prune.allowed_domains,
            vec!["mail.example".to_string(), "longer.com".to_string()]
        );
        assert_eq!(policy_after_prune.temporary_allows.len(), 1);
        assert_eq!(policy_after_prune.temporary_allows[0].domain, "longer.com");

        // Stop session -> temporary allows cleared everywhere
        let stopped = manager2.handle_request(IpcRequest::StopSession { pass });
        assert!(matches!(stopped, IpcResponse::Ok { .. }), "{stopped:?}");

        let policy_after_stop = match manager2.handle_request(IpcRequest::GetActivePolicy) {
            IpcResponse::Ok {
                data: ResponseData::Policy(p),
            } => p,
            other => panic!("{other:?}"),
        };
        assert!(!policy_after_stop.active);
        assert!(policy_after_stop.temporary_allows.is_empty());
        assert_eq!(
            policy_after_stop.allowed_domains,
            vec!["mail.example".to_string()]
        );

        // Natural session expiry without a pass also completes and clears temporary allows
        let (_s2, _p2) = start_with_pass(&mut manager2, focus_core::SessionMode::Lockdown, 10);
        let prep_exp = match manager2.handle_request(IpcRequest::PrepareTemporaryAllow) {
            IpcResponse::Ok {
                data: ResponseData::TemporaryAllowPrepared(res),
            } => res,
            other => panic!("{other:?}"),
        };
        *now_cell.lock().unwrap() += Duration::seconds(prep_exp.wait_sec as i64);
        assert!(matches!(
            manager2.handle_request(IpcRequest::AddTemporaryAllow {
                domain: "expiring.com".into(),
                duration_value: 20,
                duration_unit: TemporaryAllowUnit::Minutes,
                reason: "Until session ends".into(),
                attempt_id: prep_exp.attempt_id,
            }),
            IpcResponse::Ok { .. }
        ));
        *now_cell.lock().unwrap() += Duration::minutes(11);
        manager2.tick().expect("expiry tick");
        assert!(manager2.active_session.is_none());

        let policy_after_expiry = match manager2.handle_request(IpcRequest::GetActivePolicy) {
            IpcResponse::Ok {
                data: ResponseData::Policy(p),
            } => p,
            other => panic!("{other:?}"),
        };
        assert!(!policy_after_expiry.active);
        assert!(policy_after_expiry.temporary_allows.is_empty());
        assert!(!policy_after_expiry
            .allowed_domains
            .contains(&"expiring.com".to_string()));
    }

    #[test]
    fn settings_defaults_and_update_round_trip() {
        let db = TempDb::new();
        let store = db.open();
        let (fake, _log) = FakeEnforcer::new(EnforcementMode::KernelEvents);
        let mut manager = SessionManager::with_enforcement(store, Box::new(fake)).expect("manager");

        let initial = match manager.handle_request(IpcRequest::GetSettings) {
            IpcResponse::Ok {
                data: ResponseData::Settings(s),
            } => s,
            other => panic!("{other:?}"),
        };
        assert_eq!(
            initial,
            AppSettings {
                os_allowlist_enabled: true,
                stop_challenge_lockdown: true,
                stop_challenge_focus: false,
            }
        );

        let update = manager.handle_request(IpcRequest::UpdateSettings {
            os_allowlist_enabled: false,
            stop_challenge_lockdown: false,
            stop_challenge_focus: true,
        });
        assert!(matches!(update, IpcResponse::Ok { .. }));

        let updated = match manager.handle_request(IpcRequest::GetSettings) {
            IpcResponse::Ok {
                data: ResponseData::Settings(s),
            } => s,
            other => panic!("{other:?}"),
        };
        assert_eq!(
            updated,
            AppSettings {
                os_allowlist_enabled: false,
                stop_challenge_lockdown: false,
                stop_challenge_focus: true,
            }
        );
    }

    #[test]
    fn challenge_settings_are_frozen_while_a_session_runs() {
        let db = TempDb::new();
        let store = db.open();
        let (fake, _log) = FakeEnforcer::new(EnforcementMode::KernelEvents);
        let mut manager = SessionManager::with_enforcement(store, Box::new(fake)).expect("manager");

        let (_started, pass) = start_with_pass(&mut manager, focus_core::SessionMode::Lockdown, 25);
        assert!(pass.is_some());

        // Disabling the challenge mid-session would make the pass pointless.
        let refused = manager.handle_request(IpcRequest::UpdateSettings {
            os_allowlist_enabled: true,
            stop_challenge_lockdown: false,
            stop_challenge_focus: false,
        });
        match refused {
            IpcResponse::Err { message } => assert!(
                message.contains("Cannot change stop challenge settings"),
                "{message}"
            ),
            other => panic!("expected refusal, got {other:?}"),
        }

        // A settings write that leaves both challenge switches alone is fine.
        let non_challenge = manager.handle_request(IpcRequest::UpdateSettings {
            os_allowlist_enabled: false,
            stop_challenge_lockdown: true,
            stop_challenge_focus: false,
        });
        assert!(matches!(non_challenge, IpcResponse::Ok { .. }));

        // The session still refuses a tokenless stop, so the frozen setting held.
        let tokenless = manager.handle_request(IpcRequest::StopSession { pass: None });
        assert!(matches!(tokenless, IpcResponse::Err { .. }));
        assert!(manager.active_session.is_some());

        let stopped = manager.handle_request(IpcRequest::StopSession { pass });
        assert!(matches!(stopped, IpcResponse::Ok { .. }));
    }

    fn mint_stop_challenge(manager: &mut SessionManager) -> StopChallengeView {
        match manager.handle_request(IpcRequest::MintStopChallenge) {
            IpcResponse::Ok {
                data: ResponseData::StopChallenge(view),
            } => view,
            other => panic!("expected StopChallenge, got {other:?}"),
        }
    }

    fn mint_stop_challenge_of_type(
        manager: &mut SessionManager,
        challenge_type: StopChallengeType,
    ) -> StopChallengeView {
        let mut view = mint_stop_challenge(manager);
        let pending = manager
            .pending_stop_challenge
            .as_mut()
            .expect("pending challenge after mint");
        pending.challenge_type = challenge_type;
        pending.countdown_duration_sec = if challenge_type == StopChallengeType::Countdown {
            Some(DEFAULT_COUNTDOWN_DURATION_SEC)
        } else {
            None
        };
        view.challenge_type = challenge_type;
        view.countdown_duration_sec = pending.countdown_duration_sec;
        view
    }

    #[test]
    fn mint_stop_challenge_refused_without_session_or_when_mode_toggle_off() {
        let db = TempDb::new();
        let store = db.open();
        let (fake, _log) = FakeEnforcer::new(EnforcementMode::KernelEvents);
        let mut manager = SessionManager::with_enforcement(store, Box::new(fake)).expect("manager");

        // No active session -> refused
        match manager.handle_request(IpcRequest::MintStopChallenge) {
            IpcResponse::Err { message } => assert_eq!(message, "No active session."),
            other => panic!("expected Err, got {other:?}"),
        }

        // Focus mode default has stop_challenge_focus = false -> refused
        let (_started, _pass) =
            start_with_pass(&mut manager, focus_core::SessionMode::Blocklist, 25);
        match manager.handle_request(IpcRequest::MintStopChallenge) {
            IpcResponse::Err { message } => {
                assert_eq!(message, "No stop challenge is required for this session.");
            }
            other => panic!("expected Err, got {other:?}"),
        }
        assert!(matches!(
            manager.handle_request(IpcRequest::StopSession { pass: None }),
            IpcResponse::Ok { .. }
        ));

        // Lockdown mode with stop_challenge_lockdown = false -> refused
        assert!(matches!(
            manager.handle_request(IpcRequest::UpdateSettings {
                os_allowlist_enabled: true,
                stop_challenge_lockdown: false,
                stop_challenge_focus: false,
            }),
            IpcResponse::Ok { .. }
        ));
        let (_started2, _pass2) =
            start_with_pass(&mut manager, focus_core::SessionMode::Lockdown, 25);
        match manager.handle_request(IpcRequest::MintStopChallenge) {
            IpcResponse::Err { message } => {
                assert_eq!(message, "No stop challenge is required for this session.");
            }
            other => panic!("expected Err, got {other:?}"),
        }
    }

    #[test]
    fn mint_stop_challenge_replaces_previous_and_sets_15_minute_ttl() {
        let db = TempDb::new();
        let store = db.open();
        let (fake, _log) = FakeEnforcer::new(EnforcementMode::KernelEvents);
        let (now_cell, clock) = fake_clock(Utc::now());
        let mut manager = SessionManager::with_enforcement_and_clock(store, Box::new(fake), clock)
            .expect("manager");

        let (started, _pass) = start_with_pass(&mut manager, focus_core::SessionMode::Lockdown, 25);
        let first = mint_stop_challenge(&mut manager);
        assert_eq!(first.session_id, started.id);
        assert_eq!(first.expires_at - first.minted_at, Duration::minutes(15));

        *now_cell.lock().unwrap() += Duration::seconds(5);
        let second = mint_stop_challenge(&mut manager);
        assert_ne!(first.challenge_id, second.challenge_id);
        assert_eq!(second.session_id, started.id);
    }

    #[test]
    fn verify_stop_challenge_validates_all_proof_types_and_issues_single_use_pass() {
        use focus_core::MathChallengeAnswer;

        let db = TempDb::new();
        let store = db.open();
        let (fake, _log) = FakeEnforcer::new(EnforcementMode::KernelEvents);
        let (now_cell, clock) = fake_clock(Utc::now());
        let mut manager = SessionManager::with_enforcement_and_clock(store, Box::new(fake), clock)
            .expect("manager");

        // 1. Countdown: rejects before expiry, leaves challenge pending, accepts after 30s
        let (s1, _p1) = start_with_pass(&mut manager, focus_core::SessionMode::Lockdown, 60);
        mint_stop_challenge_of_type(&mut manager, StopChallengeType::Countdown);

        // Wrong proof type leaves pending challenge intact
        assert!(matches!(
            manager.handle_request(IpcRequest::VerifyStopChallenge {
                proof: ChallengeProof::Typing {
                    text: TYPING_CHALLENGE_TEXT.into(),
                },
            }),
            IpcResponse::Err { .. }
        ));
        assert!(manager.pending_stop_challenge.is_some());

        *now_cell.lock().unwrap() += Duration::seconds(29);
        assert!(matches!(
            manager.handle_request(IpcRequest::VerifyStopChallenge {
                proof: ChallengeProof::Countdown,
            }),
            IpcResponse::Err { .. }
        ));
        assert!(manager.pending_stop_challenge.is_some());

        *now_cell.lock().unwrap() += Duration::seconds(1);
        let pass1 = match manager.handle_request(IpcRequest::VerifyStopChallenge {
            proof: ChallengeProof::Countdown,
        }) {
            IpcResponse::Ok {
                data: ResponseData::ChallengePass(pass),
            } => pass,
            other => panic!("expected ChallengePass, got {other:?}"),
        };
        assert_eq!(pass1.session_id, s1.id);
        assert!(manager.pending_stop_challenge.is_none());

        // Returned pass stops the session exactly once
        let stop_pass = ChallengePass::from(pass1);
        assert!(matches!(
            manager.handle_request(IpcRequest::StopSession {
                pass: Some(stop_pass.clone()),
            }),
            IpcResponse::Ok { .. }
        ));
        assert!(matches!(
            manager.handle_request(IpcRequest::StopSession {
                pass: Some(stop_pass),
            }),
            IpcResponse::Err { .. }
        ));

        // 2. Typing
        let (_s2, _p2) = start_with_pass(&mut manager, focus_core::SessionMode::Lockdown, 60);
        mint_stop_challenge_of_type(&mut manager, StopChallengeType::Typing);
        assert!(matches!(
            manager.handle_request(IpcRequest::VerifyStopChallenge {
                proof: ChallengeProof::Typing {
                    text: "wrong text".into(),
                },
            }),
            IpcResponse::Err { .. }
        ));
        let pass2 = match manager.handle_request(IpcRequest::VerifyStopChallenge {
            proof: ChallengeProof::Typing {
                text: TYPING_CHALLENGE_TEXT.into(),
            },
        }) {
            IpcResponse::Ok {
                data: ResponseData::ChallengePass(pass),
            } => pass,
            other => panic!("expected ChallengePass, got {other:?}"),
        };
        assert!(matches!(
            manager.handle_request(IpcRequest::StopSession {
                pass: Some(pass2.into()),
            }),
            IpcResponse::Ok { .. }
        ));

        // 3. Pattern
        let (_s3, _p3) = start_with_pass(&mut manager, focus_core::SessionMode::Lockdown, 60);
        mint_stop_challenge_of_type(&mut manager, StopChallengeType::Pattern);
        assert!(matches!(
            manager.handle_request(IpcRequest::VerifyStopChallenge {
                proof: ChallengeProof::Pattern {
                    sequence: vec![0, 1, 2],
                },
            }),
            IpcResponse::Err { .. }
        ));
        assert!(matches!(
            manager.handle_request(IpcRequest::VerifyStopChallenge {
                proof: ChallengeProof::Pattern {
                    sequence: vec![0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
                },
            }),
            IpcResponse::Err { .. }
        ));
        let pass3 = match manager.handle_request(IpcRequest::VerifyStopChallenge {
            proof: ChallengeProof::Pattern {
                sequence: vec![0, 1, 2, 3, 4, 5, 6, 7, 8, 0],
            },
        }) {
            IpcResponse::Ok {
                data: ResponseData::ChallengePass(pass),
            } => pass,
            other => panic!("expected ChallengePass, got {other:?}"),
        };
        assert!(matches!(
            manager.handle_request(IpcRequest::StopSession {
                pass: Some(pass3.into()),
            }),
            IpcResponse::Ok { .. }
        ));

        // 4. Math
        let (_s4, _p4) = start_with_pass(&mut manager, focus_core::SessionMode::Lockdown, 60);
        mint_stop_challenge_of_type(&mut manager, StopChallengeType::Math);
        // Out-of-range mul operand rejected
        assert!(matches!(
            manager.handle_request(IpcRequest::VerifyStopChallenge {
                proof: ChallengeProof::Math {
                    answers: vec![
                        MathChallengeAnswer {
                            a: 5,
                            b: 2,
                            op: MathChallengeOp::Mul,
                            answer: 10,
                        },
                        MathChallengeAnswer {
                            a: 120,
                            b: 20,
                            op: MathChallengeOp::Sub,
                            answer: 100,
                        },
                        MathChallengeAnswer {
                            a: 12,
                            b: 3,
                            op: MathChallengeOp::Mul,
                            answer: 36,
                        },
                    ],
                },
            }),
            IpcResponse::Err { .. }
        ));
        // Wrong arithmetic answer rejected
        assert!(matches!(
            manager.handle_request(IpcRequest::VerifyStopChallenge {
                proof: ChallengeProof::Math {
                    answers: vec![
                        MathChallengeAnswer {
                            a: 12,
                            b: 3,
                            op: MathChallengeOp::Mul,
                            answer: 35,
                        },
                        MathChallengeAnswer {
                            a: 120,
                            b: 20,
                            op: MathChallengeOp::Sub,
                            answer: 100,
                        },
                        MathChallengeAnswer {
                            a: 15,
                            b: 4,
                            op: MathChallengeOp::Mul,
                            answer: 60,
                        },
                    ],
                },
            }),
            IpcResponse::Err { .. }
        ));
        let pass4 = match manager.handle_request(IpcRequest::VerifyStopChallenge {
            proof: ChallengeProof::Math {
                answers: vec![
                    MathChallengeAnswer {
                        a: 12,
                        b: 3,
                        op: MathChallengeOp::Mul,
                        answer: 36,
                    },
                    MathChallengeAnswer {
                        a: 120,
                        b: 20,
                        op: MathChallengeOp::Sub,
                        answer: 100,
                    },
                    MathChallengeAnswer {
                        a: 15,
                        b: 4,
                        op: MathChallengeOp::Mul,
                        answer: 60,
                    },
                ],
            },
        }) {
            IpcResponse::Ok {
                data: ResponseData::ChallengePass(pass),
            } => pass,
            other => panic!("expected ChallengePass, got {other:?}"),
        };
        assert!(matches!(
            manager.handle_request(IpcRequest::StopSession {
                pass: Some(pass4.into()),
            }),
            IpcResponse::Ok { .. }
        ));

        // 5. Reflection
        let (_s5, _p5) = start_with_pass(&mut manager, focus_core::SessionMode::Lockdown, 60);
        mint_stop_challenge_of_type(&mut manager, StopChallengeType::Reflection);
        assert!(matches!(
            manager.handle_request(IpcRequest::VerifyStopChallenge {
                proof: ChallengeProof::Reflection {
                    text: "too short".into(),
                },
            }),
            IpcResponse::Err { .. }
        ));
        assert!(matches!(
            manager.handle_request(IpcRequest::VerifyStopChallenge {
                proof: ChallengeProof::Reflection {
                    text: "word ".repeat(20),
                },
            }),
            IpcResponse::Err { .. }
        ));
        assert!(matches!(
            manager.handle_request(IpcRequest::VerifyStopChallenge {
                proof: ChallengeProof::Reflection {
                    text: "I need to check something very important right now because my team is waiting on a production release update aaaand more words here.".into(),
                },
            }),
            IpcResponse::Err { .. }
        ));
        let pass5 = match manager.handle_request(IpcRequest::VerifyStopChallenge {
            proof: ChallengeProof::Reflection {
                text: "I need to finish an urgent deployment checklist with my team right now and review the incoming test results carefully.".into(),
            },
        }) {
            IpcResponse::Ok {
                data: ResponseData::ChallengePass(pass),
            } => pass,
            other => panic!("expected ChallengePass, got {other:?}"),
        };
        assert!(matches!(
            manager.handle_request(IpcRequest::StopSession {
                pass: Some(pass5.into()),
            }),
            IpcResponse::Ok { .. }
        ));

        // 6. Bypass requires 5 clicks
        let (_s6, _p6) = start_with_pass(&mut manager, focus_core::SessionMode::Lockdown, 60);
        mint_stop_challenge_of_type(&mut manager, StopChallengeType::Countdown);
        assert!(matches!(
            manager.handle_request(IpcRequest::VerifyStopChallenge {
                proof: ChallengeProof::Bypass { clicks: 4 },
            }),
            IpcResponse::Err { .. }
        ));
        assert!(manager.pending_stop_challenge.is_some());
        let pass6 = match manager.handle_request(IpcRequest::VerifyStopChallenge {
            proof: ChallengeProof::Bypass { clicks: 5 },
        }) {
            IpcResponse::Ok {
                data: ResponseData::ChallengePass(pass),
            } => pass,
            other => panic!("expected ChallengePass, got {other:?}"),
        };
        assert!(matches!(
            manager.handle_request(IpcRequest::StopSession {
                pass: Some(pass6.into()),
            }),
            IpcResponse::Ok { .. }
        ));
    }

    #[test]
    fn verify_stop_challenge_refuses_expired_challenge_and_clears_on_lifecycle_transitions() {
        let db = TempDb::new();
        let store = db.open();
        let (fake, _log) = FakeEnforcer::new(EnforcementMode::KernelEvents);
        let (now_cell, clock) = fake_clock(Utc::now());
        let mut manager =
            SessionManager::with_enforcement_and_clock(store, Box::new(fake), clock.clone())
                .expect("manager");

        let (_s1, p1) = start_with_pass(&mut manager, focus_core::SessionMode::Lockdown, 30);
        mint_stop_challenge_of_type(&mut manager, StopChallengeType::Typing);

        // Expire after 15 minutes
        *now_cell.lock().unwrap() += Duration::minutes(15) + Duration::seconds(1);
        match manager.handle_request(IpcRequest::VerifyStopChallenge {
            proof: ChallengeProof::Typing {
                text: TYPING_CHALLENGE_TEXT.into(),
            },
        }) {
            IpcResponse::Err { message } => assert!(message.contains("expired"), "{message}"),
            other => panic!("expected expiry error, got {other:?}"),
        }
        assert!(manager.pending_stop_challenge.is_none());

        // Mint again, then stop session -> pending challenge cleared
        mint_stop_challenge_of_type(&mut manager, StopChallengeType::Typing);
        assert!(manager.pending_stop_challenge.is_some());
        assert!(matches!(
            manager.handle_request(IpcRequest::StopSession { pass: p1 }),
            IpcResponse::Ok { .. }
        ));
        assert!(manager.pending_stop_challenge.is_none());

        // Mint on next session, then expire session via tick -> pending challenge cleared
        let (_s2, _p2) = start_with_pass(&mut manager, focus_core::SessionMode::Lockdown, 5);
        mint_stop_challenge_of_type(&mut manager, StopChallengeType::Typing);
        assert!(manager.pending_stop_challenge.is_some());
        *now_cell.lock().unwrap() += Duration::minutes(6);
        manager.tick().expect("expiry tick");
        assert!(manager.active_session.is_none());
        assert!(manager.pending_stop_challenge.is_none());

        // Mint on session, then restart manager -> pending challenge cleared (memory-only)
        let (_s3, p3) = start_with_pass(&mut manager, focus_core::SessionMode::Lockdown, 30);
        mint_stop_challenge_of_type(&mut manager, StopChallengeType::Typing);
        let store2 = db.open();
        let (fake2, _log2) = FakeEnforcer::new(EnforcementMode::KernelEvents);
        let mut manager2 =
            SessionManager::with_enforcement_and_clock(store2, Box::new(fake2), clock.clone())
                .expect("restarted manager");
        assert!(manager2.pending_stop_challenge.is_none());
        match manager2.handle_request(IpcRequest::VerifyStopChallenge {
            proof: ChallengeProof::Typing {
                text: TYPING_CHALLENGE_TEXT.into(),
            },
        }) {
            IpcResponse::Err { message } => assert!(message.contains("No pending"), "{message}"),
            other => panic!("expected missing challenge error after restart, got {other:?}"),
        }

        // Schedule takeover clears pending challenge
        mint_stop_challenge_of_type(&mut manager2, StopChallengeType::Typing);
        assert!(manager2.pending_stop_challenge.is_some());
        let now_local = (*now_cell.lock().unwrap()).with_timezone(&chrono::Local);
        use chrono::Datelike;
        let dow = now_local.weekday().num_days_from_sunday() as u8;
        let sched = Schedule {
            id: "sched-takeover".into(),
            start_time: "00:00".into(),
            end_time: "23:59".into(),
            mode: focus_core::SessionMode::Lockdown,
            days_of_week: vec![dow],
            ends_on: None,
        };
        manager2
            .store
            .create_schedule(&sched)
            .expect("seed schedule");
        manager2
            .evaluate_schedules_at(&now_local, &now_cell.lock().unwrap())
            .expect("evaluate schedules");
        assert!(manager2.pending_stop_challenge.is_none());
        let _ = p3;
    }

    #[test]
    fn update_schedule_surfaces_store_errors() {
        let db = TempDb::new();
        let store = db.open();
        let (fake, _log) = FakeEnforcer::new(EnforcementMode::KernelEvents);
        let mut manager = SessionManager::with_enforcement(store, Box::new(fake)).expect("manager");

        // Missing schedule id must fail loudly via IpcResponse::Err, not Ok.
        let missing = Schedule {
            id: "does-not-exist".into(),
            start_time: "09:00".into(),
            end_time: "10:00".into(),
            mode: focus_core::SessionMode::Blocklist,
            days_of_week: vec![1, 2],
            ends_on: None,
        };
        match manager.handle_request(IpcRequest::UpdateSchedule { schedule: missing }) {
            IpcResponse::Err { message } => {
                assert!(message.contains("schedule not found"), "{message}");
            }
            other => panic!("expected error for missing schedule, got {other:?}"),
        }

        // Seed a real schedule, then induce a SQLite write failure on UPDATE.
        let sched = Schedule {
            id: "sched-fail-update".into(),
            start_time: "09:00".into(),
            end_time: "10:00".into(),
            mode: focus_core::SessionMode::Blocklist,
            days_of_week: vec![1, 2],
            ends_on: None,
        };
        manager
            .store
            .create_schedule(&sched)
            .expect("seed schedule");

        let raw = rusqlite::Connection::open(manager.store.path()).expect("open raw sqlite");
        raw.execute_batch(
            "CREATE TRIGGER fail_schedule_update BEFORE UPDATE ON schedules
             BEGIN
                 SELECT RAISE(ABORT, 'simulated schedule write failure');
             END;",
        )
        .expect("install trigger");

        let mut updated = sched.clone();
        updated.end_time = "11:00".into();
        match manager.handle_request(IpcRequest::UpdateSchedule { schedule: updated }) {
            IpcResponse::Err { message } => {
                assert!(
                    message.contains("simulated schedule write failure"),
                    "{message}"
                );
            }
            other => panic!("expected error on failed update, got {other:?}"),
        }

        assert_eq!(
            manager
                .store
                .get_schedule("sched-fail-update")
                .expect("read schedule")
                .expect("schedule present"),
            sched
        );
    }

    #[test]
    fn persist_suppressions_surfaces_store_errors_on_stop_delete_and_prune() {
        let db = TempDb::new();
        let store = db.open();
        let (fake, _log) = FakeEnforcer::new(EnforcementMode::KernelEvents);
        let (now_cell, clock) = fake_clock(Utc::now());
        let mut manager = SessionManager::with_enforcement_and_clock(store, Box::new(fake), clock)
            .expect("manager");

        let sched = Schedule {
            id: "sched-supp".into(),
            start_time: "09:00".into(),
            end_time: "17:00".into(),
            mode: focus_core::SessionMode::Blocklist,
            days_of_week: vec![1, 2, 3],
            ends_on: None,
        };
        manager
            .store
            .create_schedule(&sched)
            .expect("seed schedule");

        let mut active = Session::new(
            focus_core::SessionMode::Blocklist,
            1800,
            vec![],
            vec![],
            vec![],
            None,
        )
        .with_scheduled_schedule_id(Some("sched-supp".into()));
        active.started_at = *now_cell.lock().unwrap();
        manager.store.save_session(&active).expect("save session");
        let pass = manager
            .mint_stop_pass_for_session(&active)
            .expect("mint pass")
            .map(ChallengePass::from);
        manager.active_session = Some(active);

        let raw = rusqlite::Connection::open(manager.store.path()).expect("open raw sqlite");
        raw.execute_batch(
            "CREATE TRIGGER fail_suppression_insert BEFORE INSERT ON settings
             WHEN NEW.key = 'scheduled_suppressions'
             BEGIN
                 SELECT RAISE(ABORT, 'simulated suppression write failure');
             END;
             CREATE TRIGGER fail_suppression_update BEFORE UPDATE ON settings
             WHEN NEW.key = 'scheduled_suppressions'
             BEGIN
                 SELECT RAISE(ABORT, 'simulated suppression write failure');
             END;",
        )
        .expect("install triggers");

        // 1. StopSession on a scheduled session must surface suppression persistence error.
        match manager.handle_request(IpcRequest::StopSession { pass }) {
            IpcResponse::Err { message } => {
                assert!(
                    message.contains("simulated suppression write failure"),
                    "{message}"
                );
            }
            other => panic!("expected suppression persistence error on stop, got {other:?}"),
        }
        assert!(
            !manager.schedule_suppressed_until.contains_key("sched-supp"),
            "failed suppression persistence must roll back in-memory map"
        );

        // Clear active session so DeleteSchedule is allowed, then verify DeleteSchedule surfaces error.
        manager.active_session = None;
        let future = *now_cell.lock().unwrap() + Duration::minutes(10);
        manager
            .schedule_suppressed_until
            .insert("sched-supp".into(), future);

        match manager.handle_request(IpcRequest::DeleteSchedule {
            id: "sched-supp".into(),
        }) {
            IpcResponse::Err { message } => {
                assert!(
                    message.contains("simulated suppression write failure"),
                    "{message}"
                );
            }
            other => panic!("expected suppression persistence error on delete, got {other:?}"),
        }
        assert_eq!(
            manager.schedule_suppressed_until.get("sched-supp"),
            Some(&future)
        );

        // 3. Pruning expired suppressions during evaluate_schedules_at must surface error.
        let expired = *now_cell.lock().unwrap() - Duration::minutes(1);
        manager
            .schedule_suppressed_until
            .insert("sched-supp".into(), expired);
        let now_utc = *now_cell.lock().unwrap();
        let now_local = now_utc.with_timezone(&chrono::Local);
        let err = manager
            .evaluate_schedules_at(&now_local, &now_utc)
            .expect_err("expected pruning persistence error");
        assert!(
            err.to_string()
                .contains("simulated suppression write failure"),
            "{err}"
        );
    }
}
