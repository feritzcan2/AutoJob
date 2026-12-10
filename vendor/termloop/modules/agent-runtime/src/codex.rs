use crate::{PreparationError, PreparationFailure, ReapError};
use std::path::Path;
use std::sync::mpsc::Sender;
use std::time::{Duration, Instant};

/// A cold Codex App Server start (an npm shim, a first run scanned by
/// antivirus software) can take far longer than the bridge's own connect
/// window, so the listener is awaited here while the process is alive.
const APP_SERVER_STARTUP: Duration = Duration::from_secs(45);
/// How much of the App Server's stderr a start failure reads and reports.
const STDERR_TAIL_BYTES: usize = 4096;
const STDERR_TAIL_LINES: usize = 5;
const STDERR_FLUSH_WAIT: Duration = Duration::from_millis(500);

enum StartupWait {
    Listening,
    Exited(Option<i32>),
    TimedOut,
}

fn await_app_server(
    process: &mut termloop_platform::ManagedProcess,
    port: u16,
    limit: Duration,
) -> StartupWait {
    let address = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    let deadline = Instant::now() + limit;
    loop {
        if std::net::TcpStream::connect_timeout(&address, Duration::from_millis(250)).is_ok() {
            return StartupWait::Listening;
        }
        match process.try_wait() {
            Ok(None) => {}
            Ok(Some(status)) => return StartupWait::Exited(status.code()),
            Err(_) => return StartupWait::Exited(None),
        }
        if Instant::now() >= deadline {
            return StartupWait::TimedOut;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// Names an I/O failure without the OS message, which is localized.
fn io_cause(error: &std::io::Error) -> String {
    match error.raw_os_error() {
        Some(code) => format!("{:?}, os error {code}", error.kind()),
        None => format!("{:?}", error.kind()),
    }
}

fn platform_cause(error: &termloop_platform::PlatformError) -> String {
    match error {
        termloop_platform::PlatformError::Io(error) => io_cause(error),
        error => error.to_string(),
    }
}

/// The last few non-empty lines of a stderr capture, joined into one line.
fn stderr_summary(stderr: &str) -> Option<String> {
    let lines: Vec<&str> = stderr
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with("[earlier output removed]"))
        .collect();
    let start = lines.len().saturating_sub(STDERR_TAIL_LINES);
    (start < lines.len()).then(|| lines[start..].join(" | "))
}

/// The failed stage plus what the App Server printed before it failed.
fn startup_detail(stage: &str, stderr: Option<&str>) -> String {
    match stderr.and_then(stderr_summary) {
        Some(stderr) => format!("{stage}; stderr: {stderr}"),
        None => stage.to_owned(),
    }
}

fn program_name(program: &str) -> &str {
    program.rsplit(['/', '\\']).next().unwrap_or(program)
}

pub struct CodexRuntime {
    process: termloop_platform::ManagedProcess,
    bridge: termloop_agents::CodexAppServerBridge,
    upstream_endpoint: String,
    resume_permissions: Option<termloop_agents::CodexResumeLease>,
}

impl CodexRuntime {
    pub fn endpoint(&self) -> &str {
        self.bridge.endpoint()
    }

    pub fn prepare_resume_permissions(
        &mut self,
        launch: &mut termloop_launch::LaunchPayload,
    ) -> Result<(), PreparationFailure> {
        if let Some(request) = launch.codex_resume_permissions() {
            let lease =
                termloop_agents::prepare_codex_resume_permissions(&self.upstream_endpoint, request)
                    .map_err(|_| {
                        PreparationFailure::new(
                            PreparationError::ProviderRejected,
                            "resume permissions were not accepted by the App Server",
                        )
                    })?;
            if let Some(source_id) = lease.fork_source() {
                launch
                    .bind_codex_fork_thread(source_id, lease.native_thread_id())
                    .map_err(|_| {
                        PreparationFailure::new(
                            PreparationError::ProviderRejected,
                            "the forked thread could not be bound to the launch",
                        )
                    })?;
            }
            self.resume_permissions = Some(lease);
        }
        Ok(())
    }

    pub fn warm_thread_history(
        &self,
        native_thread_id: &str,
    ) -> Result<(), termloop_agents::CodexThreadHistoryProbeError> {
        termloop_agents::probe_codex_thread_history(&self.upstream_endpoint, native_thread_id)
    }

    pub fn inspect_thread_history(
        &self,
        native_thread_id: &str,
    ) -> Result<
        termloop_agents::CodexThreadHistoryInspection,
        termloop_agents::CodexThreadHistoryProbeError,
    > {
        termloop_agents::inspect_codex_thread_history(&self.upstream_endpoint, native_thread_id)
    }

    pub fn reap(self) -> Result<(), ReapError> {
        let Self {
            mut process,
            bridge,
            upstream_endpoint: _,
            resume_permissions,
        } = self;
        drop(resume_permissions);
        let bridge_reaped = bridge.shutdown().is_ok();
        let process_reaped = process.terminate().is_ok();
        if bridge_reaped && process_reaped {
            Ok(())
        } else {
            Err(ReapError)
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub fn start_codex_runtime(
    session_id: &str,
    runtime_epoch: u64,
    cwd: &str,
    managed_worktree: bool,
    account: Option<&termloop_agents::AgentAccountContext>,
    provider_process_directory: &Path,
    mcp: Option<termloop_launch::McpConnection<'_>>,
    developer_instructions: Option<&str>,
    signals: Sender<termloop_agents::AgentRuntimeSignal>,
) -> Result<CodexRuntime, PreparationFailure> {
    start_codex_runtime_with_executable_directory(
        session_id,
        runtime_epoch,
        cwd,
        managed_worktree,
        account,
        provider_process_directory,
        mcp,
        developer_instructions,
        signals,
        None,
        &termloop_launch::CodexRuntimePolicy::default(),
    )
}

#[allow(clippy::too_many_arguments)]
pub fn start_codex_runtime_with_executable_directory(
    session_id: &str,
    runtime_epoch: u64,
    cwd: &str,
    managed_worktree: bool,
    account: Option<&termloop_agents::AgentAccountContext>,
    provider_process_directory: &Path,
    mcp: Option<termloop_launch::McpConnection<'_>>,
    developer_instructions: Option<&str>,
    signals: Sender<termloop_agents::AgentRuntimeSignal>,
    executable_directory: Option<&Path>,
    policy: &termloop_launch::CodexRuntimePolicy,
) -> Result<CodexRuntime, PreparationFailure> {
    let port = termloop_platform::reserve_loopback_port().map_err(|error| {
        PreparationFailure::new(
            PreparationError::ProviderRejected,
            format!(
                "no loopback port could be reserved ({})",
                platform_cause(&error)
            ),
        )
    })?;
    let upstream_endpoint = format!("ws://127.0.0.1:{port}");
    let launch = termloop_launch::codex_app_server_with_project_trust(
        &upstream_endpoint,
        cwd,
        session_id,
        mcp,
        developer_instructions,
        account,
        if managed_worktree {
            termloop_launch::CodexProjectTrust::ManagedWorkspace
        } else {
            termloop_launch::CodexProjectTrust::Inherit
        },
        executable_directory,
        policy,
    )
    .map_err(|error| {
        PreparationFailure::new(
            PreparationError::ProviderRejected,
            format!("the App Server launch could not be prepared: {error}"),
        )
    })?;
    // Replaced on every start; it is the only record of why a start failed.
    let stderr_log = provider_process_directory.join(format!("{session_id}.app-server.log"));
    let mut process = termloop_platform::spawn_tracked_managed_process_with_stderr_log(
        launch.program(),
        launch.args(),
        Path::new(cwd),
        provider_process_directory,
        session_id,
        launch.environment(),
        &stderr_log,
    )
    .map_err(|error| {
        let detail = format!(
            "{} could not be started ({})",
            program_name(launch.program()),
            platform_cause(&error)
        );
        match error {
            termloop_platform::PlatformError::ProcessOwnershipUncertain => {
                PreparationFailure::new(PreparationError::RuntimeOwnershipUncertain, detail)
            }
            termloop_platform::PlatformError::Io(error)
                if error.kind() == std::io::ErrorKind::AlreadyExists =>
            {
                PreparationFailure::new(PreparationError::RuntimeConflict, detail)
            }
            _ => PreparationFailure::new(PreparationError::ProviderRejected, detail),
        }
    })?;
    let startup = match await_app_server(&mut process, port, APP_SERVER_STARTUP) {
        StartupWait::Listening => None,
        StartupWait::Exited(code) => Some((
            PreparationError::ProviderExitedDuringStart,
            match code {
                Some(code) => format!("the App Server exited with code {code}"),
                None => "the App Server exited".to_owned(),
            },
        )),
        StartupWait::TimedOut => Some((
            PreparationError::ProviderStartTimedOut,
            format!(
                "the App Server did not listen within {}s",
                APP_SERVER_STARTUP.as_secs()
            ),
        )),
    };
    if let Some((error, stage)) = startup {
        let terminated = process.terminate().is_ok();
        let stderr = process.stderr_tail(STDERR_TAIL_BYTES, STDERR_FLUSH_WAIT);
        let failure = PreparationFailure::new(error, startup_detail(&stage, stderr.as_deref()));
        return Err(if terminated {
            failure
        } else {
            failure.with_error(PreparationError::RuntimeOwnershipUncertain)
        });
    }
    let bridge = match termloop_agents::CodexAppServerBridge::start(
        upstream_endpoint.clone(),
        session_id.to_owned(),
        runtime_epoch,
        signals,
    ) {
        Ok(bridge) => bridge,
        Err(error) => {
            let terminated = process.terminate().is_ok();
            let stderr = process.stderr_tail(STDERR_TAIL_BYTES, STDERR_FLUSH_WAIT);
            let stage = if error.kind() == std::io::ErrorKind::ConnectionRefused {
                "the bridge could not connect to the App Server in time".to_owned()
            } else {
                format!("the bridge could not start ({})", io_cause(&error))
            };
            let failure = PreparationFailure::new(
                PreparationError::ProviderRejected,
                startup_detail(&stage, stderr.as_deref()),
            );
            return Err(if terminated {
                failure
            } else {
                failure.with_error(PreparationError::RuntimeOwnershipUncertain)
            });
        }
    };
    Ok(CodexRuntime {
        process,
        bridge,
        upstream_endpoint,
        resume_permissions: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn shell(script_unix: &str, script_windows: &str) -> termloop_platform::ManagedProcess {
        let (program, args) = if cfg!(windows) {
            ("cmd", vec!["/C".to_owned(), script_windows.to_owned()])
        } else {
            ("sh", vec!["-c".to_owned(), script_unix.to_owned()])
        };
        termloop_platform::spawn_managed_process(program, &args, &std::env::temp_dir()).unwrap()
    }

    #[test]
    fn startup_wait_reports_a_listening_server() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let mut process = shell("sleep 5", "ping -n 6 127.0.0.1 >NUL");
        assert!(matches!(
            await_app_server(&mut process, port, Duration::from_secs(5)),
            StartupWait::Listening
        ));
        process.terminate().unwrap();
    }

    #[test]
    fn startup_wait_stops_when_the_server_process_exits() {
        let port = termloop_platform::reserve_loopback_port().unwrap();
        let mut process = shell("exit 3", "exit 3");
        let started = Instant::now();
        assert!(matches!(
            await_app_server(&mut process, port, Duration::from_secs(20)),
            StartupWait::Exited(Some(3))
        ));
        assert!(started.elapsed() < Duration::from_secs(10));
    }

    #[test]
    fn startup_wait_is_bounded_while_the_process_runs() {
        let port = termloop_platform::reserve_loopback_port().unwrap();
        let mut process = shell("sleep 10", "ping -n 11 127.0.0.1 >NUL");
        assert!(matches!(
            await_app_server(&mut process, port, Duration::from_millis(600)),
            StartupWait::TimedOut
        ));
        process.terminate().unwrap();
    }

    #[test]
    fn startup_detail_names_the_stage_and_the_last_stderr_lines() {
        let stderr = "[earlier output removed]\nline 1\n\nline 2\nline 3\nline 4\nline 5\n  Error: invalid config value  \r\n";
        assert_eq!(
            startup_detail("the App Server exited with code 1", Some(stderr)),
            "the App Server exited with code 1; stderr: line 2 | line 3 | line 4 | line 5 | Error: invalid config value"
        );
        assert_eq!(startup_detail("stage", Some(" \n")), "stage");
        assert_eq!(startup_detail("stage", None), "stage");
        assert_eq!(program_name("C:\\npm\\codex.cmd"), "codex.cmd");
        assert_eq!(program_name("/usr/bin/codex"), "codex");
        let failure = PreparationFailure::new(
            PreparationError::ProviderExitedDuringStart,
            startup_detail(
                "the App Server exited with code 1",
                Some("error: token=abc123 rejected\n"),
            ),
        );
        assert_eq!(
            failure.to_string(),
            "the provider runtime exited during startup: the App Server exited with code 1; stderr: error: token=[redacted] rejected"
        );
    }
}
