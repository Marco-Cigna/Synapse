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
    time::Duration,
};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_updater::{Update, UpdaterExt};
struct Worker {
    child: Child,
    input: ChildStdin,
}
struct Bridge(Mutex<Option<Worker>>);
/// The update that was found, and its installer once it is downloaded.
#[derive(Default)]
struct Found(Mutex<Option<(Update, Vec<u8>)>>);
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
        return Err("Part of the engine is missing. Install Synapse again.".into());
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
/// Only an installer built with an update key can check the next one.
fn updates(config: &tauri::Config) -> bool {
    let updater = config.plugins.0.get("updater");
    updater.is_some_and(|u| u["pubkey"].as_str().is_some_and(|key| !key.is_empty()))
}
fn notices() -> Option<PathBuf> {
    let file = home().ok()?.join(r"engine\NOTICES.txt");
    file.is_file().then_some(file)
}
#[tauri::command]
fn about(app: AppHandle) -> Value {
    json!({
        "version": app.package_info().version.to_string(),
        "updates": updates(app.config()),
        "notices": notices().is_some(),
    })
}
#[tauri::command]
fn show_notices() -> Result<(), String> {
    let file = notices().ok_or("The notices are missing. Install Synapse again.")?;
    Command::new("explorer.exe")
        .arg(file)
        .spawn()
        .map(drop)
        .map_err(|e| e.to_string())
}
fn validate_link(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 4096
        || trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err("Only http and https links can be opened.".into());
    }
    let parsed = tauri::Url::parse(trimmed)
        .map_err(|_| "Only http and https links can be opened.".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return Err("Only http and https links can be opened.".into());
    }
    Ok(parsed.into())
}
#[cfg(windows)]
fn launch_url(url: &str) -> Result<(), String> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "shell32")]
    extern "system" {
        fn ShellExecuteW(
            hwnd: *const std::ffi::c_void,
            op: *const u16,
            file: *const u16,
            params: *const u16,
            dir: *const u16,
            show: i32,
        ) -> isize;
    }
    let wide = |s: &str| {
        OsStr::new(s)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect::<Vec<u16>>()
    };
    let op = wide("open");
    let target = wide(url);
    let code = unsafe {
        ShellExecuteW(
            std::ptr::null(),
            op.as_ptr(),
            target.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            1,
        )
    };
    if code <= 32 {
        return Err("Could not open the link in your browser.".into());
    }
    Ok(())
}
#[cfg(not(windows))]
fn launch_url(_url: &str) -> Result<(), String> {
    Err("Opening links is supported on Windows only.".into())
}
#[tauri::command]
fn open_link(url: String) -> Result<(), String> {
    let checked = validate_link(&url)?;
    launch_url(&checked)
}
/// Looks for a newer version. Runs only when the user asks for it.
#[tauri::command]
async fn find_update(app: AppHandle) -> Result<Option<Value>, String> {
    if !updates(app.config()) {
        return Err("This copy of Synapse cannot update itself.".into());
    }
    let closing = app.clone();
    let updater = app
        .updater_builder()
        .timeout(Duration::from_secs(20))
        // The download may take long, but it may not stand still.
        .configure_client(|client| client.read_timeout(Duration::from_secs(20)))
        // The window stays, because Windows may still refuse to start the installer.
        .on_before_exit(move || finish(&closing))
        .build()
        .map_err(|e| e.to_string())?;
    let update = updater
        .check()
        .await
        .map_err(|e| format!("The check for updates failed. {e}"))?;
    let answer = update
        .as_ref()
        .map(|u| json!({"version": u.version, "notes": u.body}));
    *app.state::<Found>().0.lock().map_err(|e| e.to_string())? = update.map(|u| (u, vec![]));
    Ok(answer)
}
/// Downloads the installer and checks its signature. Reports the percentage received.
#[tauri::command]
async fn fetch_update(app: AppHandle) -> Result<(), String> {
    let found = app.state::<Found>();
    let update = match &*found.0.lock().map_err(|e| e.to_string())? {
        Some((update, _)) => update.clone(),
        None => return Err("Check for updates first.".into()),
    };
    let (mut received, mut shown) = (0, 0);
    let installer = update
        .download(
            |size, total| {
                received += size;
                let share = total.map_or(0, |total| received * 100 / (total as usize).max(1));
                if share > shown {
                    shown = share;
                    let _ = app.emit("update", share);
                }
            },
            || {},
        )
        .await
        .map_err(|e| format!("The download failed. {e}"))?;
    *found.0.lock().map_err(|e| e.to_string())? = Some((update, installer));
    Ok(())
}
/// Closes Synapse and starts the installer, which opens the new version afterwards.
#[tauri::command]
async fn install_update(app: AppHandle) -> Result<(), String> {
    let found = app.state::<Found>();
    let ready = found.0.lock().map_err(|e| e.to_string())?.clone();
    match ready {
        Some((update, installer)) if !installer.is_empty() => {
            tauri::async_runtime::spawn_blocking(move || update.install(installer))
                .await
                .map_err(|e| e.to_string())?
                .map_err(|e| format!("The installer did not start. {e}"))
        }
        _ => Err("Download the update first.".into()),
    }
}
/// Deletes installers of earlier updates, which the updater leaves in the temporary folder.
fn tidy(app: &str) {
    let list = |folder: &Path| fs::read_dir(folder).into_iter().flatten().flatten();
    let ours = format!("{app}-");
    for folder in list(&std::env::temp_dir()) {
        let name = folder.file_name().to_string_lossy().into_owned();
        if name.starts_with(&ours) && name.contains("-updater-") {
            for file in list(&folder.path()) {
                if file.file_name().to_string_lossy().starts_with(&ours) {
                    let _ = fs::remove_file(file.path());
                }
            }
            let _ = fs::remove_dir(folder.path());
        }
    }
}
/// The engine stops when its input closes, and stops everything it started.
fn finish(app: &AppHandle) {
    if let Ok(mut slot) = app.state::<Bridge>().0.lock() {
        if let Some(Worker { mut child, input }) = slot.take() {
            drop(input);
            for _ in 0..40 {
                if matches!(child.try_wait(), Ok(Some(_))) {
                    return;
                }
                thread::sleep(Duration::from_millis(100));
            }
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}
fn main() {
    let context = tauri::generate_context!();
    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
        }))
        .manage(Bridge(Mutex::new(None)))
        .manage(Found::default())
        .invoke_handler(tauri::generate_handler![
            request,
            pick,
            about,
            show_notices,
            open_link,
            find_update,
            fetch_update,
            install_update
        ]);
    if updates(context.config()) {
        builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
        let name = context.package_info().name.clone();
        thread::spawn(move || {
            // The installer that opened this version may still be running.
            for wait in [0, 60] {
                thread::sleep(Duration::from_secs(wait));
                tidy(&name);
            }
        });
    }
    builder
        .build(context)
        .expect("Synapse startup failed")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                finish(app);
            }
        });
}
#[cfg(test)]
mod link_tests {
    use super::validate_link;

    #[test]
    fn allows_http_and_https_only() {
        assert_eq!(
            validate_link("https://example.com/docs?a=1&b=2#top").unwrap(),
            "https://example.com/docs?a=1&b=2#top"
        );
        assert_eq!(
            validate_link("http://127.0.0.1:8080/path").unwrap(),
            "http://127.0.0.1:8080/path"
        );
        for bad in [
            "",
            "javascript:alert(1)",
            "data:text/html,<script>alert(1)</script>",
            "file:///C:/Windows/System32/calc.exe",
            "ftp://example.com/file",
            "https://example.com/a b",
            "https://example.com/\nfoo",
            "mailto:test@example.com",
        ] {
            assert!(validate_link(bad).is_err(), "expected rejection for {bad}");
        }
    }
}
