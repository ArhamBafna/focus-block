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
        let (_session, pass) = start_with_pass(&mut manager, focus_core::SessionMode::Lockdown, 25);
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
    let mut manager =
        SessionManager::with_enforcement_and_clock(store, Box::new(fake), clock).expect("manager");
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
    let manager2 = SessionManager::with_enforcement(store2, Box::new(fake2)).expect("new manager");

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
    let manager2 = SessionManager::with_enforcement(store2, Box::new(fake2)).expect("new manager");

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

    let (_started, pass) = start_with_pass(&mut manager, focus_core::SessionMode::Blocklist, 25);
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
    let mut manager =
        SessionManager::with_enforcement_and_clock(store, Box::new(fake), clock).expect("manager");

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
fn temporary_allows_affect_policy_snapshot_persist_across_restart_and_clear_on_stop_or_expiry() {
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
    let (_started, _pass) = start_with_pass(&mut manager, focus_core::SessionMode::Blocklist, 25);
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
    let (_started2, _pass2) = start_with_pass(&mut manager, focus_core::SessionMode::Lockdown, 25);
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
    let mut manager =
        SessionManager::with_enforcement_and_clock(store, Box::new(fake), clock).expect("manager");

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
    let mut manager =
        SessionManager::with_enforcement_and_clock(store, Box::new(fake), clock).expect("manager");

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
    let mut manager =
        SessionManager::with_enforcement_and_clock(store, Box::new(fake), clock).expect("manager");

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
