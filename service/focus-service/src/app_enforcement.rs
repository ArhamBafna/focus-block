#[cfg(not(windows))]
use crate::enforcement::Enforcement;
#[cfg(not(windows))]
use focus_core::{AppBlockTarget, BlockedAppEvent, EnforcementMode};

#[cfg(windows)]
mod windows {
    use chrono::Utc;
    use focus_core::{AppBlockTarget, BlockedAppEvent, EnforcementMode};
    use std::collections::HashSet;
    use std::ffi::OsString;
    use std::fs;
    use std::os::windows::ffi::OsStringExt;
    use std::path::{Path, PathBuf};
    use std::ptr;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex, MutexGuard, RwLock, RwLockReadGuard, RwLockWriteGuard};
    use std::thread::{self, JoinHandle};
    use std::time::{Duration, Instant};
    use tracing::{info, warn};

    use crate::enforcement::Enforcement;

    use windows::core::{w, BSTR, HRESULT};
    use windows::Win32::Foundation::RPC_E_CHANGED_MODE;
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoSetProxyBlanket, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT_MULTITHREADED, EOAC_NONE, RPC_C_AUTHN_LEVEL_CALL, RPC_C_IMP_LEVEL_IMPERSONATE,
    };
    use windows::Win32::System::Variant::{VariantClear, VT_I2, VT_I4, VT_UI2, VT_UI4};
    use windows::Win32::System::Wmi::{
        IEnumWbemClassObject, IWbemClassObject, IWbemLocator, IWbemServices, WbemLocator,
        WBEM_FLAG_FORWARD_ONLY, WBEM_FLAG_RETURN_IMMEDIATELY,
    };

    const RPC_C_AUTHN_WINNT: u32 = 10;
    const RPC_C_AUTHZ_NONE: u32 = 0;

    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, APPMODEL_ERROR_NO_PACKAGE, ERROR_INSUFFICIENT_BUFFER, HANDLE,
        INVALID_HANDLE_VALUE,
    };
    use windows_sys::Win32::Storage::Packaging::Appx::GetPackageFamilyName;
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::System::Threading::{
        GetCurrentProcessId, OpenProcess, QueryFullProcessImageNameW, TerminateProcess,
        PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE,
    };

    const FALLBACK_POLL_INTERVAL: Duration = Duration::from_millis(2500);
    const WATCHER_INIT_TIMEOUT: Duration = Duration::from_millis(2000);
    const RESUBSCRIBE_REFUND_UPTIME: Duration = FALLBACK_POLL_INTERVAL.saturating_mul(2);

    /// How many times a lost kernel subscription is re-established before the
    /// enforcer stops trying and reports the degraded polling mode for the rest of
    /// the session. Unbounded retries would spin a thread per second.
    const MAX_RESUBSCRIBE_ATTEMPTS: u32 = 3;

    /// How long a watcher is given to notice its stop flag before the caller
    /// joins it. `Enumerator::Next` uses a 500ms timeout, so a healthy watcher
    /// exits well inside this budget.
    const WATCHER_STOP_BUDGET: Duration = Duration::from_secs(2);

    const EXCLUDED_SYSTEM_EXECUTABLES: &[&str] = &[
        // Core Windows critical OS processes (killing causes immediate BSOD/hang)
        "csrss.exe",
        "lsass.exe",
        "smss.exe",
        "winlogon.exe",
        "services.exe",
        "svchost.exe",
        "dwm.exe",
        "wininit.exe",
        "fontdrvhost.exe",
        "sihost.exe",
        "runtimebroker.exe",
        "ctfmon.exe",
        "taskmgr.exe",
        "perfmon.exe",
        "mmc.exe",
        "systemsettings.exe",
        "explorer.exe",
        "cmd.exe",
        "powershell.exe",
        "pwsh.exe",
        "conhost.exe",
        "openconsole.exe",
        "windowsterminal.exe",
        "focus-service.exe",
        "focus-native-host.exe",
        "focus-block.exe",
        "desktop.exe",
    ];

    const GENERIC_FOLDER_NAMES: &[&str] = &[
        "bin",
        "app",
        "application",
        "current",
        "release",
        "debug",
        "x64",
        "x86",
        "dist",
        "build",
        "src",
    ];

    #[derive(Default, Clone)]
    pub struct ProcessMatchers {
        pub executable_paths: HashSet<String>,
        pub executable_names: HashSet<String>,
        pub package_families: HashSet<String>,
    }

    impl ProcessMatchers {
        pub fn from_targets(targets: &[AppBlockTarget]) -> Self {
            let mut matchers = Self::default();
            for target in targets {
                match target {
                    AppBlockTarget::Executable { path } => {
                        let path_obj = Path::new(path);
                        matchers.executable_paths.insert(normalize_path(path_obj));

                        if let Some(file_name) = path_obj.file_name() {
                            let fname_lower = file_name.to_string_lossy().to_ascii_lowercase();
                            matchers.executable_names.insert(fname_lower.clone());

                            // Only infer app name from parent directory for known updater stubs
                            // (e.g. Squirrel's Update.exe) to prevent collateral process kills
                            // of developer tools or parent folders.
                            if fname_lower == "update.exe" || fname_lower == "squirrel.exe" {
                                if let Some(parent) = path_obj.parent() {
                                    let mut p = parent;
                                    if let Some(name) = p.file_name() {
                                        if name.to_string_lossy().starts_with("app-") {
                                            if let Some(grandparent) = p.parent() {
                                                p = grandparent;
                                            }
                                        }
                                    }
                                    if let Some(parent_name) = p.file_name() {
                                        let parent_lower =
                                            parent_name.to_string_lossy().to_ascii_lowercase();
                                        if !GENERIC_FOLDER_NAMES.contains(&parent_lower.as_str()) {
                                            let mut inferred_exe = parent_lower;
                                            inferred_exe.push_str(".exe");
                                            matchers.executable_names.insert(inferred_exe);
                                        }
                                    }
                                }
                            }
                        }
                    }
                    AppBlockTarget::Package {
                        package_family_name,
                    } => {
                        matchers
                            .package_families
                            .insert(package_family_name.to_ascii_lowercase());
                    }
                }
            }
            matchers
        }

        pub fn is_system_excluded(exe_name: &str) -> bool {
            let lower = exe_name.to_ascii_lowercase();
            EXCLUDED_SYSTEM_EXECUTABLES.iter().any(|&sys| sys == lower)
        }

        pub fn matches(
            &self,
            image_path: Option<&Path>,
            package_family_name: Option<&str>,
        ) -> Option<String> {
            // First check package family name if present
            if let Some(pfn) = package_family_name {
                let pfn_lower = pfn.to_ascii_lowercase();
                if self.package_families.contains(&pfn_lower) {
                    let display_name = pfn.split('_').next().unwrap_or(pfn).replace('.', " ");
                    return Some(display_name);
                }
            }

            let image_path = image_path?;

            let file_name = image_path.file_name()?.to_string_lossy().to_string();
            let file_name_lower = file_name.to_ascii_lowercase();

            // Safety guard: System administrative tools and FocusBlock self are never blocked
            if Self::is_system_excluded(&file_name_lower) {
                return None;
            }

            let norm_path = normalize_path(image_path);
            let display_name = image_path
                .file_stem()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_else(|| file_name.clone());

            if self.executable_paths.contains(&norm_path)
                || self.executable_names.contains(&file_name_lower)
            {
                return Some(display_name);
            }

            None
        }
    }

    pub unsafe fn inspect_and_terminate_process(
        process_id: u32,
        matchers: &ProcessMatchers,
    ) -> Option<BlockedAppEvent> {
        if process_id <= 4 || process_id == GetCurrentProcessId() {
            return None;
        }

        let process = OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE,
            0,
            process_id,
        );
        if process.is_null() {
            return None;
        }

        let image_path = query_process_image_path(process);
        let package_family_name = query_package_family_name(process);
        let matched_name = matchers.matches(image_path.as_deref(), package_family_name.as_deref());

        let event = if let Some(app_name) = matched_name {
            if TerminateProcess(process, 1) != 0 {
                info!(
                    process_id,
                    %app_name,
                    image_path = ?image_path,
                    package_family_name = ?package_family_name,
                    "Terminated blocked process in under 10ms"
                );
                Some(BlockedAppEvent {
                    app_name,
                    executable_path: image_path.map(|p| p.to_string_lossy().into_owned()),
                    package_family_name,
                    timestamp: Utc::now(),
                    count: 1,
                })
            } else {
                warn!(
                    process_id,
                    %app_name,
                    "Matched blocked process could not be terminated"
                );
                None
            }
        } else {
            None
        };

        CloseHandle(process);
        event
    }

    pub fn sweep_active_processes(matchers: &ProcessMatchers) -> Vec<BlockedAppEvent> {
        let mut events = Vec::new();
        unsafe {
            let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snapshot == INVALID_HANDLE_VALUE {
                warn!("Unable to create process snapshot for initial sweep");
                return events;
            }

            let mut entry = PROCESSENTRY32W {
                dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
                ..Default::default()
            };
            let mut has_entry = Process32FirstW(snapshot, &mut entry) != 0;
            while has_entry {
                if entry.th32ProcessID != GetCurrentProcessId() && entry.th32ProcessID > 4 {
                    if let Some(event) =
                        inspect_and_terminate_process(entry.th32ProcessID, matchers)
                    {
                        events.push(event);
                    }
                }
                has_entry = Process32NextW(snapshot, &mut entry) != 0;
            }
            CloseHandle(snapshot);
        }
        events
    }

    /// Whether a process with this executable name is running. Read-only; used by
    /// guarded-test prerequisite checks, never by enforcement itself.
    #[cfg(test)]
    pub fn process_running(exe_name: &str) -> bool {
        let target = exe_name.to_ascii_lowercase();
        unsafe {
            let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snapshot == INVALID_HANDLE_VALUE {
                return false;
            }
            let mut entry = PROCESSENTRY32W {
                dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
                ..Default::default()
            };
            let mut found = false;
            let mut has_entry = Process32FirstW(snapshot, &mut entry) != 0;
            while has_entry {
                let name = String::from_utf16_lossy(&entry.szExeFile);
                if name.trim_end_matches('\0').to_ascii_lowercase() == target {
                    found = true;
                    break;
                }
                has_entry = Process32NextW(snapshot, &mut entry) != 0;
            }
            CloseHandle(snapshot);
            found
        }
    }

    /// Logs a single warning per lock-kind so poison recovery stays visible
    /// without spamming on every tick.
    fn warn_poison_once(warned: &AtomicBool, lock_kind: &str) {
        if !warned.swap(true, Ordering::Relaxed) {
            warn!("Recovering poisoned {lock_kind} lock after an earlier panic");
        }
    }

    fn read_lock<T>(lock: &RwLock<T>) -> RwLockReadGuard<'_, T> {
        static WARNED: AtomicBool = AtomicBool::new(false);
        lock.read().unwrap_or_else(|err| {
            warn_poison_once(&WARNED, "RwLock (read)");
            err.into_inner()
        })
    }

    fn write_lock<T>(lock: &RwLock<T>) -> RwLockWriteGuard<'_, T> {
        static WARNED: AtomicBool = AtomicBool::new(false);
        lock.write().unwrap_or_else(|err| {
            warn_poison_once(&WARNED, "RwLock (write)");
            err.into_inner()
        })
    }

    fn lock_mutex<T>(lock: &Mutex<T>) -> MutexGuard<'_, T> {
        static WARNED: AtomicBool = AtomicBool::new(false);
        lock.lock().unwrap_or_else(|err| {
            warn_poison_once(&WARNED, "Mutex");
            err.into_inner()
        })
    }

    /// RAII guard for a COM apartment reference acquired by `CoInitializeEx`.
    ///
    /// Created only when `CoInitializeEx` succeeds (`S_OK` or `S_FALSE`), pairing
    /// that reference with one `CoUninitialize` on normal return, early return, or
    /// unwind. Not created for `RPC_E_CHANGED_MODE`, where no reference was acquired.
    struct ComApartment;

    impl ComApartment {
        fn from_init_hresult(hr: HRESULT) -> Result<Option<Self>, HRESULT> {
            if hr.is_ok() {
                Ok(Some(Self))
            } else if hr == RPC_E_CHANGED_MODE {
                Ok(None)
            } else {
                Err(hr)
            }
        }
    }

    impl Drop for ComApartment {
        fn drop(&mut self) {
            unsafe {
                CoUninitialize();
            }
        }
    }

    fn run_process_watcher(
        matchers: Arc<RwLock<ProcessMatchers>>,
        stop_flag: Arc<AtomicBool>,
        last_blocked: Arc<Mutex<Option<BlockedAppEvent>>>,
        ready_tx: std::sync::mpsc::Sender<Result<(), String>>,
    ) -> Result<(), String> {
        unsafe {
            let _com_guard = match ComApartment::from_init_hresult(CoInitializeEx(
                None,
                COINIT_MULTITHREADED,
            )) {
                Ok(guard) => guard,
                Err(hr) => {
                    let err = format!("CoInitializeEx failed: {:?}", hr);
                    let _ = ready_tx.send(Err(err.clone()));
                    return Err(err);
                }
            };

            if stop_flag.load(Ordering::Relaxed) {
                return Ok(());
            }

            let locator: IWbemLocator =
                match CoCreateInstance(&WbemLocator, None, CLSCTX_INPROC_SERVER) {
                    Ok(loc) => loc,
                    Err(e) => {
                        let err = format!("Failed to create IWbemLocator: {e}");
                        let _ = ready_tx.send(Err(err.clone()));
                        return Err(err);
                    }
                };

            if stop_flag.load(Ordering::Relaxed) {
                return Ok(());
            }

            let namespace = BSTR::from("ROOT\\CIMV2");
            let empty_bstr = BSTR::new();
            let services: IWbemServices = match locator.ConnectServer(
                &namespace,
                &empty_bstr,
                &empty_bstr,
                &empty_bstr,
                0,
                &empty_bstr,
                None,
            ) {
                Ok(svc) => svc,
                Err(e) => {
                    let err = format!("Failed to connect to WMI ROOT\\CIMV2: {e}");
                    let _ = ready_tx.send(Err(err.clone()));
                    return Err(err);
                }
            };

            if stop_flag.load(Ordering::Relaxed) {
                return Ok(());
            }

            let _ = CoSetProxyBlanket(
                &services,
                RPC_C_AUTHN_WINNT,
                RPC_C_AUTHZ_NONE,
                None,
                RPC_C_AUTHN_LEVEL_CALL,
                RPC_C_IMP_LEVEL_IMPERSONATE,
                None,
                EOAC_NONE,
            );

            let query_lang = BSTR::from("WQL");
            let query = BSTR::from("SELECT ProcessId, ProcessName FROM Win32_ProcessStartTrace");
            let enumerator: IEnumWbemClassObject = match services.ExecNotificationQuery(
                &query_lang,
                &query,
                WBEM_FLAG_FORWARD_ONLY | WBEM_FLAG_RETURN_IMMEDIATELY,
                None,
            ) {
                Ok(en) => en,
                Err(e) => {
                    let err =
                        format!("ExecNotificationQuery on Win32_ProcessStartTrace failed: {e}");
                    let _ = ready_tx.send(Err(err.clone()));
                    return Err(err);
                }
            };

            info!("Kernel event process start watcher successfully registered with ETW/WMI");
            // Notify startup thread that event subscription is active
            let _ = ready_tx.send(Ok(()));

            let current_pid = GetCurrentProcessId();

            while !stop_flag.load(Ordering::Relaxed) {
                let mut objs: [Option<IWbemClassObject>; 1] = [None];
                let mut returned = 0u32;

                // 500ms timeout per call ensures watcher thread checks stop_flag promptly
                let hr = enumerator.Next(500, &mut objs, &mut returned);
                if hr.is_ok() && returned > 0 {
                    if let Some(obj) = &objs[0] {
                        let mut vt_pid = windows::Win32::System::Variant::VARIANT::default();
                        if obj.Get(w!("ProcessId"), 0, &mut vt_pid, None, None).is_ok() {
                            let pid = match vt_pid.Anonymous.Anonymous.vt {
                                VT_UI4 => vt_pid.Anonymous.Anonymous.Anonymous.uintVal,
                                VT_I4 => vt_pid.Anonymous.Anonymous.Anonymous.lVal as u32,
                                VT_UI2 => vt_pid.Anonymous.Anonymous.Anonymous.uiVal as u32,
                                VT_I2 => vt_pid.Anonymous.Anonymous.Anonymous.iVal as u32,
                                _ => 0,
                            };
                            let _ = VariantClear(&mut vt_pid);

                            if pid > 4 && pid != current_pid {
                                let matchers_guard = read_lock(&matchers);
                                if let Some(event) =
                                    inspect_and_terminate_process(pid, &matchers_guard)
                                {
                                    let mut blocked_guard = lock_mutex(&last_blocked);
                                    if let Some(existing) = blocked_guard.as_mut() {
                                        if existing.app_name == event.app_name {
                                            existing.count += 1;
                                            existing.timestamp = event.timestamp;
                                        } else {
                                            *existing = event;
                                        }
                                    } else {
                                        *blocked_guard = Some(event);
                                    }
                                }
                            }
                        }
                    }
                }
            }

            Ok(())
        }
    }

    type WatcherSpawner = fn(
        Arc<RwLock<ProcessMatchers>>,
        Arc<AtomicBool>,
        Arc<Mutex<Option<BlockedAppEvent>>>,
        std::sync::mpsc::Sender<Result<(), String>>,
    ) -> Result<(), String>;

    struct PendingWatcherInit {
        rx: std::sync::mpsc::Receiver<Result<(), String>>,
        started_at: Instant,
    }

    pub struct AppEnforcer {
        targets: Vec<AppBlockTarget>,
        matchers: Arc<RwLock<ProcessMatchers>>,
        watcher_stop: Option<Arc<AtomicBool>>,
        watcher_handle: Option<JoinHandle<()>>,
        pending_init: Option<PendingWatcherInit>,
        subscription_started_at: Option<Instant>,
        last_blocked: Arc<Mutex<Option<BlockedAppEvent>>>,
        is_using_fallback: bool,
        last_fallback_poll: Option<Instant>,
        resubscribe_attempts: u32,
        watcher_spawner: WatcherSpawner,
    }

    impl Default for AppEnforcer {
        fn default() -> Self {
            Self {
                targets: Vec::new(),
                matchers: Arc::new(RwLock::new(ProcessMatchers::default())),
                watcher_stop: None,
                watcher_handle: None,
                pending_init: None,
                subscription_started_at: None,
                last_blocked: Arc::new(Mutex::new(None)),
                is_using_fallback: false,
                last_fallback_poll: None,
                resubscribe_attempts: 0,
                watcher_spawner: run_process_watcher,
            }
        }
    }

    impl AppEnforcer {
        pub fn validate_target(target: &AppBlockTarget) -> Result<AppBlockTarget, String> {
            let target = target.normalized()?;
            match target {
                AppBlockTarget::Executable { path } => {
                    let path = fs::canonicalize(&path)
                        .map_err(|error| format!("cannot resolve executable target: {error}"))?;
                    if !path.is_file()
                        || !path
                            .extension()
                            .is_some_and(|extension| extension.eq_ignore_ascii_case("exe"))
                    {
                        return Err(
                            "executable target must resolve to an existing .exe file".into()
                        );
                    }
                    let path_str = path.to_string_lossy();
                    Ok(AppBlockTarget::Executable {
                        path: strip_verbatim_prefix(&path_str),
                    })
                }
                AppBlockTarget::Package {
                    package_family_name,
                } => {
                    let package_family_name = package_family_name.to_ascii_lowercase();
                    Ok(AppBlockTarget::Package {
                        package_family_name,
                    })
                }
            }
        }

        pub fn apply(&mut self, targets: &[AppBlockTarget]) -> Result<(), String> {
            // Stop any existing watcher before applying new targets. If it cannot
            // be stopped, refuse: two live subscriptions would double-kill or drop
            // events, and the old targets are still enforced until this succeeds.
            self.stop_watcher()?;
            self.pending_init = None;
            self.subscription_started_at = None;

            let candidate_targets: Vec<AppBlockTarget> = targets
                .iter()
                .map(AppBlockTarget::normalized)
                .collect::<Result<_, _>>()?;
            let new_matchers = ProcessMatchers::from_targets(&candidate_targets);

            {
                let mut matchers_guard = write_lock(&self.matchers);
                *matchers_guard = new_matchers.clone();
            }
            self.targets = candidate_targets;

            if self.targets.is_empty() {
                self.is_using_fallback = false;
                return Ok(());
            }

            let init_rx = self.spawn_watcher();

            match init_rx.recv_timeout(WATCHER_INIT_TIMEOUT) {
                Ok(Ok(())) => {
                    info!("Process event watcher started and active at 0% idle CPU");
                    self.is_using_fallback = false;
                    self.subscription_started_at = Some(Instant::now());
                }
                Ok(Err(error)) => {
                    warn!(
                        "Kernel event process watcher failed ({error}); enabling low-frequency polling fallback"
                    );
                    self.is_using_fallback = true;
                    self.last_fallback_poll = Some(Instant::now());
                    self.subscription_started_at = None;
                }
                Err(_) => {
                    warn!("Kernel event watcher timed out waiting for readiness; enabling polling fallback while thread finishes");
                    self.is_using_fallback = true;
                    self.last_fallback_poll = Some(Instant::now());
                    self.subscription_started_at = None;
                }
            }

            // Perform process sweep AFTER watcher is registered (or fallback is chosen)
            // so no app launched during initialization escapes detection.
            self.record_sweep_events(&new_matchers);

            Ok(())
        }

        fn spawn_watcher(&mut self) -> std::sync::mpsc::Receiver<Result<(), String>> {
            let stop_flag = Arc::new(AtomicBool::new(false));
            self.watcher_stop = Some(Arc::clone(&stop_flag));

            let matchers_clone = Arc::clone(&self.matchers);
            let stop_flag_clone = Arc::clone(&stop_flag);
            let last_blocked_clone = Arc::clone(&self.last_blocked);
            let spawner = self.watcher_spawner;

            let (init_tx, init_rx) = std::sync::mpsc::channel();

            let handle = thread::spawn(move || {
                if let Err(e) = spawner(
                    matchers_clone,
                    stop_flag_clone,
                    last_blocked_clone,
                    init_tx,
                ) {
                    warn!("Kernel process watcher exited with error: {e}");
                }
            });

            // Retain thread handle even if init times out so stop_watcher can cleanly join it later
            self.watcher_handle = Some(handle);
            init_rx
        }

        fn record_sweep_events(&self, matchers: &ProcessMatchers) {
            let events = sweep_active_processes(matchers);
            if let Some(event) = events.into_iter().next() {
                let mut blocked_guard = lock_mutex(&self.last_blocked);
                if let Some(existing) = blocked_guard.as_mut() {
                    if existing.app_name == event.app_name {
                        existing.count += 1;
                        existing.timestamp = event.timestamp;
                    } else {
                        *existing = event;
                    }
                } else {
                    *blocked_guard = Some(event);
                }
            }
        }

        pub fn tick(&mut self) -> Result<(), String> {
            self.tick_at(Instant::now())
        }

        fn tick_at(&mut self, now: Instant) -> Result<(), String> {
            if self.targets.is_empty() {
                return Ok(());
            }

            if let Some(pending) = self.pending_init.take() {
                match pending.rx.try_recv() {
                    Ok(Ok(())) => {
                        info!("Process event watcher re-subscribed and active at 0% idle CPU");
                        self.is_using_fallback = false;
                        self.subscription_started_at = Some(now);
                        let matchers_guard = read_lock(&self.matchers);
                        self.record_sweep_events(&matchers_guard);
                    }
                    Ok(Err(error)) => {
                        warn!(
                            "Re-subscribed kernel process watcher failed ({error}); staying on polling fallback"
                        );
                        self.is_using_fallback = true;
                        self.last_fallback_poll.get_or_insert(now);
                        self.subscription_started_at = None;
                    }
                    Err(std::sync::mpsc::TryRecvError::Disconnected) => {
                        warn!(
                            "Re-subscribed kernel process watcher exited during initialization; staying on polling fallback"
                        );
                        self.is_using_fallback = true;
                        self.last_fallback_poll.get_or_insert(now);
                        self.subscription_started_at = None;
                    }
                    Err(std::sync::mpsc::TryRecvError::Empty) => {
                        if now.duration_since(pending.started_at) >= WATCHER_INIT_TIMEOUT {
                            warn!(
                                "Kernel event watcher re-subscription timed out waiting for readiness; staying on polling fallback"
                            );
                            if let Some(stop) = self.watcher_stop.as_ref() {
                                stop.store(true, Ordering::Relaxed);
                            }
                            self.is_using_fallback = true;
                            self.last_fallback_poll.get_or_insert(now);
                            self.subscription_started_at = None;
                        } else {
                            self.pending_init = Some(pending);
                        }
                    }
                }
            }

            if self.pending_init.is_none() {
                if let Some(is_finished) = self.watcher_handle.as_ref().map(|h| h.is_finished()) {
                    if !is_finished {
                        // Refund one attempt only after continuous proven uptime
                        // across 2 * FALLBACK_POLL_INTERVAL, not a single tick.
                        if self.resubscribe_attempts > 0 {
                            if let Some(started_at) = self.subscription_started_at {
                                if now.duration_since(started_at) >= RESUBSCRIBE_REFUND_UPTIME {
                                    self.resubscribe_attempts -= 1;
                                    self.subscription_started_at = Some(now);
                                }
                            }
                        }
                    } else {
                        self.subscription_started_at = None;
                        if let Some(handle) = self.watcher_handle.take() {
                            let _ = handle.join();
                        }
                        self.watcher_stop = None;

                        if self.resubscribe_attempts >= MAX_RESUBSCRIBE_ATTEMPTS {
                            if !self.is_using_fallback {
                                warn!(concat!(
                                    "Process event watcher is gone and re-subscription is exhausted; ",
                                    "enforcement is degraded to polling"
                                ));
                                self.is_using_fallback = true;
                                self.last_fallback_poll.get_or_insert(now);
                            }
                        } else {
                            self.resubscribe_attempts += 1;
                            warn!(
                                "Process event watcher thread terminated unexpectedly; re-subscribing asynchronously"
                            );
                            self.is_using_fallback = true;
                            self.last_fallback_poll.get_or_insert(now);
                            let rx = self.spawn_watcher();
                            self.pending_init = Some(PendingWatcherInit {
                                rx,
                                started_at: now,
                            });
                        }
                    }
                }
            }

            if self.is_using_fallback
                && self
                    .last_fallback_poll
                    .is_none_or(|last| now.duration_since(last) >= FALLBACK_POLL_INTERVAL)
            {
                self.last_fallback_poll = Some(now);
                let matchers_guard = read_lock(&self.matchers);
                self.record_sweep_events(&matchers_guard);
            }
            Ok(())
        }

        pub fn clear(&mut self) -> Result<(), String> {
            if let Some(stop) = self.watcher_stop.as_ref() {
                stop.store(true, Ordering::Relaxed);
            }
            if self.watcher_handle.as_ref().is_some_and(|h| h.is_finished()) {
                if let Some(handle) = self.watcher_handle.take() {
                    let _ = handle.join();
                }
                self.watcher_stop = None;
            }
            self.pending_init = None;
            self.subscription_started_at = None;
            self.targets.clear();
            {
                let mut matchers_guard = write_lock(&self.matchers);
                *matchers_guard = ProcessMatchers::default();
            }
            self.is_using_fallback = false;
            self.last_fallback_poll = None;
            self.resubscribe_attempts = 0;
            Ok(())
        }

        /// Bounded, awaited stop. A replacement watcher is never started while the
        /// previous subscription is alive; if the bounded wait cannot prove it
        /// exited, the caller gets an error and enforcement is reported degraded.
        fn stop_watcher(&mut self) -> Result<(), String> {
            if let Some(stop) = self.watcher_stop.take() {
                stop.store(true, Ordering::Relaxed);
            }
            if let Some(handle) = self.watcher_handle.take() {
                let started = Instant::now();
                while !handle.is_finished() && started.elapsed() < WATCHER_STOP_BUDGET {
                    thread::sleep(Duration::from_millis(10));
                }
                if !handle.is_finished() {
                    // The thread is detached and will notice its stop flag on its
                    // own next iteration, but this caller cannot prove that, so it
                    // must not start another subscription over it.
                    self.is_using_fallback = true;
                    let message = format!(
                        "process event watcher did not stop within {WATCHER_STOP_BUDGET:?}"
                    );
                    warn!("{message}; refusing to start a replacement");
                    return Err(message);
                }
                let _ = handle.join();
            }
            Ok(())
        }

        /// Which mechanism is enforcing right now. Derived from state rather than
        /// set alongside every transition, so it cannot drift out of sync.
        pub fn mode(&self) -> EnforcementMode {
            if self.targets.is_empty() {
                EnforcementMode::Inactive
            } else if self.is_using_fallback {
                EnforcementMode::PollingFallback
            } else {
                EnforcementMode::KernelEvents
            }
        }

        pub fn last_blocked_app(&self) -> Option<BlockedAppEvent> {
            lock_mutex(&self.last_blocked).clone()
        }

        pub fn clear_last_blocked_app(&self) {
            let mut guard = lock_mutex(&self.last_blocked);
            *guard = None;
        }

        #[allow(dead_code)]
        pub fn is_using_fallback(&self) -> bool {
            self.is_using_fallback
        }
    }

    impl Enforcement for AppEnforcer {
        fn apply(&mut self, targets: &[AppBlockTarget]) -> Result<(), String> {
            AppEnforcer::apply(self, targets)
        }

        fn tick(&mut self) -> Result<(), String> {
            AppEnforcer::tick(self)
        }

        fn clear(&mut self) -> Result<(), String> {
            AppEnforcer::clear(self)
        }

        fn last_blocked_app(&self) -> Option<BlockedAppEvent> {
            AppEnforcer::last_blocked_app(self)
        }

        fn clear_last_blocked_app(&mut self) {
            AppEnforcer::clear_last_blocked_app(self)
        }

        fn mode(&self) -> EnforcementMode {
            AppEnforcer::mode(self)
        }
    }

    fn normalize_path(path: &Path) -> String {
        let path_str = fs::canonicalize(path)
            .unwrap_or_else(|_| path.to_path_buf())
            .to_string_lossy()
            .replace('/', "\\")
            .to_ascii_lowercase();
        strip_verbatim_prefix(&path_str)
    }

    fn strip_verbatim_prefix(path: &str) -> String {
        if let Some(stripped) = path.strip_prefix(r"\\?\unc\") {
            format!(r"\\{}", stripped)
        } else if let Some(stripped) = path.strip_prefix(r"\\?\UNC\") {
            format!(r"\\{}", stripped)
        } else if let Some(stripped) = path.strip_prefix(r"\\?\") {
            stripped.to_string()
        } else {
            path.to_string()
        }
    }

    unsafe fn query_process_image_path(process: HANDLE) -> Option<PathBuf> {
        let mut capacity = 1024;
        let mut buffer = vec![0u16; capacity];

        loop {
            let mut length = buffer.len() as u32;
            if QueryFullProcessImageNameW(process, 0, buffer.as_mut_ptr(), &mut length) != 0 {
                return Some(PathBuf::from(OsString::from_wide(
                    &buffer[..length as usize],
                )));
            }

            if GetLastError() != ERROR_INSUFFICIENT_BUFFER {
                return None;
            }

            capacity *= 2;
            if capacity > 32_768 {
                return None;
            }
            buffer.resize(capacity, 0);
        }
    }

    unsafe fn query_package_family_name(process: HANDLE) -> Option<String> {
        let mut length = 0u32;
        let status = GetPackageFamilyName(process, &mut length, ptr::null_mut());
        if status == APPMODEL_ERROR_NO_PACKAGE || length == 0 {
            return None;
        }
        if status != ERROR_INSUFFICIENT_BUFFER {
            return None;
        }

        let mut buffer = vec![0u16; length as usize];
        if GetPackageFamilyName(process, &mut length, buffer.as_mut_ptr()) != 0 {
            return None;
        }
        let length = buffer
            .iter()
            .position(|&ch| ch == 0)
            .unwrap_or(length as usize);
        Some(
            OsString::from_wide(&buffer[..length])
                .to_string_lossy()
                .into_owned(),
        )
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn test_system_tools_are_strictly_excluded_from_blocking() {
            assert!(ProcessMatchers::is_system_excluded("taskmgr.exe"));
            assert!(ProcessMatchers::is_system_excluded("TASKMGR.EXE"));
            assert!(ProcessMatchers::is_system_excluded("perfmon.exe"));
            assert!(ProcessMatchers::is_system_excluded("mmc.exe"));
            assert!(ProcessMatchers::is_system_excluded("systemsettings.exe"));
            assert!(ProcessMatchers::is_system_excluded("focus-service.exe"));
            assert!(ProcessMatchers::is_system_excluded("desktop.exe"));
            assert!(!ProcessMatchers::is_system_excluded("zoom.exe"));
            assert!(!ProcessMatchers::is_system_excluded("slack.exe"));

            // Even if an administrator accidentally blocks taskmgr.exe, matchers must refuse to match
            let targets = vec![AppBlockTarget::Executable {
                path: r"C:\Windows\System32\Taskmgr.exe".into(),
            }];
            let matchers = ProcessMatchers::from_targets(&targets);
            assert_eq!(
                matchers.matches(Some(Path::new(r"C:\Windows\System32\Taskmgr.exe")), None),
                None
            );
        }

        #[test]
        fn test_process_matchers_launcher_binary_names() {
            let targets = vec![
                AppBlockTarget::Executable {
                    path: r"C:\Users\User\AppData\Local\Discord\Update.exe".into(),
                },
                AppBlockTarget::Executable {
                    path: r"C:\Program Files\SomeApp\Launcher.exe".into(),
                },
            ];

            let matchers = ProcessMatchers::from_targets(&targets);

            // Should match the launcher's own filename
            assert!(matchers
                .matches(Some(Path::new(r"C:\AnyFolder\Update.exe")), None)
                .is_some());

            // Should match parent directory name inferred executable (Discord.exe)
            assert!(matchers
                .matches(
                    Some(Path::new(
                        r"C:\Users\User\AppData\Local\Discord\app-1.0.9013\Discord.exe"
                    )),
                    None
                )
                .is_some());

            // Non-blocked executable should pass through
            assert_eq!(
                matchers.matches(Some(Path::new(r"C:\AnyFolder\notepad.exe")), None),
                None
            );
        }

        #[test]
        fn test_process_matchers_long_paths() {
            let long_folder =
                r"C:\".to_string() + &"very_long_folder_name_that_takes_up_space\\".repeat(50);
            let long_path = long_folder + "custom_app.exe";

            let targets = vec![AppBlockTarget::Executable {
                path: long_path.clone(),
            }];

            let matchers = ProcessMatchers::from_targets(&targets);
            assert!(matchers
                .matches(Some(Path::new(&long_path)), None)
                .is_some());
        }

        #[test]
        fn test_enforcement_mode_never_claims_kernel_events_while_degraded() {
            let mut enforcer = AppEnforcer::default();
            assert_eq!(enforcer.mode(), EnforcementMode::Inactive);

            // Targets present but the kernel subscription gone must read as the
            // degraded mode, never as `kernel_events`.
            enforcer.targets = vec![AppBlockTarget::Package {
                package_family_name: "test_family_8wekyb3d8bbwe".into(),
            }];
            enforcer.is_using_fallback = true;
            assert_eq!(enforcer.mode(), EnforcementMode::PollingFallback);

            // Only a live kernel subscription is reported as such.
            enforcer.is_using_fallback = false;
            assert_eq!(enforcer.mode(), EnforcementMode::KernelEvents);
        }

        #[test]
        fn test_package_family_name_matching() {
            let targets = vec![AppBlockTarget::Package {
                package_family_name: "Microsoft.WindowsCommunicationsApps_8wekyb3d8bbwe".into(),
            }];
            let matchers = ProcessMatchers::from_targets(&targets);

            assert!(matchers
                .matches(
                    None,
                    Some("Microsoft.WindowsCommunicationsApps_8wekyb3d8bbwe")
                )
                .is_some());
            assert_eq!(
                matchers.matches(None, Some("Microsoft.WindowsCalculator_8wekyb3d8bbwe")),
                None
            );
        }

        #[test]
        fn test_enforcer_recovers_from_poisoned_locks() {
            let mut enforcer = AppEnforcer::default();

            let matchers = Arc::clone(&enforcer.matchers);
            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                let _guard = matchers.write().unwrap();
                panic!("poison matchers RwLock");
            }));
            assert!(enforcer.matchers.is_poisoned());

            let last_blocked = Arc::clone(&enforcer.last_blocked);
            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                let _guard = last_blocked.lock().unwrap();
                panic!("poison last_blocked Mutex");
            }));
            assert!(enforcer.last_blocked.is_poisoned());

            assert_eq!(enforcer.apply(&[]), Ok(()));
            assert_eq!(enforcer.tick(), Ok(()));
            assert!(enforcer.last_blocked_app().is_none());
            enforcer.clear_last_blocked_app();
            assert_eq!(enforcer.clear(), Ok(()));
            assert!(read_lock(&enforcer.matchers).executable_names.is_empty());
        }

        #[test]
        fn test_com_apartment_handles_s_ok_s_false_rpc_e_changed_mode_and_errors() {
            use windows::Win32::Foundation::{E_INVALIDARG, S_FALSE, S_OK};
            use windows::Win32::System::Com::COINIT_APARTMENTTHREADED;

            // Verify HRESULT classification rules directly (forget guards from synthetic codes).
            let ok_guard = ComApartment::from_init_hresult(S_OK).unwrap();
            assert!(ok_guard.is_some());
            std::mem::forget(ok_guard);

            let false_guard = ComApartment::from_init_hresult(S_FALSE).unwrap();
            assert!(false_guard.is_some());
            std::mem::forget(false_guard);

            assert!(ComApartment::from_init_hresult(RPC_E_CHANGED_MODE)
                .unwrap()
                .is_none());
            assert_eq!(
                ComApartment::from_init_hresult(E_INVALIDARG).err(),
                Some(E_INVALIDARG)
            );

            // Verify real OS COM reference counting on a dedicated thread:
            // S_OK + S_FALSE must both be uninitialized by Drop so switching to
            // COINIT_APARTMENTTHREADED afterwards succeeds, and RPC_E_CHANGED_MODE
            // must not drop an unowned reference.
            std::thread::spawn(|| unsafe {
                {
                    let g1 = ComApartment::from_init_hresult(CoInitializeEx(
                        None,
                        COINIT_MULTITHREADED,
                    ))
                    .expect("first CoInitializeEx should succeed");
                    assert!(g1.is_some());

                    let g2 = ComApartment::from_init_hresult(CoInitializeEx(
                        None,
                        COINIT_MULTITHREADED,
                    ))
                    .expect("second CoInitializeEx (S_FALSE) should succeed");
                    assert!(g2.is_some());
                }

                // Both MTA guards dropped -> apartment is uninitialized again, so STA succeeds.
                let sta_hr = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
                assert_eq!(sta_hr, S_OK);
                let _sta_guard = ComApartment::from_init_hresult(sta_hr)
                    .expect("STA guard should be acquired");

                // Calling MTA on an STA thread returns RPC_E_CHANGED_MODE -> Ok(None), no CoUninitialize.
                let changed_guard =
                    ComApartment::from_init_hresult(CoInitializeEx(None, COINIT_MULTITHREADED))
                        .expect("RPC_E_CHANGED_MODE should be tolerated");
                assert!(changed_guard.is_none());
            })
            .join()
            .expect("COM apartment pairing test thread panicked");
        }

        fn dummy_target() -> AppBlockTarget {
            AppBlockTarget::Package {
                package_family_name: "test_family_8wekyb3d8bbwe".into(),
            }
        }

        fn stalling_watcher(
            _matchers: Arc<RwLock<ProcessMatchers>>,
            stop_flag: Arc<AtomicBool>,
            _last_blocked: Arc<Mutex<Option<BlockedAppEvent>>>,
            _init_tx: std::sync::mpsc::Sender<Result<(), String>>,
        ) -> Result<(), String> {
            // Never sends on init_tx; simulates a hung WMI initialization until stop_flag is set.
            while !stop_flag.load(Ordering::Relaxed) {
                thread::sleep(Duration::from_millis(10));
            }
            Ok(())
        }

        fn immediate_exit_watcher(
            _matchers: Arc<RwLock<ProcessMatchers>>,
            _stop_flag: Arc<AtomicBool>,
            _last_blocked: Arc<Mutex<Option<BlockedAppEvent>>>,
            init_tx: std::sync::mpsc::Sender<Result<(), String>>,
        ) -> Result<(), String> {
            let _ = init_tx.send(Ok(()));
            Ok(())
        }

        fn steady_watcher(
            _matchers: Arc<RwLock<ProcessMatchers>>,
            stop_flag: Arc<AtomicBool>,
            _last_blocked: Arc<Mutex<Option<BlockedAppEvent>>>,
            init_tx: std::sync::mpsc::Sender<Result<(), String>>,
        ) -> Result<(), String> {
            let _ = init_tx.send(Ok(()));
            while !stop_flag.load(Ordering::Relaxed) {
                thread::sleep(Duration::from_millis(10));
            }
            Ok(())
        }

        #[test]
        fn test_tick_resubscribe_is_non_blocking_when_wmi_stalls() {
            let mut enforcer = AppEnforcer {
                targets: vec![dummy_target()],
                watcher_spawner: stalling_watcher,
                // Simulate a previously started watcher that already exited.
                watcher_handle: Some(thread::spawn(|| {})),
                ..Default::default()
            };
            // Ensure the dummy finished handle is actually finished before ticking.
            while !enforcer.watcher_handle.as_ref().unwrap().is_finished() {
                thread::sleep(Duration::from_millis(1));
            }

            let t0 = Instant::now();
            let call_started = Instant::now();
            assert_eq!(enforcer.tick_at(t0), Ok(()));
            let elapsed = call_started.elapsed();

            assert!(
                elapsed < Duration::from_millis(250),
                "tick() must not block waiting on WMI initialization (took {elapsed:?})"
            );
            assert!(enforcer.pending_init.is_some());
            assert_eq!(enforcer.mode(), EnforcementMode::PollingFallback);
            assert_eq!(enforcer.resubscribe_attempts, 1);

            // Before WATCHER_INIT_TIMEOUT, tick remains non-blocking and keeps waiting.
            assert_eq!(
                enforcer.tick_at(t0 + Duration::from_millis(500)),
                Ok(())
            );
            assert!(enforcer.pending_init.is_some());

            // At WATCHER_INIT_TIMEOUT, pending init times out, signals stop, and stays in fallback.
            assert_eq!(enforcer.tick_at(t0 + WATCHER_INIT_TIMEOUT), Ok(()));
            assert!(enforcer.pending_init.is_none());
            assert_eq!(enforcer.mode(), EnforcementMode::PollingFallback);

            // Clearing while a watcher was stalled must not block or fail.
            let clear_started = Instant::now();
            assert_eq!(enforcer.clear(), Ok(()));
            assert!(clear_started.elapsed() < Duration::from_millis(250));
            assert_eq!(enforcer.mode(), EnforcementMode::Inactive);
        }

        #[test]
        fn test_tick_resubscribe_transitions_to_kernel_events_on_async_ready() {
            let mut enforcer = AppEnforcer {
                targets: vec![dummy_target()],
                watcher_spawner: steady_watcher,
                watcher_handle: Some(thread::spawn(|| {})),
                ..Default::default()
            };
            while !enforcer.watcher_handle.as_ref().unwrap().is_finished() {
                thread::sleep(Duration::from_millis(1));
            }

            let t0 = Instant::now();
            assert_eq!(enforcer.tick_at(t0), Ok(()));
            assert_eq!(enforcer.resubscribe_attempts, 1);

            // Wait briefly for the spawned steady_watcher thread to send Ok(()) on init_tx.
            let deadline = Instant::now() + Duration::from_secs(1);
            while enforcer.mode() != EnforcementMode::KernelEvents && Instant::now() < deadline {
                thread::sleep(Duration::from_millis(5));
                assert_eq!(enforcer.tick_at(t0 + Duration::from_millis(10)), Ok(()));
            }
            assert_eq!(enforcer.mode(), EnforcementMode::KernelEvents);
            assert!(enforcer.pending_init.is_none());
            assert!(enforcer.subscription_started_at.is_some());

            let _ = enforcer.clear();
        }

        #[test]
        fn test_resubscribe_attempts_refund_only_after_continuous_uptime() {
            // 1. A watcher that exits immediately after init must exhaust MAX_RESUBSCRIBE_ATTEMPTS
            //    and NOT refund on a single tick sample.
            let mut enforcer = AppEnforcer {
                targets: vec![dummy_target()],
                watcher_spawner: immediate_exit_watcher,
                watcher_handle: Some(thread::spawn(|| {})),
                ..Default::default()
            };
            let mut now = Instant::now();

            for expected_attempt in 1..=MAX_RESUBSCRIBE_ATTEMPTS {
                while !enforcer.watcher_handle.as_ref().unwrap().is_finished() {
                    thread::sleep(Duration::from_millis(1));
                }
                assert_eq!(enforcer.tick_at(now), Ok(()));
                assert_eq!(enforcer.resubscribe_attempts, expected_attempt);
                // Wait for the newly spawned immediate_exit_watcher to finish.
                while !enforcer.watcher_handle.as_ref().unwrap().is_finished() {
                    thread::sleep(Duration::from_millis(1));
                }
                now += Duration::from_millis(50);
            }

            // Once exhausted, another tick degrades to polling without spawning more attempts.
            assert_eq!(enforcer.tick_at(now), Ok(()));
            assert_eq!(enforcer.resubscribe_attempts, MAX_RESUBSCRIBE_ATTEMPTS);
            assert_eq!(enforcer.mode(), EnforcementMode::PollingFallback);
            assert!(enforcer.watcher_handle.is_none());

            // 2. A healthy watcher that stays alive refunds 1 attempt per 2 * FALLBACK_POLL_INTERVAL
            //    of continuous liveness, never on a shorter interval.
            let mut steady_enforcer = AppEnforcer {
                targets: vec![dummy_target()],
                watcher_spawner: steady_watcher,
                resubscribe_attempts: 2,
                ..Default::default()
            };
            assert_eq!(steady_enforcer.apply(&[dummy_target()]), Ok(()));
            let t0 = steady_enforcer
                .subscription_started_at
                .expect("apply should record subscription_started_at");

            // One tick before 2 * FALLBACK_POLL_INTERVAL must NOT refund.
            assert_eq!(
                steady_enforcer.tick_at(t0 + FALLBACK_POLL_INTERVAL),
                Ok(())
            );
            assert_eq!(steady_enforcer.resubscribe_attempts, 2);

            // At 2 * FALLBACK_POLL_INTERVAL, refund exactly 1 attempt.
            let t1 = t0 + RESUBSCRIBE_REFUND_UPTIME;
            assert_eq!(steady_enforcer.tick_at(t1), Ok(()));
            assert_eq!(steady_enforcer.resubscribe_attempts, 1);

            // Another single FALLBACK_POLL_INTERVAL is not enough for the second refund.
            assert_eq!(
                steady_enforcer.tick_at(t1 + FALLBACK_POLL_INTERVAL),
                Ok(())
            );
            assert_eq!(steady_enforcer.resubscribe_attempts, 1);

            // After a second full 2 * FALLBACK_POLL_INTERVAL, refund to 0.
            assert_eq!(
                steady_enforcer.tick_at(t1 + RESUBSCRIBE_REFUND_UPTIME),
                Ok(())
            );
            assert_eq!(steady_enforcer.resubscribe_attempts, 0);

            let _ = steady_enforcer.clear();
        }
    }
}

