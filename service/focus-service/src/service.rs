use crate::session_manager::{default_db_path, SessionManager};
use focus_core::protocol::PIPE_NAME;
use focus_core::{IpcRequest, IpcResponse};
use focus_ipc::{IpcServer, RequestHandler};
use std::path::PathBuf;
use std::sync::Arc;
use std::thread;
use std::time::Duration;
use tokio::sync::{mpsc, oneshot, watch};
#[cfg(windows)]
use tracing::warn;
use tracing::{error, info};

#[cfg(windows)]
const SERVICE_NAME: &str = "FocusBlockService";

/// Upper bound for session finalization during shutdown. Bounded so an active
/// tick or IPC handler cannot deadlock the stop path past the SCM wait hint.
const SHUTDOWN_BUDGET: Duration = Duration::from_secs(8);
const ACTOR_CHANNEL_CAPACITY: usize = 128;

type ServiceResult<T> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

trait SessionBackend: Send + 'static {
    fn handle_request(&mut self, req: IpcRequest) -> IpcResponse;
    fn tick(&mut self) -> ServiceResult<()>;
    fn shutdown(&mut self) -> ServiceResult<()>;
}

impl SessionBackend for SessionManager {
    fn handle_request(&mut self, req: IpcRequest) -> IpcResponse {
        SessionManager::handle_request(self, req)
    }

    fn tick(&mut self) -> ServiceResult<()> {
        SessionManager::tick(self)
    }

    fn shutdown(&mut self) -> ServiceResult<()> {
        SessionManager::shutdown(self)
    }
}

enum ActorCommand {
    Request {
        req: IpcRequest,
        reply: oneshot::Sender<IpcResponse>,
    },
    Tick {
        reply: oneshot::Sender<Result<(), String>>,
    },
    Shutdown {
        reply: oneshot::Sender<Result<(), String>>,
    },
}

#[derive(Clone)]
struct SessionActorHandle {
    tx: mpsc::Sender<ActorCommand>,
}

impl SessionActorHandle {
    /// Spawns the synchronous session backend onto a dedicated OS thread so
    /// SQLite I/O and enforcement sleeps never block Tokio worker threads.
    async fn spawn<B, F>(init: F) -> ServiceResult<(Self, thread::JoinHandle<()>)>
    where
        B: SessionBackend,
        F: FnOnce() -> ServiceResult<B> + Send + 'static,
    {
        let (tx, mut rx) = mpsc::channel::<ActorCommand>(ACTOR_CHANNEL_CAPACITY);
        let (init_tx, init_rx) = oneshot::channel::<Result<(), String>>();

        let join_handle = thread::Builder::new()
            .name("focus-session-actor".into())
            .spawn(move || {
                let mut backend = match init() {
                    Ok(backend) => {
                        let _ = init_tx.send(Ok(()));
                        backend
                    }
                    Err(err) => {
                        let _ = init_tx.send(Err(err.to_string()));
                        return;
                    }
                };

                while let Some(cmd) = rx.blocking_recv() {
                    match cmd {
                        ActorCommand::Request { req, reply } => {
                            let resp = backend.handle_request(req);
                            let _ = reply.send(resp);
                        }
                        ActorCommand::Tick { reply } => {
                            let res = backend.tick().map_err(|e| e.to_string());
                            let _ = reply.send(res);
                        }
                        ActorCommand::Shutdown { reply } => {
                            let res = backend.shutdown().map_err(|e| e.to_string());
                            // Drop backend (closing SQLite) before signaling completion so callers
                            // returning after shutdown see a fully released store.
                            drop(backend);
                            let _ = reply.send(res);
                            break;
                        }
                    }
                }
            })?;

        match init_rx.await {
            Ok(Ok(())) => Ok((Self { tx }, join_handle)),
            Ok(Err(err)) => {
                let _ = join_handle.join();
                Err(err.into())
            }
            Err(_) => {
                let _ = join_handle.join();
                Err("session actor terminated during initialization".into())
            }
        }
    }

    async fn handle_request(&self, req: IpcRequest) -> IpcResponse {
        let (reply_tx, reply_rx) = oneshot::channel();
        if self
            .tx
            .send(ActorCommand::Request {
                req,
                reply: reply_tx,
            })
            .await
            .is_err()
        {
            return IpcResponse::Err {
                message: "session actor is shutting down".into(),
            };
        }
        match reply_rx.await {
            Ok(resp) => resp,
            Err(_) => IpcResponse::Err {
                message: "session actor closed before replying".into(),
            },
        }
    }

