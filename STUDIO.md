# Den Studio (Operator Portal) at /studio

`https://denphotobooth.online/studio` is the operator side of Den Collective. It is the same app and the same Cloudflare Pages / Workers / D1 / R2 backend and Google sign-in. Nothing in `_worker.js` or `_routes.json` changed.

## How /studio is served
- `studio/index.html` is a static file, so Cloudflare Pages serves `/studio` directly (the Worker is not involved, `_routes.json` stays as is).
- It marks the session as Studio and loads the booth app in place. The address stays `/studio`, which keeps the PWA scope `/studio`.
- Studio mode is on when ANY of these is true: the path is `/studio`, the address has `?app=studio`, or the Tauri desktop shell is running (`window.__TAURI_INTERNALS__` / `window.__TAURI__`) with the Studio flag.
- In Studio mode the consumer Home page, "Step into the booth" and the top navigation pills are never shown. Signed out: full-screen Operator Sign-In. Signed in: the full-screen Settings / Operator Console.
- Top-left: your avatar, name and email. Tap it for **Account & Billing** (profile, Den+ status and payment method, Log out). Log out returns to the sign-in gate.

## Studio PWA
`manifest-studio.webmanifest` (start_url `/studio?app=studio`, scope `/studio`). Install from the browser menu on /studio.

## Android APK
Use PWABuilder (https://www.pwabuilder.com) or WebIntoApp with:
- URL: `https://denphotobooth.online/studio?app=studio`
- Manifest: `https://denphotobooth.online/manifest-studio.webmanifest`
- Package id suggestion: `online.denphotobooth.studio`
Google sign-in works in the APK (Chrome Custom Tab / TWA). In a plain WebView, Google may refuse; use email + password there.

## Windows / macOS (Tauri v2)
The consumer app config (`src-tauri/tauri.conf.json`) is untouched. The Studio build uses the extra config `src-tauri/tauri.studio.conf.json` and opens `https://denphotobooth.online/studio?app=studio`:

    npm install
    set DEN_HOME=https://denphotobooth.online/studio?app=studio        (Windows cmd)
    $env:DEN_HOME="https://denphotobooth.online/studio?app=studio"     (PowerShell)
    export DEN_HOME="https://denphotobooth.online/studio?app=studio"   (macOS / Linux)
    npm run tauri:studio

`DEN_HOME` makes the "go back" fallback return to /studio instead of the consumer site. Google refuses to sign in inside embedded desktop windows, so in the desktop Studio app operators sign in with email + password (set a password once from the website menu).

## Every app build opens /studio (v693)
- PWA: `manifest.json` and `manifest-studio.webmanifest` both start at `/studio?app=studio` (name "Den Studio").
- Windows: `src-tauri/tauri.conf.json` opens `https://denphotobooth.online/studio?app=studio`; `main.rs` defaults `DEN_HOME` to the same, and the GitHub workflow sets it.
- Android: build with PWABuilder / WebIntoApp using URL `https://denphotobooth.online/studio?app=studio`. Upload the finished file as `den-studio.apk` in the repo root (served at `https://denphotobooth.online/den-studio.apk`, also via the /android page).
- Windows installer: upload `den-studio-setup.exe` (from the workflow artifact, `bundle/nsis`) to the GitHub repo folder the repo root so it is served at `https://denphotobooth.online/den-studio-setup.exe`.
- The footer "Download App" box links to those two addresses and tells the visitor if a file is not uploaded yet.