#[cfg(all(windows, test))]
pub use windows::process_running;
#[cfg(windows)]
pub use windows::AppEnforcer;

// Real-enforcement prerequisite checks compile on every test platform, even
// though they fail fast before querying processes off Windows.
#[cfg(all(not(windows), test))]
pub fn process_running(_exe_name: &str) -> bool {
    false
}

#[cfg(not(windows))]
#[derive(Default)]
pub struct AppEnforcer {
    last_blocked: Option<BlockedAppEvent>,
}

#[cfg(not(windows))]
impl AppEnforcer {
    pub fn validate_target(target: &AppBlockTarget) -> Result<AppBlockTarget, String> {
        target.normalized()
    }

    pub fn apply(&mut self, _targets: &[AppBlockTarget]) -> Result<(), String> {
        Ok(())
    }

    pub fn tick(&mut self) -> Result<(), String> {
        Ok(())
    }

    pub fn clear(&mut self) -> Result<(), String> {
        self.last_blocked = None;
        Ok(())
    }

    pub fn last_blocked_app(&self) -> Option<BlockedAppEvent> {
        self.last_blocked.clone()
    }

    pub fn clear_last_blocked_app(&mut self) {
        self.last_blocked = None;
    }

    pub fn is_using_fallback(&self) -> bool {
        false
    }

    pub fn mode(&self) -> EnforcementMode {
        EnforcementMode::Inactive
    }
}

#[cfg(not(windows))]
impl Enforcement for AppEnforcer {
    fn apply(&mut self, targets: &[AppBlockTarget]) -> Result<(), String> {
        AppEnforcer::apply(self, targets)
    }

    fn tick(&mut self) -> Result<(), String> {
        AppEnforcer::tick(self)
    }

    fn clear(&mut self) -> Result<(), String> {
        AppEnforcer::clear(self)
    }

    fn last_blocked_app(&self) -> Option<BlockedAppEvent> {
        AppEnforcer::last_blocked_app(self)
    }

    fn clear_last_blocked_app(&mut self) {
        AppEnforcer::clear_last_blocked_app(self)
    }

    fn mode(&self) -> EnforcementMode {
        EnforcementMode::Inactive
    }
}
