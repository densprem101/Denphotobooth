// Den Collective: a Windows and macOS shell around the live site. The web app itself is not bundled.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{thread, time::Duration};
use tauri::{Manager, Url, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_dialog::DialogExt;

// The Studio build sets DEN_HOME=https://denphotobooth.online/studio?app=studio at build time (see STUDIO.md); the default is now the Studio too, so every build opens /studio.
const HOME: &str = match option_env!("DEN_HOME") { Some(h) => h, None => "https://denphotobooth.online/studio" };
const APP_HOSTS: [&str; 2] = ["denphotobooth.online", "www.denphotobooth.online"];
const SIGN_IN_HOSTS: [&str; 2] = ["accounts.google.com", "accounts.youtube.com"];

fn host_in(url: &Url, list: &[&str]) -> bool {
    url.scheme() == "https" && url.host_str().is_some_and(|h| list.contains(&h))
}

fn go_home(window: &WebviewWindow) {
    if let Ok(url) = Url::parse(HOME) {
        let _ = window.navigate(url);
    }
}

fn toggle_fullscreen(window: &WebviewWindow) {
    let full = window.is_fullscreen().unwrap_or(false);
    let _ = window.set_fullscreen(!full);
}

/// "photo.png" -> "photo (2).png" when the file is already there.
#[cfg(target_os = "macos")]
fn free_path(path: std::path::PathBuf) -> std::path::PathBuf {
    let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("den").to_string();
    let ext = path.extension().and_then(|s| s.to_str()).unwrap_or("").to_string();
    let mut next = path.clone();
    let mut n = 2;
    while next.exists() {
        next = path.with_file_name(format!("{stem} ({n}).{ext}"));
        n += 1;
    }
    next
}

fn main() {
    tauri::Builder::default()
        // A second launch focuses the running booth instead of fighting it for the camera.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let config = app
                .config()
                .app
                .windows
                .iter()
                .find(|w| w.label == "main")
                .cloned()
                .ok_or("window \"main\" is missing from tauri.conf.json")?;
            let handle = app.handle().clone();

            let builder = WebviewWindowBuilder::from_config(app.handle(), &config)?
                // Tells the site to open the operator console instead of the website home page.
                .initialization_script("window.__DEN_DESKTOP__ = true;")
                .on_navigation(move |url| {
                    if matches!(url.scheme(), "about" | "blob" | "data") || host_in(url, &APP_HOSTS) {
                        return true;
                    }
                    if !host_in(url, &SIGN_IN_HOSTS) {
                        return false; // a kiosk never wanders off to other sites
                    }
                    let app = handle.clone();
                    if url.path().contains("/oauth/error") {
                        // Google refused this embedded window: go back and say what to do instead.
                        thread::spawn(move || {
                            if let Some(w) = app.get_webview_window("main") {
                                go_home(&w);
                            }
                            app.dialog()
                                .message("Google does not allow sign-in inside this app.\n\nSign in with your email and password. If you normally use Google, first open denphotobooth.online in Edge, sign in, and choose \"Set password\" in the menu.")
                                .title("Den Collective")
                                .show(|_| {});
                        });
                        return false;
                    }
                    // Touch screens have no Back button: leave a stuck sign-in page after 3 minutes.
                    thread::spawn(move || {
                        thread::sleep(Duration::from_secs(180));
                        if let Some(w) = app.get_webview_window("main") {
                            if w.url().is_ok_and(|u| host_in(&u, &SIGN_IN_HOSTS)) {
                                go_home(&w);
                            }
                        }
                    });
                    true
                });

            // macOS only saves web downloads when the app handles them. Windows is handled below.
            #[cfg(target_os = "macos")]
            let builder = {
                let h = app.handle().clone();
                builder.on_download(move |_webview, event| {
                    if let tauri::webview::DownloadEvent::Requested { destination, .. } = event {
                        if let Ok(dir) = h.path().download_dir() {
                            let name = destination.file_name().map(|n| n.to_owned());
                            *destination = free_path(dir.join(name.unwrap_or_else(|| "den-download".into())));
                        }
                    }
                    true
                })
            };
            let window = builder.build()?;

            #[cfg(windows)]
            webview2::configure(&window)?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("Den Collective could not start");
}

#[cfg(windows)]
mod webview2 {
    use super::*;
    use webview2_com::Microsoft::Web::WebView2::Win32::*;
    use webview2_com::*;
    use windows::core::{Interface, PWSTR};

    fn ours(uri: &str) -> bool {
        Url::parse(uri).is_ok_and(|u| host_in(&u, &APP_HOSTS))
    }

    pub fn configure(window: &WebviewWindow) -> tauri::Result<()> {
        let win = window.clone();
        window.with_webview(move |webview| {
            if let Err(e) = unsafe { apply(webview.controller(), win) } {
                eprintln!("WebView2 setup failed: {e}");
            }
        })
    }

    unsafe fn apply(
        controller: ICoreWebView2Controller,
        window: WebviewWindow,
    ) -> windows::core::Result<()> {
        let core = controller.CoreWebView2()?;
        let mut token = 0i64;

        // Kiosk: no context menu, dev tools, status bar, browser zoom, browser hotkeys, autofill or swipe-back.
        // Touch events still reach the page, so its own pinch-to-zoom keeps working.
        let s = core.Settings()?;
        s.SetAreDefaultContextMenusEnabled(false)?;
        s.SetAreDevToolsEnabled(false)?;
        s.SetIsStatusBarEnabled(false)?;
        s.SetIsZoomControlEnabled(false)?;
        s.cast::<ICoreWebView2Settings3>()?.SetAreBrowserAcceleratorKeysEnabled(false)?;
        let s4 = s.cast::<ICoreWebView2Settings4>()?;
        s4.SetIsGeneralAutofillEnabled(false)?;
        s4.SetIsPasswordAutosaveEnabled(false)?;
        s.cast::<ICoreWebView2Settings5>()?.SetIsPinchZoomEnabled(false)?;
        s.cast::<ICoreWebView2Settings6>()?.SetIsSwipeNavigationEnabled(false)?;

        // Camera, microphone (long-distance booth) and multi-file downloads (flipbook): allowed for our site only.
        core.add_PermissionRequested(
            &PermissionRequestedEventHandler::create(Box::new(|_, args| {
                let Some(args) = args else { return Ok(()) };
                let mut uri = PWSTR::null();
                args.Uri(&mut uri)?;
                let uri = take_pwstr(uri);
                let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
                args.PermissionKind(&mut kind)?;
                if ours(&uri)
                    && [
                        COREWEBVIEW2_PERMISSION_KIND_CAMERA,
                        COREWEBVIEW2_PERMISSION_KIND_MICROPHONE,
                        COREWEBVIEW2_PERMISSION_KIND_MULTIPLE_AUTOMATIC_DOWNLOADS,
                    ]
                    .contains(&kind)
                {
                    args.SetState(COREWEBVIEW2_PERMISSION_STATE_ALLOW)?;
                }
                Ok(())
            })),
            &mut token,
        )?;

        // Save straight to the Downloads folder, without the browser's download popup.
        core.cast::<ICoreWebView2_4>()?.add_DownloadStarting(
            &DownloadStartingEventHandler::create(Box::new(|_, args| {
                if let Some(args) = args {
                    args.SetHandled(true)?;
                }
                Ok(())
            })),
            &mut token,
        )?;

        // No popup windows. A popup to our own site opens in the booth window.
        core.add_NewWindowRequested(
            &NewWindowRequestedEventHandler::create(Box::new(|sender, args| {
                let Some(args) = args else { return Ok(()) };
                args.SetHandled(true)?;
                let mut uri = PWSTR::null();
                args.Uri(&mut uri)?;
                let uri = take_pwstr(uri);
                if let (Some(core), true) = (sender, ours(&uri)) {
                    core.Navigate(&windows::core::HSTRING::from(uri))?;
                }
                Ok(())
            })),
            &mut token,
        )?;

        // No network at boot (common for kiosks): try again every 5 seconds.
        let retry = window.clone();
        core.add_NavigationCompleted(
            &NavigationCompletedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let mut ok = Default::default();
                args.IsSuccess(&mut ok)?;
                let mut status = COREWEBVIEW2_WEB_ERROR_STATUS::default();
                args.WebErrorStatus(&mut status)?;
                if !ok.as_bool() && status != COREWEBVIEW2_WEB_ERROR_STATUS_OPERATION_CANCELED {
                    let w = retry.clone();
                    thread::spawn(move || {
                        thread::sleep(Duration::from_secs(5));
                        go_home(&w);
                    });
                }
                Ok(())
            })),
            &mut token,
        )?;

        // F11 = fullscreen on/off. Alt+Home = back to the booth home page.
        controller.add_AcceleratorKeyPressed(
            &AcceleratorKeyPressedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let mut kind = COREWEBVIEW2_KEY_EVENT_KIND::default();
                args.KeyEventKind(&mut kind)?;
                let mut key = 0u32;
                args.VirtualKey(&mut key)?;
                let mut status = COREWEBVIEW2_PHYSICAL_KEY_STATUS::default();
                args.PhysicalKeyStatus(&mut status)?;
                let f11 = key == 0x7A && kind == COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN;
                let home = key == 0x24 && kind == COREWEBVIEW2_KEY_EVENT_KIND_SYSTEM_KEY_DOWN;
                if (f11 || home) && !status.WasKeyDown.as_bool() {
                    args.SetHandled(true)?;
                    let w = window.clone();
                    thread::spawn(move || if f11 { toggle_fullscreen(&w) } else { go_home(&w) });
                }
                Ok(())
            })),
            &mut token,
        )?;

        Ok(())
    }
}
