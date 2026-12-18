//! Property-based tests for session authority (ADR 0002).
//!
//! Every generated sequence is something a person can actually do from the
//! desktop window or the Chrome popup: start a manual or scheduled session of
//! 15–120 minutes, let seconds and minutes pass, ask for a temporary allow,
//! try to weaken the stop challenge, complete the stop challenge, and stop a
//! scheduled session. There are no corrupt rows, no negative durations and no
//! year-long clock jumps: the point is to explore real orderings, not to invent
//! impossible input.
//!
//! Each case gets its own temporary database and a fake clock, so time only
//! moves when a test says it does.

use crate::session_manager::{schedule_is_active_at, SessionManager};
use crate::test_support::{FakeEnforcer, TempDb};
use chrono::{DateTime, Duration, Local, TimeZone, Utc};
use focus_core::{
    ActiveSessionView, AppSettings, ChallengePass, ChallengeProof, EnforcementMode, IpcRequest,
    IpcResponse, ResponseData, Schedule, Session, SessionMode, SessionStatus,
    TemporaryAllowPrepareResult, TemporaryAllowRecord, TemporaryAllowUnit,
};
use proptest::prelude::*;
use std::sync::{Arc, Mutex};

type ClockCell = Arc<Mutex<DateTime<Utc>>>;

/// One case's isolated world: temp store, fake clock, and a manager wired to a
/// recorder that never touches the machine.
fn world(start: DateTime<Utc>) -> (TempDb, ClockCell, SessionManager) {
    let db = TempDb::new();
    let store = db.open();
    let (fake, _log) = FakeEnforcer::new(EnforcementMode::KernelEvents);
    let cell: ClockCell = Arc::new(Mutex::new(start));
    let reader = Arc::clone(&cell);
    let clock: Arc<dyn Fn() -> DateTime<Utc> + Send + Sync> =
        Arc::new(move || *reader.lock().unwrap());
    let manager =
        SessionManager::with_enforcement_and_clock(store, Box::new(fake), clock).expect("manager");
    (db, cell, manager)
}

fn advance(cell: &ClockCell, secs: u64) {
    *cell.lock().unwrap() += Duration::seconds(secs as i64);
}

fn active(manager: &mut SessionManager) -> Option<ActiveSessionView> {
    match manager.handle_request(IpcRequest::GetStatus) {
        IpcResponse::Ok {
            data: ResponseData::Status(status),
        } => status.active_session,
        other => panic!("status request failed: {other:?}"),
    }
}

fn settings(manager: &mut SessionManager) -> AppSettings {
    match manager.handle_request(IpcRequest::GetSettings) {
        IpcResponse::Ok {
            data: ResponseData::Settings(settings),
        } => settings,
        other => panic!("settings request failed: {other:?}"),
    }
}

/// The user turns every stop challenge on before starting, which is how the
/// "frozen challenge" rule becomes observable for both session modes.
fn enable_both_challenges(manager: &mut SessionManager) {
    let response = manager.handle_request(IpcRequest::UpdateSettings {
        os_allowlist_enabled: false,
        stop_challenge_lockdown: true,
        stop_challenge_focus: true,
    });
    assert!(matches!(response, IpcResponse::Ok { .. }), "{response:?}");
}

fn start(
    manager: &mut SessionManager,
    mode: SessionMode,
    minutes: u32,
) -> (Session, Option<ChallengePass>) {
    match manager.handle_request(IpcRequest::StartSession {
        mode,
        duration_minutes: minutes,
        preset_id: None,
    }) {
        IpcResponse::Ok {
            data: ResponseData::SessionStarted(started),
        } => {
            let session = active(manager).expect("started session is active").session;
            (session, started.challenge_pass.map(Into::into))
        }
        other => panic!("start session failed: {other:?}"),
    }
}

fn prepare(manager: &mut SessionManager) -> Result<TemporaryAllowPrepareResult, String> {
    match manager.handle_request(IpcRequest::PrepareTemporaryAllow) {
        IpcResponse::Ok {
            data: ResponseData::TemporaryAllowPrepared(prepared),
        } => Ok(prepared),
        IpcResponse::Err { message } => Err(message),
        other => panic!("unexpected prepare response: {other:?}"),
    }
}