    async fn tick(&self) -> Result<(), String> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(ActorCommand::Tick { reply: reply_tx })
            .await
            .map_err(|_| "session actor channel closed".to_string())?;
        reply_rx
            .await
            .map_err(|_| "session actor closed before tick completed".to_string())?
    }

    async fn shutdown_with_budget(&self, budget: Duration) -> bool {
        let fut = async {
            let (reply_tx, reply_rx) = oneshot::channel();
            if self
                .tx
                .send(ActorCommand::Shutdown { reply: reply_tx })
                .await
                .is_err()
            {
                return Ok(());
            }
            match reply_rx.await {
                Ok(res) => res,
                Err(_) => Err("session actor closed during shutdown".to_string()),
            }
        };
        match tokio::time::timeout(budget, fut).await {
            Ok(Ok(())) => true,
            Ok(Err(e)) => {
                error!("shutdown error: {e}");
                true
            }
            Err(_) => {
                error!("shutdown exceeded budget; continuing stop");
                false
            }
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct ConsoleConfig {
    pub db_path: Option<PathBuf>,
    pub pipe_name: Option<String>,
    pub no_app_enforce: bool,
}

pub fn run_console() {
    run_console_with_config(ConsoleConfig::default());
}

pub fn run_console_with_config(config: ConsoleConfig) {
    info!("FocusBlock service starting in console mode");
    let rt = tokio::runtime::Runtime::new().expect("tokio runtime");
    rt.block_on(async {
        if let Err(error) = run_async(None, config).await {
            error!("service error: {error}");
        }
    });
}

#[cfg(windows)]
pub fn run_windows_service() {
    use std::ffi::OsString;
    use std::sync::{Arc, Mutex as StdMutex};
    use windows_service::service::{
        ServiceControl, ServiceControlAccept, ServiceExitCode, ServiceState, ServiceStatus,
        ServiceType,
    };
    use windows_service::service_control_handler::{self, ServiceControlHandlerResult};
    use windows_service::{define_windows_service, service_dispatcher};

    define_windows_service!(ffi_service_main, my_service_main);

    fn service_status(
        state: ServiceState,
        controls: ServiceControlAccept,
        exit_code: u32,
    ) -> ServiceStatus {
        ServiceStatus {
            service_type: ServiceType::OWN_PROCESS,
            current_state: state,
            controls_accepted: controls,
            exit_code: ServiceExitCode::Win32(exit_code),
            checkpoint: 0,
            wait_hint: std::time::Duration::from_secs(5),
            process_id: None,
        }
    }

    fn my_service_main(_arguments: Vec<OsString>) {
        let (stop_tx, stop_rx) = watch::channel(false);
        let status_handle = Arc::new(StdMutex::new(
            None::<service_control_handler::ServiceStatusHandle>,
        ));
        let status_for_handler = Arc::clone(&status_handle);
        let event_handler = move |control_event| -> ServiceControlHandlerResult {
            match control_event {
                ServiceControl::Stop | ServiceControl::Shutdown | ServiceControl::Preshutdown => {
                    if let Ok(handle) = status_for_handler.lock() {
                        if let Some(handle) = handle.as_ref() {
                            let _ = handle.set_service_status(service_status(
                                ServiceState::StopPending,
                                ServiceControlAccept::empty(),
                                0,
                            ));
                        }
                    }
                    let _ = stop_tx.send(true);
                    ServiceControlHandlerResult::NoError
                }
                ServiceControl::Interrogate => ServiceControlHandlerResult::NoError,
                _ => ServiceControlHandlerResult::NotImplemented,
            }
        };

        let handler = match service_control_handler::register(SERVICE_NAME, event_handler) {
            Ok(handler) => handler,
            Err(error) => {
                error!("service control registration failed: {error}");
                return;
            }
        };
        if let Ok(mut handle) = status_handle.lock() {
            *handle = Some(handler);
        }

        let running_controls = ServiceControlAccept::STOP | ServiceControlAccept::SHUTDOWN;
        if let Ok(handle) = status_handle.lock() {
            if let Some(handle) = handle.as_ref() {
                let _ = handle.set_service_status(service_status(
                    ServiceState::Running,
                    running_controls,
                    0,
                ));
            }
        };
        if let Err(error) = configure_service_recovery() {
            warn!("unable to configure service recovery: {error}");
        }

        let result = tokio::runtime::Runtime::new()
            .map_err(|error| error.to_string())
            .and_then(|rt| {
                rt.block_on(run_async(Some(stop_rx), ConsoleConfig::default()))
                    .map_err(|error| error.to_string())
            });
        let exit_code = match result {
            Ok(()) => 0,
            Err(error) => {
                error!("service runtime failed: {error}");
                1
            }
        };

        {
            let handle = status_handle.lock().map_err(|_| ()).ok();
            if let Some(handle) = handle.as_ref().and_then(|handle| handle.as_ref()) {
                let _ = handle.set_service_status(service_status(
                    ServiceState::Stopped,
                    ServiceControlAccept::empty(),
                    exit_code,
                ));
            }
        }
    }

    service_dispatcher::start(SERVICE_NAME, ffi_service_main).unwrap_or_else(|error| {
        error!("service dispatcher failed: {error}; falling back to console");
        run_console();
    });
}

#[cfg(windows)]
fn configure_service_recovery() -> Result<(), String> {
    use std::ptr;
    use windows_sys::Win32::System::Services::{
        ChangeServiceConfig2W, CloseServiceHandle, OpenSCManagerW, OpenServiceW, SC_ACTION,
        SC_ACTION_RESTART, SC_MANAGER_CONNECT, SERVICE_CHANGE_CONFIG,
        SERVICE_CONFIG_FAILURE_ACTIONS, SERVICE_CONFIG_FAILURE_ACTIONS_FLAG,
        SERVICE_FAILURE_ACTIONSW, SERVICE_FAILURE_ACTIONS_FLAG,
    };

    let service_name: Vec<u16> = SERVICE_NAME
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    unsafe {
        let scm = OpenSCManagerW(ptr::null(), ptr::null(), SC_MANAGER_CONNECT);
        if scm.is_null() {
            return Err("OpenSCManagerW failed".into());
        }
        let service = OpenServiceW(scm, service_name.as_ptr(), SERVICE_CHANGE_CONFIG);
        if service.is_null() {
            let _ = CloseServiceHandle(scm);
            return Err("OpenServiceW failed".into());
        }

        let mut actions = [
            SC_ACTION {
                Type: SC_ACTION_RESTART,
                Delay: 5_000,
            },
            SC_ACTION {
                Type: SC_ACTION_RESTART,
                Delay: 5_000,
            },
            SC_ACTION {
                Type: SC_ACTION_RESTART,
                Delay: 15_000,
            },
        ];
        let mut failure_actions = SERVICE_FAILURE_ACTIONSW {
            dwResetPeriod: 86_400,
            lpRebootMsg: ptr::null_mut(),
            lpCommand: ptr::null_mut(),
            cActions: actions.len() as u32,
            lpsaActions: actions.as_mut_ptr(),
        };
        let mut failure_flag = SERVICE_FAILURE_ACTIONS_FLAG {
            // Normal service stop exits cleanly; recovery is for actual failures.
            fFailureActionsOnNonCrashFailures: 0,
        };
        let actions_ok = ChangeServiceConfig2W(
            service,
            SERVICE_CONFIG_FAILURE_ACTIONS,
            (&mut failure_actions as *mut SERVICE_FAILURE_ACTIONSW).cast(),
        ) != 0;
        let flag_ok = ChangeServiceConfig2W(
            service,
            SERVICE_CONFIG_FAILURE_ACTIONS_FLAG,
            (&mut failure_flag as *mut SERVICE_FAILURE_ACTIONS_FLAG).cast(),
        ) != 0;
        let _ = CloseServiceHandle(service);
        let _ = CloseServiceHandle(scm);
        if actions_ok && flag_ok {
            Ok(())
        } else {
            Err("ChangeServiceConfig2W failed".into())
        }
    }
}

async fn run_async(
    stop_rx: Option<watch::Receiver<bool>>,
    config: ConsoleConfig,
) -> ServiceResult<()> {
    let db_path = config.db_path.unwrap_or_else(default_db_path);
    let no_app_enforce = config.no_app_enforce;
    let pipe_name = config.pipe_name.unwrap_or_else(|| PIPE_NAME.to_string());

    let (actor, join_handle) =
        SessionActorHandle::spawn(move || SessionManager::open(db_path, no_app_enforce)).await?;

    let ipc_actor = actor.clone();
    let handler: RequestHandler = Arc::new(move |req| {
        let ipc_actor = ipc_actor.clone();
        Box::pin(async move { ipc_actor.handle_request(req).await })
    });

    let ipc = IpcServer::with_pipe_name(handler, pipe_name);
    let ipc_task = tokio::spawn(async move {
        if let Err(error) = ipc.run().await {
            error!("ipc server stopped: {error}");
        }
    });

    let timer_actor = actor.clone();
    let timer_task = tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_millis(1000));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            interval.tick().await;
            if let Err(error) = timer_actor.tick().await {
                if timer_actor.tx.is_closed() {
                    break;
                }
                error!("session tick error: {error}");
            }
        }
    });

    wait_for_stop(stop_rx).await;
    info!("service shutdown signal received; preserving active policy for restart");

    timer_task.abort();
    let finished_in_budget = actor.shutdown_with_budget(SHUTDOWN_BUDGET).await;
    ipc_task.abort();

    if finished_in_budget {
        let _ = tokio::task::spawn_blocking(move || {
            let _ = join_handle.join();
        })
        .await;
    }
    Ok(())
}

