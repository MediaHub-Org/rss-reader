use std::sync::atomic::{AtomicBool, Ordering};
use tauri::Manager;

#[cfg(desktop)]
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Emitter, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};

mod backups;
#[cfg(desktop)]
mod db;
#[cfg(desktop)]
mod feed;
mod fetch;
#[cfg(desktop)]
mod store;
mod url_policy;

struct DesktopState {
    close_to_tray: AtomicBool,
}

#[cfg(desktop)]
fn show_main(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

#[cfg(desktop)]
fn build_tray(app: &tauri::AppHandle) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "Open RSS Reader", true, None::<&str>)?;
    let refresh = MenuItem::with_id(app, "refresh", "Refresh feeds", true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &refresh, &separator, &quit])?;

    let mut tray = TrayIconBuilder::with_id("main")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .tooltip("RSS Reader")
        .on_menu_event(|app, event| match event.id.as_ref() {
            "open" => show_main(app),
            "refresh" => {
                let _ = app.emit("tray-refresh", ());
            }
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        tray = tray.icon(icon);
    }
    tray.build(app)?;
    Ok(())
}

/// Save text from the web UI through the OS save dialog. Mobile uses the
/// browser download path instead, so this command is desktop-only in practice.
#[tauri::command]
async fn save_text_file(name: String, contents: String) -> Result<bool, String> {
    #[cfg(desktop)]
    {
        let Some(handle) = rfd::AsyncFileDialog::new()
            .set_file_name(&name)
            .save_file()
            .await
        else {
            return Ok(false);
        };
        let path = handle.path().to_path_buf();
        tauri::async_runtime::spawn_blocking(move || std::fs::write(path, contents))
            .await
            .map_err(|err| err.to_string())?
            .map_err(|err| err.to_string())?;
        Ok(true)
    }

    #[cfg(not(desktop))]
    {
        let _ = (name, contents);
        Err("Use the browser download action on this platform.".to_string())
    }
}

/// Save binary data (compressed backups) through the OS save dialog.
#[tauri::command]
async fn save_binary_file(name: String, contents: Vec<u8>) -> Result<bool, String> {
    #[cfg(desktop)]
    {
        let Some(handle) = rfd::AsyncFileDialog::new()
            .set_file_name(&name)
            .save_file()
            .await
        else {
            return Ok(false);
        };
        let path = handle.path().to_path_buf();
        tauri::async_runtime::spawn_blocking(move || std::fs::write(path, contents))
            .await
            .map_err(|err| err.to_string())?
            .map_err(|err| err.to_string())?;
        Ok(true)
    }

    #[cfg(not(desktop))]
    {
        let _ = (name, contents);
        Err("Use the browser download action on this platform.".to_string())
    }
}

/// Open an http(s) link in the system browser instead of navigating the app.
#[tauri::command]
fn open_external(app: tauri::AppHandle, url: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let parsed = url_policy::validate_external(&url)?;
    app.opener()
        .open_url(parsed.as_str(), None::<&str>)
        .map_err(|err| err.to_string())
}

#[tauri::command]
fn set_close_to_tray(state: tauri::State<DesktopState>, enabled: bool) {
    state.close_to_tray.store(enabled, Ordering::Relaxed);
}

/// Reveal the first frame only after the frontend has applied saved preferences.
#[tauri::command]
fn complete_startup(app: tauri::AppHandle, dark: bool) -> Result<(), String> {
    #[cfg(desktop)]
    if let Some(window) = app.get_webview_window("main") {
        let color = if dark {
            tauri::window::Color(14, 16, 20, 255)
        } else {
            tauri::window::Color(246, 247, 249, 255)
        };
        window
            .set_background_color(Some(color))
            .map_err(|err| err.to_string())?;
        window
            .set_theme(Some(if dark {
                tauri::Theme::Dark
            } else {
                tauri::Theme::Light
            }))
            .map_err(|err| err.to_string())?;
        window.show().map_err(|err| err.to_string())?;
    }
    #[cfg(not(desktop))]
    let _ = (app, dark);
    Ok(())
}

#[tauri::command]
fn is_main_window_active(app: tauri::AppHandle) -> bool {
    #[cfg(desktop)]
    {
        app.get_webview_window("main")
            .map(|window| {
                window.is_visible().unwrap_or(false) && window.is_focused().unwrap_or(false)
            })
            .unwrap_or(false)
    }

    #[cfg(not(desktop))]
    {
        let _ = app;
        true
    }
}

