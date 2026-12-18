use chrono::{DateTime, Duration, Utc};
use focus_core::{
    AppBlockTargetList, IpcRequest, IpcResponse, ResponseData, ScheduleList, Session,
};
use focus_store::FocusStore;
use std::path::PathBuf;
use std::sync::Arc;

mod challenges;
mod schedules;
mod session_lifecycle;
mod site_lists;
mod temp_allow;
#[cfg(test)]
mod tests;

use challenges::{MintedStopPass, PendingStopChallenge};
#[allow(unused_imports)]
pub use schedules::{
    parse_time_hh_mm, schedule_is_active_at, schedule_overlaps_active_session, validate_schedule,
};
use temp_allow::PendingTempAllowAttempt;

#[cfg(test)]
use challenges::{DEFAULT_COUNTDOWN_DURATION_SEC, TYPING_CHALLENGE_TEXT};
#[cfg(test)]
use focus_core::{
    AppSettings, ChallengePass, ChallengeProof, MathChallengeOp, Schedule, StopChallengeType,
    StopChallengeView, TemporaryAllowUnit,
};

pub struct SessionManager {
    store: FocusStore,
    active_session: Option<Session>,
    app_enforcer: Box<dyn crate::enforcement::Enforcement>,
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
    pub(super) fn now_utc(&self) -> DateTime<Utc> {
        (self.clock)()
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
            IpcRequest::GetStatus => self.get_status(),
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
                self.add_blocklist(&domain, client_ts)
            }
            IpcRequest::RemoveBlocklist { id, client_ts } => self.remove_blocklist(id, client_ts),
            IpcRequest::RemoveBlocklistDomain { domain, client_ts } => {
                self.remove_blocklist_domain(&domain, client_ts)
            }
            IpcRequest::ListAppBlockTargets => self
                .store
                .list_app_block_targets()
                .map(|targets| IpcResponse::Ok {
                    data: ResponseData::AppTargets(AppBlockTargetList { targets }),
                })
                .unwrap_or_else(store_error),
            IpcRequest::AddAppBlockTarget { target } => self.add_app_block_target(&target),
            IpcRequest::RemoveAppBlockTarget { id } => self.remove_app_block_target(id),
            IpcRequest::ListWhitelist => self
                .store
                .list_whitelist()
                .map(|domains| IpcResponse::Ok {
                    data: ResponseData::Domains(domains),
                })
                .unwrap_or_else(store_error),
            IpcRequest::AddWhitelist { domain, client_ts } => {
                self.add_whitelist(&domain, client_ts)
            }
            IpcRequest::RemoveWhitelist { id, client_ts } => self.remove_whitelist(id, client_ts),
            IpcRequest::RemoveWhitelistDomain { domain, client_ts } => {
                self.remove_whitelist_domain(&domain, client_ts)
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
            IpcRequest::CreateSchedule { schedule } => self.create_schedule(schedule),
            IpcRequest::UpdateSchedule { schedule } => self.update_schedule(schedule),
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
                    tracing::error!("app enforcement tick failed; will retry: {error}");
                }
            }
        }

        let now_local = now_utc.with_timezone(&chrono::Local);
        self.evaluate_schedules_at(&now_local, &now_utc)?;
        Ok(())
    }

    /// A Windows service stop/restart must preserve active policy. Active session
    /// snapshot and enforcement targets are rehydrated on next start.
    pub fn shutdown(&mut self) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        Ok(())
    }
}

pub(super) fn session_expiry(session: &Session) -> Option<DateTime<Utc>> {
    if session.planned_duration_sec == 0 {
        return None;
    }
    let seconds = i64::try_from(session.planned_duration_sec).ok()?;
    session
        .started_at
        .checked_add_signed(Duration::seconds(seconds))
}

pub(super) fn store_error(error: focus_store::StoreError) -> IpcResponse {
    IpcResponse::Err {
        message: error.to_string(),
    }
}
