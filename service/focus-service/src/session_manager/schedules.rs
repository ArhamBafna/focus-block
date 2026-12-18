use super::{store_error, SessionManager};
use chrono::{Duration, Utc};
use focus_core::{IpcResponse, ResponseData, Schedule, Session};

impl SessionManager {
    pub(super) fn persist_suppressions(&self) -> Result<(), focus_store::StoreError> {
        let json = serde_json::to_string(&self.schedule_suppressed_until)?;
        self.store.set_setting("scheduled_suppressions", &json)?;
        Ok(())
    }

    pub(super) fn create_schedule(&mut self, schedule: Schedule) -> IpcResponse {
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

    pub(super) fn update_schedule(&mut self, schedule: Schedule) -> IpcResponse {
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

    pub(super) fn delete_schedule(&mut self, id: &str) -> IpcResponse {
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