#[tauri::command]
fn update_tray_unread(app: tauri::AppHandle, unread: u32) {
    #[cfg(desktop)]
    if let Some(tray) = app.tray_by_id("main") {
        let text = if unread == 0 {
            "RSS Reader".to_string()
        } else {
            format!("RSS Reader — {unread} unread")
        };
        let _ = tray.set_tooltip(Some(&text));
        #[cfg(target_os = "macos")]
        {
            let _ = tray.set_title(Some(&text));
        }
    }

    #[cfg(not(desktop))]
    let _ = (app, unread);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init());

    #[cfg(desktop)]
    let builder = builder.invoke_handler(tauri::generate_handler![
        fetch::fetch_feed,
        save_text_file,
        save_binary_file,
        open_external,
        set_close_to_tray,
        is_main_window_active,
        update_tray_unread,
        complete_startup,
        backups::list_auto_backups,
        backups::read_auto_backup,
        backups::delete_auto_backup,
        store::store_init,
        store::store_list,
        store::store_ids,
        store::store_get,
        store::store_existing_ids,
        store::store_counts,
        store::store_upsert,
        store::store_set_read,
        store::store_set_starred,
        store::store_replace_read_ids,
        store::store_replace_starred_ids,
        store::store_remove_feed,
        store::store_prune,
        store::store_export_all,
        store::store_import_all,
        store::store_export_full_backup,
        store::store_create_auto_backup,
        store::store_restore_begin,
        store::store_restore_feed,
        store::store_restore_commit,
        store::store_restore_abort,
        store::store_restore_auto_backup,
        store::store_clear,
        store::store_read_ids,
        store::store_starred_ids,
        store::store_meta_get,
        store::store_meta_set,
        store::store_stats,
        store::store_compact,
        feed::parse_feed
    ]);

    #[cfg(not(desktop))]
    let builder = builder.invoke_handler(tauri::generate_handler![
        fetch::fetch_feed,
        save_text_file,
        save_binary_file,
        open_external,
        set_close_to_tray,
        is_main_window_active,
        update_tray_unread,
        complete_startup,
        backups::list_auto_backups,
        backups::read_auto_backup,
        backups::delete_auto_backup
    ]);

    #[allow(unused_mut)]
    let mut builder = builder.setup(|app| {
        app.manage(DesktopState {
            close_to_tray: AtomicBool::new(false),
        });

        #[cfg(desktop)]
        {
            // A broken database must not prevent the window from opening: the
            // renderer falls back to the IndexedDB cache when store_init fails.
            // `RSS_READER_APP_DATA_DIR` isolates the desktop smoke test (and
            // portable runs) from the real profile.
            let data_dir = std::env::var_os("RSS_READER_APP_DATA_DIR")
                .map(std::path::PathBuf::from)
                .or_else(|| app.path().app_data_dir().ok());
            match data_dir {
                Some(dir) => {
                    if let Err(err) = std::fs::create_dir_all(&dir) {
                        eprintln!("Could not create the app data folder: {err}");
                    } else {
                        match store::Db::open(&dir.join("rss-reader.sqlite3")) {
                            Ok(db) => {
                                app.manage(db);
                            }
                            Err(err) => {
                                eprintln!("Could not open the article database: {err}");
                            }
                        }
                    }
                }
                None => eprintln!("Could not resolve the app data folder."),
            }

            build_tray(app.handle())?;

            WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("RSS Reader")
                .inner_size(1200.0, 840.0)
                .min_inner_size(900.0, 600.0)
                .center()
                .resizable(true)
                .visible(false)
                // Match the app surface while the WebView is still blank,
                // so opening the window never flashes pure white.
                .background_color(tauri::window::Color(246, 247, 249, 255))
                // Keep timers running while the window is hidden in the tray,
                // so the refresh interval and notifications still work.
                .background_throttling(tauri::utils::config::BackgroundThrottlingPolicy::Disabled)
                .on_navigation(|url| {
                    let host = url.host_str().unwrap_or_default();
                    url.scheme() == "tauri"
                        || host == "tauri.localhost"
                        || host == "localhost"
                        || host == "127.0.0.1"
                })
                .build()?;
        }

        Ok(())
    });

    #[cfg(desktop)]
    {
        builder = builder
            .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
                show_main(app);
            }))
            .plugin(tauri_plugin_autostart::init(
                tauri_plugin_autostart::MacosLauncher::LaunchAgent,
                None,
            ))
            .on_window_event(|window, event| {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    let state = window.app_handle().state::<DesktopState>();
                    if state.close_to_tray.load(Ordering::Relaxed) {
                        api.prevent_close();
                        let _ = window.hide();
                    }
                }
            });
    }

    builder
        .run(tauri::generate_context!())
        .expect("error while running RSS Reader");
}