async fn wait_for_stop(mut stop_rx: Option<watch::Receiver<bool>>) {
    match stop_rx.as_mut() {
        Some(receiver) => {
            if !*receiver.borrow() {
                let _ = receiver.changed().await;
            }
        }
        None => {
            let _ = tokio::signal::ctrl_c().await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{SessionActorHandle, SessionBackend};
    use focus_core::{IpcRequest, IpcResponse, ResponseData};
    use std::sync::{Arc, Mutex};
    use std::thread::{self, ThreadId};
    use std::time::{Duration, Instant};

    #[derive(Default)]
    struct RecordedThreads {
        init: Option<ThreadId>,
        request: Option<ThreadId>,
        tick: Option<ThreadId>,
        shutdown: Option<ThreadId>,
        thread_name: Option<String>,
        shutdown_called: bool,
    }

    struct RecordingBackend {
        log: Arc<Mutex<RecordedThreads>>,
        tick_delay: Duration,
        on_tick_start: Option<tokio::sync::oneshot::Sender<()>>,
    }

    impl SessionBackend for RecordingBackend {
        fn handle_request(&mut self, req: IpcRequest) -> IpcResponse {
            self.log.lock().unwrap().request = Some(thread::current().id());
            match req {
                IpcRequest::Ping => IpcResponse::Ok {
                    data: ResponseData::Unit(()),
                },
                other => IpcResponse::Err {
                    message: format!("unexpected request: {other:?}"),
                },
            }
        }

        fn tick(&mut self) -> super::ServiceResult<()> {
            self.log.lock().unwrap().tick = Some(thread::current().id());
            if let Some(tx) = self.on_tick_start.take() {
                let _ = tx.send(());
            }
            if !self.tick_delay.is_zero() {
                thread::sleep(self.tick_delay);
            }
            Ok(())
        }

        fn shutdown(&mut self) -> super::ServiceResult<()> {
            let mut log = self.log.lock().unwrap();
            log.shutdown = Some(thread::current().id());
            log.shutdown_called = true;
            Ok(())
        }
    }

    fn current_thread_rt() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("current_thread runtime")
    }

    #[test]
    fn actor_runs_init_requests_ticks_and_shutdown_off_tokio_runtime() {
        let rt = current_thread_rt();
        rt.block_on(async {
            let runtime_tid = thread::current().id();
            let log = Arc::new(Mutex::new(RecordedThreads::default()));
            let log_init = Arc::clone(&log);

            let (actor, join_handle) = SessionActorHandle::spawn(move || {
                let mut guard = log_init.lock().unwrap();
                guard.init = Some(thread::current().id());
                guard.thread_name = thread::current().name().map(str::to_string);
                Ok(RecordingBackend {
                    log: Arc::clone(&log_init),
                    tick_delay: Duration::ZERO,
                    on_tick_start: None,
                })
            })
            .await
            .expect("spawn actor");

            let resp = actor.handle_request(IpcRequest::Ping).await;
            assert!(matches!(
                resp,
                IpcResponse::Ok {
                    data: ResponseData::Unit(())
                }
            ));

            actor.tick().await.expect("tick");
            assert!(actor.shutdown_with_budget(Duration::from_secs(2)).await);
            join_handle.join().expect("actor thread join");

            let recorded = log.lock().unwrap();
            assert_eq!(recorded.thread_name.as_deref(), Some("focus-session-actor"));
            let init_tid = recorded.init.expect("init tid");
            assert_ne!(init_tid, runtime_tid);
            assert_eq!(recorded.request, Some(init_tid));
            assert_eq!(recorded.tick, Some(init_tid));
            assert_eq!(recorded.shutdown, Some(init_tid));
            assert!(recorded.shutdown_called);
        });
    }

    #[test]
    fn shutdown_respects_budget_when_actor_is_blocked() {
        let rt = current_thread_rt();
        rt.block_on(async {
            let log = Arc::new(Mutex::new(RecordedThreads::default()));
            let log_init = Arc::clone(&log);
            let (started_tx, started_rx) = tokio::sync::oneshot::channel();

            let (actor, _join_handle) = SessionActorHandle::spawn(move || {
                Ok(RecordingBackend {
                    log: log_init,
                    tick_delay: Duration::from_secs(3),
                    on_tick_start: Some(started_tx),
                })
            })
            .await
            .expect("spawn actor");

            let tick_actor = actor.clone();
            let _tick_task = tokio::spawn(async move { tick_actor.tick().await });
            tokio::time::timeout(Duration::from_secs(2), started_rx)
                .await
                .expect("tick did not start in time")
                .expect("tick signal dropped");

            let started = Instant::now();
            let finished = actor.shutdown_with_budget(Duration::from_millis(120)).await;
            let elapsed = started.elapsed();

            assert!(!finished, "blocked actor must hit shutdown budget");
            assert!(
                elapsed < Duration::from_millis(800),
                "shutdown waited too long: {elapsed:?}"
            );
        });
    }

    #[test]
    fn shutdown_waits_for_short_in_flight_tick_within_budget() {
        let rt = current_thread_rt();
        rt.block_on(async {
            let log = Arc::new(Mutex::new(RecordedThreads::default()));
            let log_init = Arc::clone(&log);
            let (started_tx, started_rx) = tokio::sync::oneshot::channel();

            let (actor, join_handle) = SessionActorHandle::spawn(move || {
                Ok(RecordingBackend {
                    log: log_init,
                    tick_delay: Duration::from_millis(60),
                    on_tick_start: Some(started_tx),
                })
            })
            .await
            .expect("spawn actor");

            let tick_actor = actor.clone();
            let tick_task = tokio::spawn(async move { tick_actor.tick().await });
            tokio::time::timeout(Duration::from_secs(2), started_rx)
                .await
                .expect("tick did not start in time")
                .expect("tick signal dropped");

            let finished = actor.shutdown_with_budget(Duration::from_secs(2)).await;
            assert!(finished, "short in-flight tick should finish inside budget");
            assert!(tick_task.await.expect("tick task").is_ok());
            join_handle.join().expect("actor thread join");
            assert!(log.lock().unwrap().shutdown_called);
        });
    }

    #[test]
    fn requests_after_shutdown_return_error_instead_of_hanging() {
        let rt = current_thread_rt();
        rt.block_on(async {
            let log = Arc::new(Mutex::new(RecordedThreads::default()));
            let (actor, join_handle) = SessionActorHandle::spawn(move || {
                Ok(RecordingBackend {
                    log,
                    tick_delay: Duration::ZERO,
                    on_tick_start: None,
                })
            })
            .await
            .expect("spawn actor");

            assert!(actor.shutdown_with_budget(Duration::from_secs(2)).await);
            join_handle.join().expect("actor thread join");

            let resp = actor.handle_request(IpcRequest::Ping).await;
            assert!(matches!(resp, IpcResponse::Err { .. }));
            assert!(actor.tick().await.is_err());
        });
    }
}
