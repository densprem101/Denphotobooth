# Den Collective for Windows and Mac

The app is a window around https://denphotobooth.online. Web deploys show up without rebuilding. It needs internet.

## 1. Install once (Windows 10 or 11)
1. **Node.js LTS**: https://nodejs.org
2. **Visual Studio Build Tools**: https://visualstudio.microsoft.com/visual-cpp-build-tools/ and tick **Desktop development with C++**.
3. **Rust**: https://rustup.rs (keep the default `msvc` toolchain).
4. **WebView2**: usually already there. Check Settings > Apps > Installed apps for "Microsoft Edge WebView2 Runtime". If missing, get the Evergreen Bootstrapper from https://developer.microsoft.com/microsoft-edge/webview2/

Restart the PC, then check: `node -v` and `cargo -V`.

## 2. Build
In the project folder:

    npm install
    npx tauri build

The first build takes several minutes.

- Setup `.exe`: `src-tauri\target\release\bundle\nsis\`
- `.msi`: `src-tauri\target\release\bundle\msi\`
- Program without installer: `src-tauri\target\release\den-collective.exe`

If the MSI step fails with `light.exe`, turn on **VBSCRIPT** in Windows optional features.
The installer is unsigned, so SmartScreen may warn: **More info > Run anyway**.

**No setup on your PC?** Push to GitHub, open **Actions > Windows app > Run workflow**, then download the artifact.

> **Cloudflare warning:** never direct-upload a folder that contains `node_modules` or `src-tauri/target`. Build in a separate copy of the repo. If Pages builds from GitHub, the `src-tauri` source files are publicly readable there (they contain no secrets). Check the next deploy log, because `package.json` is new to this repo.

## 3. Using the booth
- **F11**: fullscreen on/off. **Alt+F4**: quit. **Alt+Home**: back to the home page.
- To start in a normal window, set `"fullscreen": false` in `src-tauri/tauri.conf.json`. `"decorations": false` removes the title bar in windowed mode too.
- **Camera**: allowed automatically. If it stays black: Windows Settings > Privacy & security > Camera > allow desktop apps.
- **Downloads**: saved silently to your **Downloads** folder.
- **Console**: the app opens on sign-in, then the operator console. The website home page is never shown.
- **Sign-in**: use email and password. Google blocks its sign-in inside embedded app windows. Google-account users: sign in once in Edge, choose **Set password** in the menu, then use that in the app.

## 4. Start with Windows (optional)
Press Win+R, type `shell:startup`, and copy the **Den Collective** shortcut into that folder. For unattended booths, use a separate Windows account with auto sign-in. This app alone does not lock Windows: use Assigned Access or similar if guests must not reach the desktop.

## 5. Printing
Set the booth printer: Settings > Bluetooth & devices > Printers, turn off "Let Windows manage my default printer", then **Set as default**. Set its paper size in Printing preferences. The app's Print button opens the print dialog.

**Silent printing** is not part of this app. Use an Edge shortcut instead:

    "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" --app=https://denphotobooth.online --start-fullscreen --kiosk-printing

Close all Edge windows first, or the flags are ignored. Test one print before the event.

## Tauri .exe or Edge/Chrome?
| | Tauri app | Edge app shortcut | Edge `--kiosk` |
|---|---|---|---|
| Build needed | yes | no | no |
| Silent print | no | with `--kiosk-printing` | with `--kiosk-printing` |
| Keeps sign-in and local photos | yes | yes | **no** (InPrivate) |
| Google sign-in | no | yes | yes, lost on close |

On a borrowed PC, use the app shortcut above. Full kiosk command: `msedge.exe --kiosk https://denphotobooth.online --edge-kiosk-type=fullscreen`. It runs InPrivate, so the local Photo Archive and custom templates are erased when it closes.

## macOS (.dmg and .app)
Easiest: **Actions > Windows app > Run workflow**, then download `den-collective-mac` (works on Apple Silicon and Intel).

On a Mac (macOS 11 or later): run `xcode-select --install`, install Node.js LTS and https://rustup.rs, then:

    rustup target add aarch64-apple-darwin x86_64-apple-darwin
    npm install
    npx tauri icon icon-512.png
    npx tauri build --target universal-apple-darwin

Output: `src-tauri/target/universal-apple-darwin/release/bundle/dmg/` and `.../bundle/macos/`.

- The app is not notarised. First launch: try to open it, then **System Settings > Privacy & Security > Open Anyway**.
- Allow Camera and Microphone when asked.
- Fullscreen: **Control+Command+F**. Quit: **Command+Q**.
- Printing opens the macOS dialog on the default printer. There is no silent printing.
