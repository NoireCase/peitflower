//! Mode 1 bridge: keep a local Python recognizer alive while the manual scan
//! hotkey is armed, and forward its JSON events to the Peitflower frontend.

use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};

pub const EVENT_NAME: &str = "peitflower://flower-scan";

#[derive(Default)]
pub struct ScanState {
    lifecycle: Mutex<()>,
    worker: Mutex<Option<Worker>>,
    generation: Arc<AtomicU64>,
}

struct Worker {
    child: Child,
    stdin: ChildStdin,
}

fn find_recognizer_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(value) = std::env::var("PEITFLOWER_RECOGNIZER_DIR") {
        candidates.push(PathBuf::from(value));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            candidates.push(parent.join("recognizer"));
        }
    }
    if let Ok(resource_dir) = app.path().resource_dir() {
        candidates.push(resource_dir.join("recognizer"));
    }
    candidates.push(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("recognizer"));
    candidates
        .into_iter()
        .find(|dir| {
            dir.join("worker.py").is_file() && dir.join("runtime/python/python.exe").is_file()
        })
        .ok_or_else(|| "未找到本地识别组件（recognizer），请重新打包或检查安装目录。".to_string())
}

fn shutdown_worker(state: &ScanState) {
    let worker = {
        let mut slot = state
            .worker
            .lock()
            .expect("flower scan worker lock poisoned");
        let taken = slot.take();
        if taken.is_some() {
            // Invalidate the stdout reader before asking the worker to exit so
            // its normal exit is never reported as an unexpected crash.
            state.generation.fetch_add(1, Ordering::SeqCst);
        }
        taken
    };
    let Some(mut worker) = worker else {
        return;
    };
    let _ = writeln!(worker.stdin, "{}", json!({"cmd": "shutdown"}));
    let _ = worker.stdin.flush();
    drop(worker.stdin);

    let deadline = Instant::now() + Duration::from_millis(1800);
    loop {
        match worker.child.try_wait() {
            Ok(Some(_)) => return,
            Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(25)),
            _ => break,
        }
    }
    let _ = worker.child.kill();
    let _ = worker.child.wait();
}

fn emit_if_current(
    app: &AppHandle,
    generation: &Arc<AtomicU64>,
    expected: u64,
    payload: Value,
) {
    if generation.load(Ordering::SeqCst) == expected {
        let _ = app.emit(EVENT_NAME, payload);
    }
}

/// Start the recognizer worker and register a global hotkey.
///
/// The worker emits `armed`, `triggered`, `page`, `error` and similar events on
/// `peitflower://flower-scan`. The command returns once the process is spawned;
/// registration failures arrive as a fatal `error` event.
#[tauri::command]
pub fn flower_scan_start(
    app: AppHandle,
    state: State<'_, ScanState>,
    hotkey: String,
) -> Result<(), String> {
    let hotkey = hotkey.trim().to_string();
    if hotkey.is_empty()
        || hotkey.len() > 40
        || !hotkey
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '+')
    {
        return Err("快捷键格式无效，请使用 Ctrl+Alt+H 这样的组合。".to_string());
    }
    let _lifecycle = state
        .lifecycle
        .lock()
        .expect("flower scan lifecycle lock poisoned");
    shutdown_worker(&state);

    let dir = find_recognizer_dir(&app)?;
    let python = dir.join("runtime/python/python.exe");
    let script = dir.join("worker.py");
    let mut command = Command::new(&python);
    command
        .arg("-u")
        .arg(&script)
        .current_dir(&dir)
        .env("PYTHONUTF8", "1")
        .env("PYTHONIOENCODING", "utf-8")
        .env("PYTHONDONTWRITEBYTECODE", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = command
        .spawn()
        .map_err(|error| format!("无法启动本地识别组件：{error}"))?;
    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| "无法建立识别组件输入通道。".to_string())?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "无法建立识别组件输出通道。".to_string())?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "无法建立识别组件日志通道。".to_string())?;

    let generation = state.generation.fetch_add(1, Ordering::SeqCst) + 1;

    let stderr_tail: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::new()));
    {
        let tail = Arc::clone(&stderr_tail);
        if let Err(error) = thread::Builder::new()
            .name("peitflower-recognizer-stderr".into())
            .spawn(move || {
                for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    eprintln!("[flower-scan] {trimmed}");
                    if let Ok(mut lines) = tail.lock() {
                        if lines.len() >= 6 {
                            lines.pop_front();
                        }
                        lines.push_back(trimmed.chars().take(360).collect());
                    }
                }
            })
        {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("无法启动识别日志线程：{error}"));
        }
    }

    {
        let app_handle = app.clone();
        let generation_arc = Arc::clone(&state.generation);
        if let Err(error) = thread::Builder::new()
            .name("peitflower-recognizer-events".into())
            .spawn(move || {
                for line in BufReader::new(stdout).lines() {
                    let Ok(line) = line else { break };
                    if line.trim().is_empty() {
                        continue;
                    }
                    let Ok(value) = serde_json::from_str::<Value>(&line) else {
                        eprintln!("[flower-scan] ignored non-JSON stdout line");
                        continue;
                    };
                    emit_if_current(&app_handle, &generation_arc, generation, value);
                }
                if generation_arc.load(Ordering::SeqCst) == generation {
                    let detail = stderr_tail
                        .lock()
                        .ok()
                        .and_then(|lines| lines.back().cloned())
                        .unwrap_or_default();
                    let message = if detail.is_empty() {
                        "识别组件意外退出，请重试或重新打开客户端。".to_string()
                    } else {
                        format!("识别组件意外退出：{detail}")
                    };
                    let _ = app_handle.emit(
                        EVENT_NAME,
                        json!({
                            "event": "error",
                            "code": "worker_exit",
                            "message": message,
                            "fatal": true
                        }),
                    );
                }
            })
        {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("无法启动识别事件线程：{error}"));
        }
    }

    // Arm only after the stdout reader is alive, so the `armed` reply can never
    // be lost between process start and event loop attachment.
    let arm_line = json!({"cmd": "arm", "hotkey": hotkey});
    if let Err(error) = writeln!(stdin, "{arm_line}").and_then(|_| stdin.flush()) {
        state.generation.fetch_add(1, Ordering::SeqCst);
        let _ = child.kill();
        let _ = child.wait();
        return Err(format!("无法发送识别启动命令：{error}"));
    }

    let mut slot = state
        .worker
        .lock()
        .expect("flower scan worker lock poisoned");
    *slot = Some(Worker { child, stdin });
    Ok(())
}

#[tauri::command]
pub fn flower_scan_stop(state: State<'_, ScanState>) -> Result<(), String> {
    let _lifecycle = state
        .lifecycle
        .lock()
        .expect("flower scan lifecycle lock poisoned");
    shutdown_worker(&state);
    Ok(())
}

pub fn stop_on_exit(app: &AppHandle) {
    let state = app.state::<ScanState>();
    let _lifecycle = state
        .lifecycle
        .lock()
        .expect("flower scan lifecycle lock poisoned");
    shutdown_worker(&state);
}
