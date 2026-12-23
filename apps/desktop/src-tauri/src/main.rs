#![windows_subsystem = "windows"]
use serde_json::{json, Value};
use std::{
    fs,
    io::{BufRead, BufReader, ErrorKind, Write},
    os::windows::process::CommandExt,
    path::{Path, PathBuf},
    process::{Child, ChildStdin, Command, Stdio},
    sync::Mutex,
    thread,
};
use tauri::{AppHandle, Emitter, Manager};
struct Worker {
    child: Child,
    input: ChildStdin,
}
struct Bridge(Mutex<Option<Worker>>);
/// This PC's folders, from an optional file beside the app. Every key has a default.
fn machine(file: &Path) -> Result<Value, String> {
    match fs::read_to_string(file) {
        Ok(text) => serde_json::from_str(text.trim_start_matches('\u{feff}'))
            .map_err(|e| format!("Fix {}: {e}", file.display())),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(json!({})),
        Err(e) => Err(format!("Cannot read {}: {e}", file.display())),
    }
}
fn home() -> Result<PathBuf, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    Ok(exe.parent().ok_or("Install folder missing")?.to_path_buf())
}
fn launch(app: AppHandle) -> Result<Worker, String> {
    let home = home()?;
    let config = home.join("synapse.json");
    // Only a development build may run the checkout it was compiled from.
    #[cfg(debug_assertions)]
    let (home, config) = if home.join("engine").is_dir() {
        (home, config)
    } else {
        let repo = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..");
        (repo.clone(), repo.join("synapse.local.json"))
    };
    let worker = home.join("engine").join("worker.py");
    if !worker.is_file() {
        return Err("The engine folder is missing. Install Synapse again.".into());
    }
    // The Windows installer brings its own Python. A build from source makes a .venv.
    let bundled = home.join(r"engine\python\python.exe");
    let python = match machine(&config)?["python"].as_str() {
        Some(chosen) => PathBuf::from(chosen),
        None if bundled.is_file() => bundled,
        None => home.join(r".venv\Scripts\python.exe"),
    };
    let mut command = Command::new(&python);
    command
        .args(["-I", "-u", "-X", "utf8"])
        .arg(worker)
        .current_dir(&home)
        .env_remove("SYNAPSE_CONFIG")
        .env("SYNAPSE_VERSION", app.package_info().version.to_string())
        .creation_flags(0x08000000)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if config.is_file() {
        command.env("SYNAPSE_CONFIG", &config);
    }
    let mut child = command
        .spawn()
        .map_err(|e| format!("Python did not start from {}: {e}", python.display()))?;
    let input = child.stdin.take().unwrap();
    let output = child.stdout.take().unwrap();
    let errors = child.stderr.take().unwrap();
    // The last line of a Python traceback names the fault, such as a missing package.
    let fault = thread::spawn(move || {
        BufReader::new(errors)
            .split(b'\n')
            .map_while(Result::ok)
            .map(|line| String::from_utf8_lossy(&line).trim().to_string())
            .filter(|line| !line.is_empty())
            .last()
            .unwrap_or_default()
    });
    thread::spawn(move || {
        for line in BufReader::new(output).lines().map_while(Result::ok) {
            if let Ok(event) = serde_json::from_str::<Value>(&line) {
                let _ = app.emit("synapse", event);
            }
        }
        let reason = fault.join().unwrap_or_default();
        let _ = app.emit("synapse", json!({"kind":"offline","reason":reason}));
    });
    Ok(Worker { child, input })
}
#[tauri::command]
async fn request(app: AppHandle, message: Value) -> Result<(), String> {
    let line = message.to_string();
    if line.len() > 16 * 1024 * 1024 {
        return Err(
            "Workspace too large for a single save. Back up the database before continuing.".into(),
        );
    }
    tauri::async_runtime::spawn_blocking(move || {
        let bridge = app.state::<Bridge>();
        let mut state = bridge
            .0
            .lock()
            .map_err(|_| "Worker lock failed".to_string())?;
        if state
            .as_mut()
            .is_some_and(|w| w.child.try_wait().ok().flatten().is_some())
        {
            *state = None;
        }
        if state.is_none() {
            *state = Some(launch(app.clone())?);
        }
        writeln!(state.as_mut().unwrap().input, "{line}").map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}
/// Asks for a file, a folder or, with a suggested name, where to save a new file.
#[tauri::command]
async fn pick(
    window: tauri::WebviewWindow,
    folder: bool,
    save: Option<String>,
    kinds: Vec<(String, String)>,
) -> Option<PathBuf> {
    let mut dialog = rfd::AsyncFileDialog::new().set_parent(&window);
    for (name, extension) in &kinds {
        dialog = dialog.add_filter(name, &[extension]);
    }
    let choice = match save {
        Some(name) => dialog.set_file_name(name).save_file().await,
        None if folder => dialog.pick_folder().await,
        None => dialog.pick_file().await,
    };
    choice.map(|file| file.path().to_path_buf())
}
fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
        }))
        .manage(Bridge(Mutex::new(None)))
        .invoke_handler(tauri::generate_handler![request, pick])
        .build(tauri::generate_context!())
        .expect("Synapse startup failed")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                if let Ok(mut slot) = app.state::<Bridge>().0.lock() {
                    if let Some(Worker { mut child, input }) = slot.take() {
                        drop(input);
                        for _ in 0..40 {
                            if matches!(child.try_wait(), Ok(Some(_))) {
                                return;
                            }
                            thread::sleep(std::time::Duration::from_millis(100));
                        }
                        let _ = child.kill();
                        let _ = child.wait();
                    }
                }
            }
        });
}