fn add_allow(
    manager: &mut SessionManager,
    domain: &str,
    value: u32,
    unit: TemporaryAllowUnit,
    reason: &str,
    attempt_id: &str,
) -> Result<TemporaryAllowRecord, String> {
    match manager.handle_request(IpcRequest::AddTemporaryAllow {
        domain: domain.to_string(),
        duration_value: value,
        duration_unit: unit,
        reason: reason.to_string(),
        attempt_id: attempt_id.to_string(),
    }) {
        IpcResponse::Ok {
            data: ResponseData::TemporaryAllow(entry),
        } => Ok(entry),
        IpcResponse::Err { message } => Err(message),
        other => panic!("unexpected add response: {other:?}"),
    }
}

fn listed_allows(manager: &mut SessionManager) -> Vec<TemporaryAllowRecord> {
    match manager.handle_request(IpcRequest::ListTemporaryAllows) {
        IpcResponse::Ok {
            data: ResponseData::TemporaryAllows(list),
        } => list.temporary_allows,
        other => panic!("list allows failed: {other:?}"),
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

/// ADR 0002 clause 7: 30s, then +30s per allow, capped at 150s.
fn expected_wait(used: u32) -> u64 {
    (30 + 30 * u64::from(used)).min(150)
}

fn hh_mm(minute_of_day: u32) -> String {
    format!("{:02}:{:02}", minute_of_day / 60, minute_of_day % 60)
}

fn mode_strategy() -> impl Strategy<Value = SessionMode> {
    prop_oneof![Just(SessionMode::Blocklist), Just(SessionMode::Lockdown)]
}

proptest! {
    #![proptest_config(ProptestConfig {
        cases: 24,
        max_shrink_iters: 128,
        ..ProptestConfig::default()
    })]

    /// ADR 0002 clause 5: while a session runs, turning a challenge off (or
    /// shortening it, which the desktop expresses as a mode toggle) is refused
    /// outright. The same edit is accepted the moment the session ends.
    #[test]
    fn challenge_settings_cannot_be_weakened_mid_session(
        mode in mode_strategy(),
        minutes in 15u32..=120,
        steps in prop::collection::vec(1u64..=60, 1..4),
    ) {
        let (_db, clock, mut manager) = world(Utc::now());
        enable_both_challenges(&mut manager);
        let before = settings(&mut manager);
        let (session, _pass) = start(&mut manager, mode, minutes);

        let budget = u64::from(minutes) * 60;
        let mut elapsed = 0u64;
        for step in steps {
            // Stay inside the session: a real user is trying this while it runs.
            let step = step.min(budget.saturating_sub(elapsed + 1));
            if step == 0 {
                break;
            }
            advance(&clock, step);
            elapsed += step;

            for (lockdown, focus) in [(false, true), (true, false), (false, false)] {
                let response = manager.handle_request(IpcRequest::UpdateSettings {
                    os_allowlist_enabled: before.os_allowlist_enabled,
                    stop_challenge_lockdown: lockdown,
                    stop_challenge_focus: focus,
                });
                prop_assert!(
                    matches!(response, IpcResponse::Err { .. }),
                    "weakening the challenge mid-session must be refused: {response:?}"
                );
            }

            prop_assert_eq!(settings(&mut manager), before.clone());
            let still_active = active(&mut manager).expect("session still running");
            prop_assert_eq!(still_active.session.id, session.id);
            prop_assert!(still_active.remaining_sec.unwrap_or(0) > 0);
        }

        // Let the clock run past the planned end; the tick completes it.
        advance(&clock, budget - elapsed + 1);
        manager.tick().expect("tick");
        prop_assert!(active(&mut manager).is_none());

        let loosened = AppSettings {
            os_allowlist_enabled: false,
            stop_challenge_lockdown: false,
            stop_challenge_focus: false,
        };
        let response = manager.handle_request(IpcRequest::UpdateSettings {
            os_allowlist_enabled: loosened.os_allowlist_enabled,
            stop_challenge_lockdown: loosened.stop_challenge_lockdown,
            stop_challenge_focus: loosened.stop_challenge_focus,
        });
        prop_assert!(matches!(response, IpcResponse::Ok { .. }), "{response:?}");
        prop_assert_eq!(settings(&mut manager), loosened);
    }

    /// ADR 0002 clause 4: a stop pass is minted for one session, is single use,
    /// and every tokenless/forged/stale/expired attempt leaves the session
    /// running.
    #[test]
    fn stop_pass_is_single_use_and_bound_to_its_session(
        mode in mode_strategy(),
        minutes in 15u32..=120,
        sessions in 1usize..=3,
        let_it_expire in any::<bool>(),
    ) {
        let (_db, clock, mut manager) = world(Utc::now());
        enable_both_challenges(&mut manager);
        let mut stale_passes: Vec<ChallengePass> = Vec::new();

        for _ in 0..sessions {
            let (session, minted) = start(&mut manager, mode, minutes);
            let pass = minted.expect("challenge is on for both modes");

            // Tokenless.
            let tokenless = manager.handle_request(IpcRequest::StopSession { pass: None });
            prop_assert!(matches!(tokenless, IpcResponse::Err { .. }), "{tokenless:?}");

            // Forged token bound to the right session.
            let forged = manager.handle_request(IpcRequest::StopSession {
                pass: Some(ChallengePass {
                    token: "not-the-minted-token".into(),
                    session_id: session.id,
                }),
            });
            prop_assert!(matches!(forged, IpcResponse::Err { .. }), "{forged:?}");

            // Right token, wrong session.
            let wrong_session = manager.handle_request(IpcRequest::StopSession {
                pass: Some(ChallengePass {
                    token: pass.token.clone(),
                    session_id: uuid::Uuid::new_v4(),
                }),
            });
            prop_assert!(matches!(wrong_session, IpcResponse::Err { .. }), "{wrong_session:?}");

            // A pass that authorised an earlier stop never authorises this one.
            for stale in &stale_passes {
                let replay = manager.handle_request(IpcRequest::StopSession {
                    pass: Some(stale.clone()),
                });
                prop_assert!(matches!(replay, IpcResponse::Err { .. }), "{replay:?}");
            }
            prop_assert_eq!(active(&mut manager).expect("still running").session.id, session.id);

            if let_it_expire {
                // The pass expires with the session it belongs to: at the planned
                // end it is already too late to use it.
                advance(&clock, u64::from(minutes) * 60 + 1);
                let late = manager.handle_request(IpcRequest::StopSession {
                    pass: Some(pass.clone()),
                });
                prop_assert!(matches!(late, IpcResponse::Err { .. }), "{late:?}");
                manager.tick().expect("tick");
                let ended = history(&mut manager);
                prop_assert_eq!(ended.first().map(|s| s.status), Some(SessionStatus::Completed));
            } else {
                let stopped = manager.handle_request(IpcRequest::StopSession {
                    pass: Some(pass.clone()),
                });
                prop_assert!(matches!(stopped, IpcResponse::Ok { .. }), "{stopped:?}");
                prop_assert!(active(&mut manager).is_none());
                let ended = history(&mut manager);
                prop_assert_eq!(ended.first().map(|s| s.status), Some(SessionStatus::Stopped));
            }

            // Replaying the just-used pass on an idle app is refused.
            let replay_idle = manager.handle_request(IpcRequest::StopSession {
                pass: Some(pass.clone()),
            });
            prop_assert!(matches!(replay_idle, IpcResponse::Err { .. }), "{replay_idle:?}");
            stale_passes.push(pass);
        }
    }

    /// ADR 0002 clause 7: five allows per session, waits of 30/60/90/120/150s,
    /// a written reason, the 1s–60s / 1m–60m / 1h–24h duration bounds, and an
    /// allow that never outlives the session.
    #[test]
    fn temporary_allows_cap_wait_and_expiry_hold(
        mode in mode_strategy(),
        minutes in 15u32..=120,
        early_seconds in prop::collection::vec(0u64..=29, 6),
        durations in prop::collection::vec((1u32..=60, 0u8..=2), 6),
        extra_wait in 1u64..=120,
    ) {
        let (_db, clock, mut manager) = world(Utc::now());
        let (session, _pass) = start(&mut manager, mode, minutes);
        let session_end = session.started_at + Duration::seconds(session.planned_duration_sec as i64);
        let mut granted: u32 = 0;

        for index in 0..6u32 {
            let prepared = prepare(&mut manager);
            if index == 5 {
                let message = prepared.expect_err("the sixth allow must be refused");
                prop_assert!(message.contains("5 of 5 used"), "{message}");
                prop_assert!(active(&mut manager).is_some(), "session is still running");
                break;
            }

            let prepared = prepared.expect("prepare inside the cap");
            prop_assert_eq!(prepared.wait_sec, expected_wait(index));
            prop_assert_eq!(prepared.used_count, index);
            prop_assert_eq!(prepared.remaining_count, 5 - index);

            // Submit too early, like a user who does not wait for the timer.
            let early = early_seconds[index as usize].min(prepared.wait_sec - 1);
            if early > 0 {
                advance(&clock, early);
                let rejected = add_allow(
                    &mut manager,
                    "docs.example",
                    5,
                    TemporaryAllowUnit::Minutes,
                    "read the docs",
                    &prepared.attempt_id,
                );
                let message = rejected.expect_err("an early submit is refused");
                prop_assert!(message.contains("Wait"), "{message}");
            }
            advance(&clock, prepared.wait_sec - early);

            // Bad durations and an empty reason are refused without spending a slot.
            let invalid = [
                (0u32, TemporaryAllowUnit::Seconds),
                (61, TemporaryAllowUnit::Seconds),
                (61, TemporaryAllowUnit::Minutes),
                (25, TemporaryAllowUnit::Hours),
            ][index as usize % 4];
            let bad_duration = add_allow(
                &mut manager,
                "docs.example",
                invalid.0,
                invalid.1,
                "read the docs",
                &prepared.attempt_id,
            );
            prop_assert!(bad_duration.is_err());
            let blank_reason = add_allow(
                &mut manager,
                "docs.example",
                5,
                TemporaryAllowUnit::Minutes,
                "   ",
                &prepared.attempt_id,
            );
            prop_assert!(blank_reason.is_err());

            let (value, unit) = match durations[index as usize].1 {
                0 => (durations[index as usize].0.min(60), TemporaryAllowUnit::Seconds),
                1 => (durations[index as usize].0.min(60), TemporaryAllowUnit::Minutes),
                _ => ((durations[index as usize].0 % 24) + 1, TemporaryAllowUnit::Hours),
            };
            let entry = add_allow(
                &mut manager,
                &format!("site{index}.example"),
                value,
                unit,
                &format!("needed for task {index}"),
                &prepared.attempt_id,
            )
            .expect("a waited-out allow is granted");

            granted += 1;
            let running = active(&mut manager).expect("session still running");
            prop_assert_eq!(running.session.temp_allow_count, granted);
            prop_assert!(
                entry.expires_at <= session_end,
                "an allow must never outlive its session"
            );
        }

        prop_assert_eq!(granted, 5);

        // Some allows may have expired on their own; the cap still counts them.
        advance(&clock, extra_wait);
        let listed = listed_allows(&mut manager);
        let now = *clock.lock().unwrap();
        prop_assert!(listed.len() <= 5);
        for entry in &listed {
            prop_assert!(entry.expires_at > now, "listing prunes expired allows");
            prop_assert!(entry.expires_at <= session_end);
        }
        prop_assert_eq!(
            active(&mut manager).expect("session still running").session.temp_allow_count,
            5
        );
        let sixth = prepare(&mut manager).expect_err("the cap survives expiry");
        prop_assert!(sixth.contains("5 of 5 used"), "{sixth}");

        // Ending the session clears every allow, and the policy stops carrying them.
        let remaining = (session_end - *clock.lock().unwrap()).num_seconds().max(0) as u64;
        advance(&clock, remaining + 1);
        manager.tick().expect("tick");
        prop_assert!(active(&mut manager).is_none());
        prop_assert!(listed_allows(&mut manager).is_empty());
    }

    /// ADR 0002 consequences: a scheduled session that is stopped stays
    /// suppressed for the rest of its window, so it cannot immediately restart,
    /// and the suppression clears when the window ends.
    #[test]
    fn stopped_scheduled_session_is_suppressed_until_its_window_ends(
        mode in mode_strategy(),
        start_minute in 60u32..=(24 * 60 - 181),
        length_minutes in 15u32..=180,
        probes in prop::collection::vec(1u64..=30, 3),
    ) {
        let base_local = Local
            .with_ymd_and_hms(2026, 8, 24, 0, 0, 0)
            .single()
            .expect("2026-08-24 00:00 local exists");
        let base_utc = base_local.with_timezone(&Utc);
        let (_db, clock, mut manager) = world(base_utc);
        enable_both_challenges(&mut manager);

        let schedule = Schedule {
            id: "sched-property".into(),
            start_time: hh_mm(start_minute),
            end_time: hh_mm(start_minute + length_minutes),
            mode,
            days_of_week: vec![1], // 2026-08-24 is a Monday
            ends_on: None,
        };
        let created = manager.handle_request(IpcRequest::CreateSchedule {
            schedule: schedule.clone(),
        });
        prop_assert!(matches!(created, IpcResponse::Ok { .. }), "{created:?}");
        prop_assert!(active(&mut manager).is_none(), "created before the window");

        // The 1s service tick reaches the window start.
        advance(&clock, u64::from(start_minute) * 60);
        manager.tick().expect("tick");
        let running = active(&mut manager).expect("scheduled session starts");
        prop_assert_eq!(running.session.scheduled_schedule_id.as_deref(), Some("sched-property"));

        // Stop it through the challenge. Five clicks on the title is the
        // documented urgent-stop path, so it is a real user action.
        let challenge = manager.handle_request(IpcRequest::MintStopChallenge);
        prop_assert!(matches!(challenge, IpcResponse::Ok { .. }), "{challenge:?}");
        let pass = match manager.handle_request(IpcRequest::VerifyStopChallenge {
            proof: ChallengeProof::Bypass { clicks: 5 },
        }) {
            IpcResponse::Ok {
                data: ResponseData::ChallengePass(view),
            } => ChallengePass::from(view),
            other => panic!("bypass must mint a pass: {other:?}"),
        };
        let stopped = manager.handle_request(IpcRequest::StopSession { pass: Some(pass) });
        prop_assert!(matches!(stopped, IpcResponse::Ok { .. }), "{stopped:?}");
        prop_assert!(active(&mut manager).is_none());
        prop_assert!(manager.schedule_suppressed_until.contains_key("sched-property"));

        let window_now = *clock.lock().unwrap();
        let (_, end_utc) = schedule_is_active_at(&schedule, &window_now.with_timezone(&Local))
            .expect("the schedule window is active at its start");

        // Ticking through the rest of the window never restarts it.
        for probe in probes {
            let now = *clock.lock().unwrap();
            let remaining = (end_utc - now).num_seconds();
            if remaining <= 1 {
                break;
            }
            let step = (probe * 60).min(remaining as u64 - 1);
            advance(&clock, step);
            manager.tick().expect("tick");
            prop_assert!(
                active(&mut manager).is_none(),
                "a stopped scheduled session must not restart inside its window"
            );
            prop_assert!(manager.schedule_suppressed_until.contains_key("sched-property"));
        }

        // The window ends: suppression is pruned and nothing is restarted.
        let now = *clock.lock().unwrap();
        let remaining = (end_utc - now).num_seconds().max(0) as u64;
        advance(&clock, remaining + 1);
        manager.tick().expect("tick");
        prop_assert!(manager.schedule_suppressed_until.is_empty());
        prop_assert!(active(&mut manager).is_none());

        let stopped_rows: Vec<Session> = history(&mut manager)
            .into_iter()
            .filter(|row| row.scheduled_schedule_id.as_deref() == Some("sched-property"))
            .collect();
        prop_assert_eq!(stopped_rows.len(), 1);
        prop_assert_eq!(stopped_rows[0].status, SessionStatus::Stopped);
    }
}
