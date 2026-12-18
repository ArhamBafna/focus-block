use super::{store_error, SessionManager};
use crate::app_enforcement::AppEnforcer;
use focus_core::{AppBlockTarget, IpcResponse, ResponseData};

impl SessionManager {
    /// Resolve a site-list mutation timestamp: positive client timestamps are
    /// honored directly; `<= 0` (legacy/unordered callers) falls back to the
    /// service clock in millis, bumped monotonically within the same ms.
    pub(super) fn resolve_client_ts(&mut self, client_ts: i64) -> i64 {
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

    fn sync_site_list_response(&mut self, data: ResponseData) -> IpcResponse {
        match self.sync_active_site_lists() {
            Ok(()) => IpcResponse::Ok { data },
            Err(message) => IpcResponse::Err { message },
        }
    }

    pub(super) fn add_blocklist(&mut self, domain: &str, client_ts: i64) -> IpcResponse {
        let ts = self.resolve_client_ts(client_ts);
        match self.store.add_blocklist_at(domain, ts) {
            Ok(id) => self.sync_site_list_response(ResponseData::Id(id)),
            Err(error) => store_error(error),
        }
    }

    pub(super) fn remove_blocklist(&mut self, id: i64, client_ts: i64) -> IpcResponse {
        let ts = self.resolve_client_ts(client_ts);
        match self.store.remove_blocklist_at(id, ts) {
            Ok(()) => self.sync_site_list_response(ResponseData::Unit(())),
            Err(error) => store_error(error),
        }
    }

    pub(super) fn remove_blocklist_domain(&mut self, domain: &str, client_ts: i64) -> IpcResponse {
        let ts = self.resolve_client_ts(client_ts);
        match self.store.remove_blocklist_domain_at(domain, ts) {
            Ok(()) => self.sync_site_list_response(ResponseData::Unit(())),
            Err(error) => store_error(error),
        }
    }

    pub(super) fn add_whitelist(&mut self, domain: &str, client_ts: i64) -> IpcResponse {
        let ts = self.resolve_client_ts(client_ts);
        match self.store.add_whitelist_at(domain, ts) {
            Ok(id) => self.sync_site_list_response(ResponseData::Id(id)),
            Err(error) => store_error(error),
        }
    }

    pub(super) fn remove_whitelist(&mut self, id: i64, client_ts: i64) -> IpcResponse {
        let ts = self.resolve_client_ts(client_ts);
        match self.store.remove_whitelist_at(id, ts) {
            Ok(()) => self.sync_site_list_response(ResponseData::Unit(())),
            Err(error) => store_error(error),
        }
    }

    pub(super) fn remove_whitelist_domain(&mut self, domain: &str, client_ts: i64) -> IpcResponse {
        let ts = self.resolve_client_ts(client_ts);
        match self.store.remove_whitelist_domain_at(domain, ts) {
            Ok(()) => self.sync_site_list_response(ResponseData::Unit(())),
            Err(error) => store_error(error),
        }
    }

    pub(super) fn add_app_block_target(&mut self, target: &AppBlockTarget) -> IpcResponse {
        let target = match AppEnforcer::validate_target(target) {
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

    pub(super) fn remove_app_block_target(&mut self, id: i64) -> IpcResponse {
        match self.store.remove_app_block_target(id) {
            Ok(()) => match self.sync_active_app_targets() {
                Ok(()) => IpcResponse::Ok {
                    data: ResponseData::Unit(()),
                },
                Err(message) => IpcResponse::Err { message },
            },
            Err(error) => store_error(error),
        }
    }

    pub(super) fn sync_active_app_targets(&mut self) -> Result<(), String> {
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

    /// Browser rules use the active session snapshot supplied through native
    /// messaging. Keep that snapshot current when either permanent site list
    /// changes, including changes mirrored from the Chrome extension.
    pub(super) fn sync_active_site_lists(&mut self) -> Result<(), String> {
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
