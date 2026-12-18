use crate::{Preset, Schedule, Session, SessionMode, TemporaryAllowRecord};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use uuid::Uuid;

pub const PIPE_NAME: &str = r"\\.\pipe\focusblock";

fn default_stop_challenge_lockdown() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ChallengePass {
    pub token: String,
    pub session_id: Uuid,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ChallengePassView {
    pub token: String,
    pub session_id: Uuid,
    pub expires_at: Option<DateTime<Utc>>,
}

impl From<ChallengePassView> for ChallengePass {
    fn from(view: ChallengePassView) -> Self {
        Self {
            token: view.token,
            session_id: view.session_id,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct SessionStarted {
    pub challenge_pass: Option<ChallengePassView>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum StopChallengeType {
    Countdown,
    Typing,
    Pattern,
    Math,
    Reflection,
}

fn default_countdown_duration_sec() -> Option<u32> {
    Some(30)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct StopChallengeView {
    pub challenge_id: String,
    pub session_id: Uuid,
    pub challenge_type: StopChallengeType,
    pub minted_at: DateTime<Utc>,
    pub expires_at: DateTime<Utc>,
    #[serde(default = "default_countdown_duration_sec")]
    #[ts(optional = nullable)]
    pub countdown_duration_sec: Option<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum MathChallengeOp {
    Mul,
    Sub,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct MathChallengeAnswer {
    #[ts(type = "number")]
    pub a: i64,
    #[ts(type = "number")]
    pub b: i64,
    pub op: MathChallengeOp,
    #[ts(type = "number")]
    pub answer: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ChallengeProof {
    Countdown,
    Typing {
        text: String,
    },
    Pattern {
        #[ts(type = "number[]")]
        sequence: Vec<i64>,
    },
    Math {
        answers: Vec<MathChallengeAnswer>,
    },
    Reflection {
        text: String,
    },
    Bypass {
        #[ts(type = "number")]
        clicks: i64,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum TemporaryAllowUnit {
    Seconds,
    Minutes,
    Hours,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct TemporaryAllowPrepareResult {
    pub attempt_id: String,
    #[ts(type = "number")]
    pub wait_sec: u64,
    pub ready_at: DateTime<Utc>,
    pub used_count: u32,
    pub max_count: u32,
    pub remaining_count: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct TemporaryAllowList {
    pub temporary_allows: Vec<TemporaryAllowRecord>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct PolicyTemporaryAllow {
    pub domain: String,
    pub expires_at: DateTime<Utc>,
}

macro_rules! define_ipc_request {
    (
        $(#[$enum_meta:meta])*
        pub enum IpcRequest {
            $(
                $(#[$vmeta:meta])*
                $vname:ident
                $({
                    $(
                        $(#[$fmeta:meta])*
                        $fname:ident : $ftype:ty
                    ),* $(,)?
                })?
            ),* $(,)?
        }
    ) => {
        $(#[$enum_meta])*
        #[derive(Debug, Clone, Serialize)]
        #[serde(tag = "cmd", content = "data")]
        pub enum IpcRequest {
            $(
                $(#[$vmeta])*
                $vname $({
                    $(
                        $(#[$fmeta])*
                        $fname : $ftype
                    ),*
                })?,
            )*
        }

        #[derive(Deserialize)]
        #[serde(tag = "cmd", content = "data")]
        enum IpcRequestWire {
            $(
                $vname $({
                    $(
                        $(#[$fmeta])*
                        $fname : $ftype
                    ),*
                })?,
            )*
        }

        impl From<IpcRequestWire> for IpcRequest {
            fn from(wire: IpcRequestWire) -> Self {
                match wire {
                    $(
                        IpcRequestWire::$vname $({ $($fname),* })? => {
                            Self::$vname $({ $($fname),* })?
                        }
                    ),*
                }
            }
        }
    };
}

define_ipc_request! {
    pub enum IpcRequest {
        Ping,
        Health,
        GetStatus,
        ListBlocklist,
        AddBlocklist {
            domain: String,
            #[serde(default)]
            client_ts: i64,
        },
        RemoveBlocklist {
            id: i64,
            #[serde(default)]
            client_ts: i64,
        },
        /// Domain-keyed removal used by browser mutations, which never know the
        /// authoritative database id.
        RemoveBlocklistDomain {
            domain: String,
            #[serde(default)]
            client_ts: i64,
        },
        ListAppBlockTargets,
        AddAppBlockTarget {
            target: AppBlockTarget,
        },
        RemoveAppBlockTarget {
            id: i64,
        },
        ListWhitelist,
        AddWhitelist {
            domain: String,
            #[serde(default)]
            client_ts: i64,
        },
        RemoveWhitelist {
            id: i64,
            #[serde(default)]
            client_ts: i64,
        },
        /// Domain-keyed removal used by browser mutations, which never know the
        /// authoritative database id.
        RemoveWhitelistDomain {
            domain: String,
            #[serde(default)]
            client_ts: i64,
        },
        ListPresets,
        CreatePreset {
            name: String,
            mode: SessionMode,
            duration_minutes: u32,
            blocklist: Vec<String>,
            whitelist: Vec<String>,
        },
        DeletePreset {
            id: Uuid,
        },
        StartSession {
            mode: SessionMode,
            duration_minutes: u32,
            preset_id: Option<Uuid>,
        },
        StopSession {
            #[serde(default)]
            pass: Option<ChallengePass>,
        },
        MintStopChallenge,
        VerifyStopChallenge {
            proof: ChallengeProof,
        },
        PrepareTemporaryAllow,
        AddTemporaryAllow {
            domain: String,
            duration_value: u32,
            duration_unit: TemporaryAllowUnit,
            reason: String,
            attempt_id: String,
        },
        ListTemporaryAllows,
        RemoveTemporaryAllow {
            id: String,
        },
        ListHistory {
            limit: u32,
        },
        ClearHistory,
        GetSettings,
        UpdateSettings {
            os_allowlist_enabled: bool,
            #[serde(default = "default_stop_challenge_lockdown")]
            stop_challenge_lockdown: bool,
            #[serde(default)]
            stop_challenge_focus: bool,
        },
        /// Canonical, service-owned browser policy used by the native-messaging host.
        GetActivePolicy,
        /// Clear the most recent blocked application notification after user dismisses it.
        ClearLastBlockedApp,
        ListSchedules,
        CreateSchedule {
            schedule: Schedule,
        },
        UpdateSchedule {
            schedule: Schedule,
        },
        DeleteSchedule {
            id: String,
        },
    }
}

impl<'de> Deserialize<'de> for IpcRequest {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let mut value = serde_json::Value::deserialize(deserializer)?;
        if let Some(obj) = value.as_object_mut() {
            if obj.get("cmd").and_then(|v| v.as_str()) == Some("StopSession") {
                match obj.get("data") {
                    None | Some(serde_json::Value::Null) => {
                        obj.insert("data".into(), serde_json::json!({}));
                    }
                    _ => {}
                }
            }
        }
        IpcRequestWire::deserialize(value)
            .map(Into::into)
            .map_err(serde::de::Error::custom)
    }
}

#[allow(clippy::large_enum_variant)]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "status")]
pub enum IpcResponse {
    Ok { data: ResponseData },
    Err { message: String },
}

// ResponseData is adjacently tagged (`kind` + `value`) so every variant—
// including empty list replies such as `Domains([])`, `Presets([])`, and
// `Sessions([])`—serializes to a distinct wire shape and cannot decode as
// another variant.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", content = "value", rename_all = "snake_case")]
pub enum ResponseData {
    Unit(()),
    Health(ServiceHealth),
    Status(ServiceStatus),
    Domains(Vec<DomainEntry>),
    AppTargets(AppBlockTargetList),
    Presets(Vec<Preset>),
    Sessions(Vec<Session>),
    Settings(AppSettings),
    Policy(BlockingPolicySnapshot),
    Schedules(ScheduleList),
    TemporaryAllowPrepared(TemporaryAllowPrepareResult),
    TemporaryAllow(TemporaryAllowRecord),
    TemporaryAllows(TemporaryAllowList),
    SessionStarted(SessionStarted),
    StopChallenge(StopChallengeView),
    ChallengePass(ChallengePassView),
    Id(#[ts(type = "number")] i64),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ScheduleList {
    pub schedules: Vec<Schedule>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct DomainEntry {
    #[ts(type = "number")]
    pub id: i64,
    pub domain: String,
}

/// An application identity selected for service-side blocking.
///
/// `Executable` is an exact Win32 image path, and `Package` is a Windows package family name (PFN).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AppBlockTarget {
    Executable { path: String },
    Package { package_family_name: String },
}

impl AppBlockTarget {
    pub fn normalized(&self) -> Result<Self, String> {
        match self {
            Self::Executable { path } => {
                let path = path.trim();
                if path.is_empty() || !path.to_ascii_lowercase().ends_with(".exe") {
                    return Err("executable target must be a .exe path".into());
                }
                Ok(Self::Executable {
                    path: path.to_string(),
                })
            }
            Self::Package {
                package_family_name,
            } => {
                let package_family_name = package_family_name.trim();
                if package_family_name.is_empty()
                    || !package_family_name.contains('_')
                    || package_family_name.contains(['\\', '/', '\0'])
                {
                    return Err("package target must be a package family name".into());
                }
                Ok(Self::Package {
                    package_family_name: package_family_name.to_string(),
                })
            }
        }
    }

    pub fn storage_parts(&self) -> (&'static str, &str) {
        match self {
            Self::Executable { path } => ("executable", path),
            Self::Package {
                package_family_name,
            } => ("package", package_family_name),
        }
    }

    pub fn from_storage(kind: &str, value: String) -> Result<Self, String> {
        let target = match kind {
            "executable" => Self::Executable { path: value },
            "package" => Self::Package {
                package_family_name: value,
            },
            _ => return Err(format!("unknown app target kind: {kind}")),
        };
        Ok(target)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct AppBlockEntry {
    #[ts(type = "number")]
    pub id: i64,
    pub target: AppBlockTarget,
}

/// List of application blocking targets returned by `ListAppBlockTargets`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct AppBlockTargetList {
    pub targets: Vec<AppBlockEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredApp {
    pub display_name: String,
    pub target: AppBlockTarget,
    pub icon_data_uri: Option<String>,
    pub category: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct AppSettings {
    pub os_allowlist_enabled: bool,
    #[serde(default = "default_stop_challenge_lockdown")]
    pub stop_challenge_lockdown: bool,
    #[serde(default)]
    pub stop_challenge_focus: bool,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            os_allowlist_enabled: true,
            stop_challenge_lockdown: true,
            stop_challenge_focus: false,
        }
    }
}

/// Exact persisted policy for Chrome and other service consumers. The desktop UI
/// is never the enforcement authority.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct BlockingPolicySnapshot {
    pub active: bool,
    pub mode: Option<SessionMode>,
    pub blocklist: Vec<String>,
    pub whitelist: Vec<String>,
    pub blocked_domains: Vec<String>,
    pub allowed_domains: Vec<String>,
    #[serde(default)]
    pub temporary_allows: Vec<PolicyTemporaryAllow>,
    pub version: String,
    pub expires_at: Option<DateTime<Utc>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ServiceHealth {
    pub running: bool,
    pub version: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct BlockedAppEvent {
    pub app_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub executable_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub package_family_name: Option<String>,
    pub timestamp: DateTime<Utc>,
    pub count: u32,
}

/// Which mechanism is currently enforcing app blocking. A machine where the
/// kernel process-start subscription failed looks identical to a healthy one in
/// the UI unless the service reports this, so it is part of the status reply.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum EnforcementMode {
    /// Nothing is being enforced: no active session, or no app targets.
    #[default]
    Inactive,
    /// Windows delivers a kernel process-start event for every launch, and the
    /// matching process is terminated before it renders.
    KernelEvents,
    /// Kernel events are unavailable; a periodic process sweep (every 2.5s) is
    /// enforcing instead. Blocking still works, but a launch can be visible first.
    PollingFallback,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ServiceStatus {
    pub health: ServiceHealth,
    pub active_session: Option<crate::ActiveSessionView>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub last_blocked_app: Option<BlockedAppEvent>,
    #[serde(default)]
    #[ts(as = "Option<EnforcementMode>", optional)]
    pub enforcement_mode: EnforcementMode,
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every `ResponseData` variant (including empty lists) must survive a
    /// serialize/deserialize round-trip as itself.
    #[test]
    fn every_response_variant_round_trips_to_itself() {
        let health = ServiceHealth {
            running: true,
            version: "0.0.0".into(),
        };
        let status = ServiceStatus {
            health: health.clone(),
            active_session: None,
            last_blocked_app: None,
            enforcement_mode: EnforcementMode::PollingFallback,
        };
        let domain = DomainEntry {
            id: 1,
            domain: "a.com".into(),
        };
        let preset = Preset {
            id: Uuid::nil(),
            name: "p".into(),
            mode: SessionMode::Blocklist,
            duration_minutes: 25,
            blocklist: vec![],
            whitelist: vec![],
        };
        let session = Session::new(SessionMode::Blocklist, 60, vec![], vec![], vec![], None);
        // Overwrite generated fields so equality is exact.
        let session = Session {
            id: Uuid::nil(),
            started_at: chrono::Utc::now(),
            ended_at: None,
            ..session
        };

        let sched = Schedule {
            id: "sched-1".into(),
            start_time: "09:00".into(),
            end_time: "17:00".into(),
            mode: SessionMode::Blocklist,
            days_of_week: vec![1, 2, 3],
            ends_on: None,
        };
        let policy = BlockingPolicySnapshot {
            active: true,
            mode: Some(SessionMode::Lockdown),
            blocklist: vec!["a.com".into()],
            whitelist: vec!["b.com".into()],
            blocked_domains: vec!["a.com".into()],
            allowed_domains: vec!["b.com".into(), "c.com".into()],
            temporary_allows: vec![PolicyTemporaryAllow {
                domain: "c.com".into(),
                expires_at: chrono::Utc::now(),
            }],
            version: "0.0.0".into(),
            expires_at: None,
            error: None,
        };
        let started_with_pass = SessionStarted {
            challenge_pass: Some(ChallengePassView {
                token: "pass-token".into(),
                session_id: Uuid::nil(),
                expires_at: Some(chrono::Utc::now()),
            }),
        };
        let started_without_pass = SessionStarted {
            challenge_pass: None,
        };
        let prep = TemporaryAllowPrepareResult {
            attempt_id: "att-1".into(),
            wait_sec: 30,
            ready_at: chrono::Utc::now(),
            used_count: 0,
            max_count: 5,
            remaining_count: 5,
        };
        let temp_allow = TemporaryAllowRecord {
            id: "temp-1".into(),
            domain: "c.com".into(),
            reason: "docs".into(),
            created_at: chrono::Utc::now(),
            duration_sec: 300,
            expires_at: chrono::Utc::now(),
        };
        let stop_challenge = StopChallengeView {
            challenge_id: "chg-1".into(),
            session_id: Uuid::nil(),
            challenge_type: StopChallengeType::Countdown,
            minted_at: chrono::Utc::now(),
            expires_at: chrono::Utc::now() + chrono::Duration::minutes(15),
            countdown_duration_sec: Some(30),
        };
        let challenge_pass = ChallengePassView {
            token: "verified-pass".into(),
            session_id: Uuid::nil(),
            expires_at: Some(chrono::Utc::now()),
        };
        let cases: Vec<ResponseData> = vec![
            ResponseData::Schedules(ScheduleList {
                schedules: vec![sched],
            }),
            ResponseData::Schedules(ScheduleList { schedules: vec![] }),
            ResponseData::Unit(()),
            ResponseData::Health(health),
            ResponseData::Status(status),
            ResponseData::Domains(vec![domain]),
            ResponseData::Domains(vec![]),
            ResponseData::AppTargets(AppBlockTargetList {
                targets: vec![AppBlockEntry {
                    id: 7,
                    target: AppBlockTarget::Package {
                        package_family_name: "AppLtd.Package_abc123".into(),
                    },
                }],
            }),
            ResponseData::AppTargets(AppBlockTargetList { targets: vec![] }),
            ResponseData::Policy(policy),
            ResponseData::Presets(vec![preset]),
            ResponseData::Presets(vec![]),
            ResponseData::Sessions(vec![session]),
            ResponseData::Sessions(vec![]),
            ResponseData::Settings(AppSettings::default()),
            ResponseData::SessionStarted(started_with_pass),
            ResponseData::SessionStarted(started_without_pass),
            ResponseData::StopChallenge(stop_challenge),
            ResponseData::ChallengePass(challenge_pass),
            ResponseData::TemporaryAllowPrepared(prep),
            ResponseData::TemporaryAllow(temp_allow.clone()),
            ResponseData::TemporaryAllows(TemporaryAllowList {
                temporary_allows: vec![temp_allow],
            }),
            ResponseData::TemporaryAllows(TemporaryAllowList {
                temporary_allows: vec![],
            }),
            ResponseData::Id(42),
        ];

        for original in cases {
            let json = serde_json::to_value(&original).expect("serialize");
            let decoded: ResponseData = serde_json::from_value(json).expect("deserialize");
            match (&original, &decoded) {
                (ResponseData::Unit(()), ResponseData::Unit(())) => {}
                (ResponseData::Health(a), ResponseData::Health(b)) => assert_eq!(a, b),
                (ResponseData::Status(a), ResponseData::Status(b)) => assert_eq!(a, b),
                (ResponseData::Domains(a), ResponseData::Domains(b)) => assert_eq!(a, b),
                (ResponseData::AppTargets(a), ResponseData::AppTargets(b)) => assert_eq!(a, b),
                (ResponseData::Policy(a), ResponseData::Policy(b)) => assert_eq!(a, b),
                (ResponseData::Presets(a), ResponseData::Presets(b)) => assert_eq!(a, b),
                (ResponseData::Sessions(a), ResponseData::Sessions(b)) => assert_eq!(a, b),
                (ResponseData::Settings(a), ResponseData::Settings(b)) => assert_eq!(a, b),
                (ResponseData::Schedules(a), ResponseData::Schedules(b)) => assert_eq!(a, b),
                (ResponseData::SessionStarted(a), ResponseData::SessionStarted(b)) => {
                    assert_eq!(a, b)
                }
                (ResponseData::StopChallenge(a), ResponseData::StopChallenge(b)) => {
                    assert_eq!(a, b)
                }
                (ResponseData::ChallengePass(a), ResponseData::ChallengePass(b)) => {
                    assert_eq!(a, b)
                }
                (
                    ResponseData::TemporaryAllowPrepared(a),
                    ResponseData::TemporaryAllowPrepared(b),
                ) => assert_eq!(a, b),
                (ResponseData::TemporaryAllow(a), ResponseData::TemporaryAllow(b)) => {
                    assert_eq!(a, b)
                }
                (ResponseData::TemporaryAllows(a), ResponseData::TemporaryAllows(b)) => {
                    assert_eq!(a, b)
                }
                (ResponseData::Id(a), ResponseData::Id(b)) => assert_eq!(a, b),
                other => panic!("variant mis-decoded: {:?}", other.1),
            }
        }
    }

    #[test]
    fn tokenless_stop_session_decodes_across_legacy_and_empty_data_shapes() {
        for raw in [
            r#"{"cmd":"StopSession"}"#,
            r#"{"cmd":"StopSession","data":null}"#,
            r#"{"cmd":"StopSession","data":{}}"#,
            r#"{"cmd":"StopSession","data":{"pass":null}}"#,
        ] {
            let decoded: IpcRequest =
                serde_json::from_str(raw).unwrap_or_else(|e| panic!("failed on {raw}: {e}"));
            assert!(matches!(decoded, IpcRequest::StopSession { pass: None }));
        }

        let sid = Uuid::new_v4();
        let with_pass = IpcRequest::StopSession {
            pass: Some(ChallengePass {
                token: "tok-123".into(),
                session_id: sid,
            }),
        };
        let json = serde_json::to_value(&with_pass).expect("serialize");
        let decoded: IpcRequest = serde_json::from_value(json).expect("deserialize");
        assert!(matches!(
            decoded,
            IpcRequest::StopSession { pass: Some(p) } if p.token == "tok-123" && p.session_id == sid
        ));
    }

    #[test]
    fn settings_defaults_apply_when_new_fields_are_omitted() {
        let decoded: AppSettings =
            serde_json::from_str(r#"{"os_allowlist_enabled":false}"#).expect("decode settings");
        assert_eq!(
            decoded,
            AppSettings {
                os_allowlist_enabled: false,
                stop_challenge_lockdown: true,
                stop_challenge_focus: false,
            }
        );

        let update: IpcRequest = serde_json::from_str(
            r#"{"cmd":"UpdateSettings","data":{"os_allowlist_enabled":true}}"#,
        )
        .expect("decode legacy update");
        assert!(matches!(
            update,
            IpcRequest::UpdateSettings {
                os_allowlist_enabled: true,
                stop_challenge_lockdown: true,
                stop_challenge_focus: false,
            }
        ));
    }

    #[test]
    fn unit_serializes_with_unit_kind_and_null_value() {
        let json = serde_json::to_value(ResponseData::Unit(())).unwrap();
        assert_eq!(json, serde_json::json!({ "kind": "unit", "value": null }));
        let decoded: ResponseData = serde_json::from_value(json).unwrap();
        assert_eq!(decoded, ResponseData::Unit(()));

        let id = serde_json::to_value(ResponseData::Id(1)).unwrap();
        assert_eq!(id, serde_json::json!({ "kind": "id", "value": 1 }));
    }

    #[test]
    fn empty_list_variants_do_not_collide_or_decode_as_domains() {
        let empty_domains = serde_json::to_value(ResponseData::Domains(vec![])).unwrap();
        let empty_presets = serde_json::to_value(ResponseData::Presets(vec![])).unwrap();
        let empty_sessions = serde_json::to_value(ResponseData::Sessions(vec![])).unwrap();
        let empty_app_targets =
            serde_json::to_value(ResponseData::AppTargets(AppBlockTargetList {
                targets: vec![],
            }))
            .unwrap();
        let empty_schedules =
            serde_json::to_value(ResponseData::Schedules(ScheduleList { schedules: vec![] }))
                .unwrap();
        let empty_temp_allows =
            serde_json::to_value(ResponseData::TemporaryAllows(TemporaryAllowList {
                temporary_allows: vec![],
            }))
            .unwrap();

        assert_eq!(
            empty_domains,
            serde_json::json!({ "kind": "domains", "value": [] })
        );
        assert_eq!(
            empty_presets,
            serde_json::json!({ "kind": "presets", "value": [] })
        );
        assert_eq!(
            empty_sessions,
            serde_json::json!({ "kind": "sessions", "value": [] })
        );
        assert_eq!(
            empty_app_targets,
            serde_json::json!({ "kind": "app_targets", "value": { "targets": [] } })
        );
        assert_eq!(
            empty_schedules,
            serde_json::json!({ "kind": "schedules", "value": { "schedules": [] } })
        );
        assert_eq!(
            empty_temp_allows,
            serde_json::json!({ "kind": "temporary_allows", "value": { "temporary_allows": [] } })
        );

        let decoded_presets: ResponseData =
            serde_json::from_value(empty_presets).expect("deserialize empty presets");
        assert!(matches!(decoded_presets, ResponseData::Presets(ref p) if p.is_empty()));
        assert!(!matches!(decoded_presets, ResponseData::Domains(_)));

        let decoded_sessions: ResponseData =
            serde_json::from_value(empty_sessions).expect("deserialize empty sessions");
        assert!(matches!(decoded_sessions, ResponseData::Sessions(ref s) if s.is_empty()));
        assert!(!matches!(decoded_sessions, ResponseData::Domains(_)));
    }

    #[test]
    fn ipc_response_ok_and_err_serialize_to_expected_wire_shape() {
        let ok = IpcResponse::Ok {
            data: ResponseData::Domains(vec![DomainEntry {
                id: 1,
                domain: "youtube.com".into(),
            }]),
        };
        let ok_val = serde_json::to_value(&ok).expect("serialize ok");
        assert_eq!(
            ok_val,
            serde_json::json!({
                "status": "Ok",
                "data": {
                    "kind": "domains",
                    "value": [{ "id": 1, "domain": "youtube.com" }]
                }
            })
        );
        let ok_roundtrip: IpcResponse = serde_json::from_value(ok_val).expect("deserialize ok");
        assert_eq!(ok_roundtrip, ok);

        let empty_presets_ok = IpcResponse::Ok {
            data: ResponseData::Presets(vec![]),
        };
        let empty_presets_val =
            serde_json::to_value(&empty_presets_ok).expect("serialize empty presets ok");
        assert_eq!(
            empty_presets_val,
            serde_json::json!({
                "status": "Ok",
                "data": {
                    "kind": "presets",
                    "value": []
                }
            })
        );
        let empty_presets_roundtrip: IpcResponse =
            serde_json::from_value(empty_presets_val).expect("deserialize empty presets ok");
        assert_eq!(empty_presets_roundtrip, empty_presets_ok);

        let err = IpcResponse::Err {
            message: "something went wrong".into(),
        };
        let err_val = serde_json::to_value(&err).expect("serialize err");
        assert_eq!(
            err_val,
            serde_json::json!({
                "status": "Err",
                "message": "something went wrong"
            })
        );
        let err_roundtrip: IpcResponse = serde_json::from_value(err_val).expect("deserialize err");
        assert_eq!(err_roundtrip, err);
    }

    #[test]
    fn domain_deletion_requests_serialize_with_the_domain_in_data() {
        let blocklist = IpcRequest::RemoveBlocklistDomain {
            domain: "youtube.com".into(),
            client_ts: 1_700_000_000_000,
        };
        let blocklist_json = serde_json::to_value(&blocklist).expect("serialize blocklist removal");
        assert_eq!(
            blocklist_json,
            serde_json::json!({
                "cmd": "RemoveBlocklistDomain",
                "data": { "domain": "youtube.com", "client_ts": 1_700_000_000_000_i64 }
            })
        );
        let blocklist_roundtrip: IpcRequest =
            serde_json::from_value(blocklist_json).expect("deserialize blocklist removal");
        assert!(matches!(
            blocklist_roundtrip,
            IpcRequest::RemoveBlocklistDomain { domain, client_ts }
                if domain == "youtube.com" && client_ts == 1_700_000_000_000
        ));

        let whitelist = IpcRequest::RemoveWhitelistDomain {
            domain: "mail.example".into(),
            client_ts: 1_700_000_000_123,
        };
        let whitelist_json = serde_json::to_value(&whitelist).expect("serialize whitelist removal");
        assert_eq!(
            whitelist_json,
            serde_json::json!({
                "cmd": "RemoveWhitelistDomain",
                "data": { "domain": "mail.example", "client_ts": 1_700_000_000_123_i64 }
            })
        );
    }

    #[test]
    fn site_list_mutations_round_trip_client_ts_and_default_to_zero_when_omitted() {
        let cases = [
            (
                IpcRequest::AddBlocklist {
                    domain: "youtube.com".into(),
                    client_ts: 1001,
                },
                serde_json::json!({"cmd":"AddBlocklist","data":{"domain":"youtube.com","client_ts":1001}}),
            ),
            (
                IpcRequest::RemoveBlocklist {
                    id: 7,
                    client_ts: 1002,
                },
                serde_json::json!({"cmd":"RemoveBlocklist","data":{"id":7,"client_ts":1002}}),
            ),
            (
                IpcRequest::RemoveBlocklistDomain {
                    domain: "youtube.com".into(),
                    client_ts: 1003,
                },
                serde_json::json!({"cmd":"RemoveBlocklistDomain","data":{"domain":"youtube.com","client_ts":1003}}),
            ),
            (
                IpcRequest::AddWhitelist {
                    domain: "mail.example".into(),
                    client_ts: 1004,
                },
                serde_json::json!({"cmd":"AddWhitelist","data":{"domain":"mail.example","client_ts":1004}}),
            ),
            (
                IpcRequest::RemoveWhitelist {
                    id: 9,
                    client_ts: 1005,
                },
                serde_json::json!({"cmd":"RemoveWhitelist","data":{"id":9,"client_ts":1005}}),
            ),
            (
                IpcRequest::RemoveWhitelistDomain {
                    domain: "mail.example".into(),
                    client_ts: 1006,
                },
                serde_json::json!({"cmd":"RemoveWhitelistDomain","data":{"domain":"mail.example","client_ts":1006}}),
            ),
        ];
        for (req, expected_json) in cases {
            let val = serde_json::to_value(&req).expect("serialize");
            assert_eq!(val, expected_json);
        }

        // Legacy fixtures without client_ts still parse and default client_ts to 0.
        for (raw, expected_ts) in [
            (r#"{"cmd":"AddBlocklist","data":{"domain":"a.com"}}"#, 0_i64),
            (r#"{"cmd":"RemoveBlocklist","data":{"id":1}}"#, 0_i64),
            (
                r#"{"cmd":"RemoveBlocklistDomain","data":{"domain":"a.com"}}"#,
                0_i64,
            ),
            (r#"{"cmd":"AddWhitelist","data":{"domain":"b.com"}}"#, 0_i64),
            (r#"{"cmd":"RemoveWhitelist","data":{"id":2}}"#, 0_i64),
            (
                r#"{"cmd":"RemoveWhitelistDomain","data":{"domain":"b.com"}}"#,
                0_i64,
            ),
        ] {
            let decoded: IpcRequest = serde_json::from_str(raw).expect("decode legacy");
            let actual_ts = match decoded {
                IpcRequest::AddBlocklist { client_ts, .. }
                | IpcRequest::RemoveBlocklist { client_ts, .. }
                | IpcRequest::RemoveBlocklistDomain { client_ts, .. }
                | IpcRequest::AddWhitelist { client_ts, .. }
                | IpcRequest::RemoveWhitelist { client_ts, .. }
                | IpcRequest::RemoveWhitelistDomain { client_ts, .. } => client_ts,
                other => panic!("unexpected variant: {other:?}"),
            };
            assert_eq!(actual_ts, expected_ts);
        }
    }

    #[test]
    fn discovered_app_serializes_to_camel_case_json() {
        let app = DiscoveredApp {
            display_name: "Discord".into(),
            target: AppBlockTarget::Executable {
                path: r"C:\Users\App\Discord.exe".into(),
            },
            icon_data_uri: Some("data:image/png;base64,...".into()),
            category: "Communication".into(),
        };

        let json = serde_json::to_value(&app).expect("serialize discovered app");
        assert_eq!(
            json,
            serde_json::json!({
                "displayName": "Discord",
                "target": {
                    "kind": "executable",
                    "path": "C:\\Users\\App\\Discord.exe"
                },
                "iconDataUri": "data:image/png;base64,...",
                "category": "Communication"
            })
        );

        let roundtrip: DiscoveredApp =
            serde_json::from_value(json).expect("deserialize discovered app");
        assert_eq!(roundtrip, app);
    }

    #[test]
    fn generate_typescript_ipc_types() {
        let cfg = ts_rs::Config::default();
        let decls = [
            SessionMode::decl(&cfg),
            crate::SessionStatus::decl(&cfg),
            TemporaryAllowRecord::decl(&cfg),
            Session::decl(&cfg),
            Schedule::decl(&cfg),
            Preset::decl(&cfg),
            crate::ActiveSessionView::decl(&cfg),
            ChallengePass::decl(&cfg),
            ChallengePassView::decl(&cfg),
            SessionStarted::decl(&cfg),
            StopChallengeType::decl(&cfg),
            StopChallengeView::decl(&cfg),
            MathChallengeOp::decl(&cfg),
            MathChallengeAnswer::decl(&cfg),
            ChallengeProof::decl(&cfg),
            TemporaryAllowUnit::decl(&cfg),
            TemporaryAllowPrepareResult::decl(&cfg),
            TemporaryAllowList::decl(&cfg),
            PolicyTemporaryAllow::decl(&cfg),
            ScheduleList::decl(&cfg),
            DomainEntry::decl(&cfg),
            AppBlockTarget::decl(&cfg),
            AppBlockEntry::decl(&cfg),
            AppBlockTargetList::decl(&cfg),
            DiscoveredApp::decl(&cfg),
            AppSettings::decl(&cfg),
            BlockingPolicySnapshot::decl(&cfg),
            ServiceHealth::decl(&cfg),
            BlockedAppEvent::decl(&cfg),
            EnforcementMode::decl(&cfg),
            ServiceStatus::decl(&cfg),
            ResponseData::decl(&cfg),
            IpcResponse::decl(&cfg),
        ];

        let mut content = String::from(
            "// AUTO-GENERATED by `cargo test -p focus-core` from `crates/focus-core/src/{protocol,session}.rs`.\n// Do not edit by hand.\n\n",
        );
        for decl in decls {
            content.push_str("export ");
            content.push_str(&decl);
            content.push_str("\n\n");
        }

        let out_path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../packages/shared/src/generated/ipc.ts");
        if let Some(parent) = out_path.parent() {
            std::fs::create_dir_all(parent).expect("create generated dir");
        }
        std::fs::write(&out_path, content).expect("write generated ipc.ts");
    }
}
