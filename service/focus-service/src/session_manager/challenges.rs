use super::{session_expiry, store_error, SessionManager};
use chrono::{DateTime, Duration, Utc};
use focus_core::{
    AppSettings, ChallengePass, ChallengePassView, ChallengeProof, IpcResponse, MathChallengeOp,
    ResponseData, Session, StopChallengeType, StopChallengeView,
};
use tracing::error;
use uuid::Uuid;

pub(super) const ACTIVE_STOP_PASS_SETTING_KEY: &str = "active_stop_pass";
const STOP_CHALLENGE_TTL_SEC: i64 = 15 * 60;
pub(super) const DEFAULT_COUNTDOWN_DURATION_SEC: u32 = 30;
pub(super) const TYPING_CHALLENGE_TEXT: &str = "I'm stopping this focus session early because I'm letting a quick urge get the better of me. I know I set up this block when I was thinking clearly, to help me get things done. By turning it off now, I'm choosing to waste my time on cheap distractions instead of doing the actual work I promised myself I would do. I know I'll regret this choice as soon as I close this screen, but I'm still doing it. I'm giving in to this urge and giving up the progress I would make if I stayed in this session.";

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub(super) struct MintedStopPass {
    pub(super) token: String,
    pub(super) session_id: Uuid,
    pub(super) expires_at: Option<DateTime<Utc>>,
    pub(super) used: bool,
    pub(super) required: bool,
}

#[derive(Debug, Clone)]
pub(super) struct PendingStopChallenge {
    pub(super) challenge_id: String,
    pub(super) session_id: Uuid,
    pub(super) challenge_type: StopChallengeType,
    pub(super) minted_at: DateTime<Utc>,
    pub(super) expires_at: DateTime<Utc>,
    pub(super) countdown_duration_sec: Option<u32>,
}

impl SessionManager {
    pub(super) fn clear_active_stop_pass(&mut self) {
        self.active_stop_pass = None;
        if let Err(error) = self.store.set_setting(ACTIVE_STOP_PASS_SETTING_KEY, "") {
            error!("failed to clear active stop pass in store: {error}");
        }
    }

    pub(super) fn mint_stop_pass_for_session(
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

    pub(super) fn verify_stop_pass(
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

    pub(super) fn mint_stop_challenge(&mut self) -> IpcResponse {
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

    pub(super) fn verify_stop_challenge(&mut self, proof: ChallengeProof) -> IpcResponse {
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

    pub(super) fn get_settings(&self) -> IpcResponse {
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

    pub(super) fn update_settings(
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
