# FocusBlock

Block distracting apps and websites during timed focus sessions.

> For quick extension setup, jump [here](https://github.com/ArhamBafna/focus-block#chrome-extension).

## What's Included

- **One-Click Focus Sessions**: Quick, distraction-free sessions
- **Smart Blocking**: Blocking both websites and apps for desktop and browser
- **Customizable Controls**: Manage your block lists, session times, and essential sites
- **Session History**: View and analyze your focus sessions
- **Desktop & Chrome Extension**: Blocks both desktop apps and browser sites
- **Strong, Minimal UI**: Direct session, blocklist and schedule controls

## Tech Stack

- **Desktop**: [Tauri](https://tauri.app/) (Rust backend + React/TypeScript frontend)
- **Backend**: Rust + [Tokio](https://tokio.rs/) async
- **Frontend**: React 19, TypeScript, Vite, Tailwind CSS
- **Chrome Extension**: Manifest V3, React + TypeScript
- **Database**: SQLite (using [rusqlite](https://github.com/rusqlite/rusqlite))
- **IPC**: Cross-platform inter-process communication
- **Build Tools**: Cargo (Rust), npm (Node.js)

## Quickstart

### Quickstart Scripts

We have three main scripts in `scripts/`:

#### 1. One-Time Setup (`scripts/setup.bat`)

Run once from PowerShell (as Administrator) or double-click in File Explorer before your first launch:

```powershell
.\scripts\setup.bat
```

Builds the Chrome native messaging host, writes the host manifest and registry registration, and creates `%ProgramData%\FocusBlock` with restricted permissions.

#### 2. Start App (`scripts/start.bat`)

Start from PowerShell or double-click in File Explorer:

```powershell
.\scripts\start.bat
```

| Argument | Shorthand | Description |
|---|---|---|
| *(none)* | *(default)* | Full system: checks tools, builds extension, starts background `focus-service`, runs desktop app |
| `-DesktopOnly` | `-d` | Background `focus-service` + start desktop UI (no extension build) |
| `-ExtensionOnly` | `-e` | Build Chrome extension to `apps/extension/dist` (no admin required) |
| `-ServiceOnly` | `-s` | Only background `focus-service` (console mode) |

#### 3. Test (`scripts/test.bat`)

Runs tests. Color-coded status (exits `0` = ok, `1` = fail):

```powershell
.\scripts\test.bat
```

| Argument | Shorthand | What does it test? |
|---|---|---|
| *(none)* | *(default)* | Runs all 4 test suites: Rust backend, Chrome extension unit, desktop app UI, Chrome extension E2E |
| `-RustOnly` | `-r` | Only Rust workspace unit tests (`cargo test --workspace`) |
| `-ExtensionOnly` | `-e` | Only Chrome ext unit tests (`apps/extension npm test`) |
| `-DesktopOnly` | `-d` | Only desktop app (React) UI tests (`apps/desktop npm test`) |
| `-E2EOnly` | `-e2e` | Only Chrome extension Playwright E2E suite (`tests/e2e`) |
| `-Headed` | `-v` | Runs Playwright E2E tests in a visible, live Chrome browser window |

---

### Prerequisites

- **Rust**: [Install Rust](https://rustup.rs/) (1.82+)
- **Node.js**: 18+ (npm)
- **For Desktop**: Tauri CLI, WebView2 (Windows) / system webview (macOS/Linux)
- **For Extension**: Chrome/Chromium

### Manual / Low-Level Dev

1. **Run one-time setup** (as Administrator):
   ```powershell
   .\scripts\setup.bat
   ```

2. **Install dependencies**:
   ```powershell
   cd apps/desktop
   npm install
   cd ..\extension
   npm install
   ```

3. **Build Rust backend** (Tauri does it by default, but you can also):
   ```bash
   cargo build --workspace
   ```

4. **Run dev server**:
   ```bash
   cd apps/desktop
   npm run dev
   ```

5. **Build for production**:
   ```bash
   cd apps/desktop
   npm run build
   ```

### Chrome Extension

#### Pre-built Release (Quick way for extension install)

1. Download `focus-blocker-v0.2.0.zip` from [Releases](https://github.com/ArhamBafna/focus-block/releases).
2. Unzip to a folder.
3. Go to Chrome, `chrome://extensions/`.
4. Toggle on **Developer mode** (top right).
5. Click **Load unpacked** button. Choose your unzipped folder.

#### Build from Source

1. **Install deps**:
   ```bash
   cd apps/extension
   npm install
   ```

2. **Watch mode** (rebuilds on file changes):
   ```bash
   npm run dev
   ```

3. **Build for production**:
   ```bash
   npm run build
   ```

4. **Load in Chrome**:
   - Open `chrome://extensions/`
   - Toggle on **Developer mode** (top right)
   - Click **Load unpacked**
   - Choose `apps/extension/dist` folder

5. **Rebuild after changes**:
   ```bash
   npm run build
   ```

## License

[Apache-2.0 License](LICENSE)
