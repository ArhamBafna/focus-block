//! Verification driver for an isolated `focus-service` instance.
//!
//! Connects to a caller-supplied named pipe (default: `focus_core::protocol::PIPE_NAME`)
//! and exercises a real end-to-end session + lock + policy transcript without touching
//! the machine-wide database or terminating host applications.

use focus_core::{ChallengeProof, IpcRequest, IpcResponse, ResponseData, SessionMode};
use focus_ipc::IpcClient;

fn pipe_from_args() -> String {
    let args: Vec<String> = std::env::args().collect();
    for i in 1..args.len() {
        if args[i] == "--pipe-name" {
            if let Some(val) = args.get(i + 1) {
                return val.clone();
            }
        }
    }
    focus_core::protocol::PIPE_NAME.to_string()
}

async fn send(pipe: &str, step: &str, req: IpcRequest) -> Result<ResponseData, String> {
    let resp = IpcClient::request_on(pipe, req)
        .await
        .map_err(|e| format!("{step}: transport error: {e}"))?;
    match resp {
        IpcResponse::Ok { data } => {
            println!("[OK] {step}");
            Ok(data)
        }
        IpcResponse::Err { message } => Err(format!("{step}: service returned Err({message})")),
    }
}

async fn send_expect_err(pipe: &str, step: &str, req: IpcRequest) -> Result<String, String> {
    let resp = IpcClient::request_on(pipe, req)
        .await
        .map_err(|e| format!("{step}: transport error: {e}"))?;
    match resp {
        IpcResponse::Err { message } => {
            println!("[OK-REFUSED] {step}: {message}");
            Ok(message)
        }
        IpcResponse::Ok { .. } => Err(format!("{step}: expected refusal, but succeeded")),
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let pipe = pipe_from_args();
    println!("Verifying focus-service IPC on pipe: {pipe}");

    // 1. Health check
    send(&pipe, "Health", IpcRequest::Health).await?;

    // 2. Add a domain to blocklist
    send(
        &pipe,
        "AddBlocklist(reddit.com)",
        IpcRequest::AddBlocklist {
            domain: "reddit.com".to_string(),
            client_ts: 1000,
        },
    )
    .await?;

    // 3. Start Focus session
    send(
        &pipe,
        "StartSession(Focus, 25m)",
        IpcRequest::StartSession {
            mode: SessionMode::Blocklist,
            duration_minutes: 25,
            preset_id: None,
        },
    )
    .await?;

    // 4. Verify GetActivePolicy reflects active session + blocklist
    let policy_data = send(
        &pipe,
        "GetActivePolicy(active)",
        IpcRequest::GetActivePolicy,
    )
    .await?;
    match policy_data {
        ResponseData::Policy(snapshot) => {
            if !snapshot.active || !snapshot.blocklist.iter().any(|d| d == "reddit.com") {
                return Err(format!(
                    "GetActivePolicy(active) mismatch: active={}, blocklist={:?}",
                    snapshot.active, snapshot.blocklist
                )
                .into());
            }
            println!(
                "     policy snapshot: active={}, mode={:?}, blocklist={:?}",
                snapshot.active, snapshot.mode, snapshot.blocklist
            );
        }
        other => return Err(format!("unexpected policy response: {other:?}").into()),
    }

    // 5. Mid-session lock: removing from blocklist must be refused
    send_expect_err(
        &pipe,
        "RemoveBlocklistDomain(reddit.com) while active",
        IpcRequest::RemoveBlocklistDomain {
            domain: "reddit.com".to_string(),
            client_ts: 2000,
        },
    )
    .await?;

    // 6. Stop Focus session (no stop challenge required for Focus by default)
    send(
        &pipe,
        "StopSession(Focus)",
        IpcRequest::StopSession { pass: None },
    )
    .await?;

    // 7. Start Lockdown session -> tokenless stop must be refused
    send(
        &pipe,
        "StartSession(Lockdown, 25m)",
        IpcRequest::StartSession {
            mode: SessionMode::Lockdown,
            duration_minutes: 25,
            preset_id: None,
        },
    )
    .await?;

    send_expect_err(
        &pipe,
        "StopSession(Lockdown) without pass",
        IpcRequest::StopSession { pass: None },
    )
    .await?;

    // 8. Mint + verify bypass/countdown? Use MintStopChallenge and verify it is minted
    let minted = send(&pipe, "MintStopChallenge", IpcRequest::MintStopChallenge).await?;
    match minted {
        ResponseData::StopChallenge(view) => {
            println!("     minted stop challenge: type={:?}", view.challenge_type);
        }
        other => return Err(format!("unexpected MintStopChallenge response: {other:?}").into()),
    }

    // Complete with bypass proof (5 clicks, per ADR-0002 deliberate exception) to mint StopPass
    let verified = send(
        &pipe,
        "VerifyStopChallenge(bypass)",
        IpcRequest::VerifyStopChallenge {
            proof: ChallengeProof::Bypass { clicks: 5 },
        },
    )
    .await?;
    let pass = match verified {
        ResponseData::ChallengePass(pass) => pass,
        other => return Err(format!("unexpected VerifyStopChallenge response: {other:?}").into()),
    };

    // 9. Stop Lockdown session with minted pass
    send(
        &pipe,
        "StopSession(Lockdown, with pass)",
        IpcRequest::StopSession {
            pass: Some(pass.into()),
        },
    )
    .await?;

    // 10. Confirm inactive policy
    let final_policy = send(
        &pipe,
        "GetActivePolicy(stopped)",
        IpcRequest::GetActivePolicy,
    )
    .await?;
    match final_policy {
        ResponseData::Policy(snapshot) => {
            if snapshot.active {
                return Err("expected policy active=false after StopSession".into());
            }
            println!("     final policy: active={}", snapshot.active);
        }
        other => return Err(format!("unexpected final policy response: {other:?}").into()),
    }

    println!("ALL VERIFICATION CHECKS PASSED.");
    Ok(())
}
