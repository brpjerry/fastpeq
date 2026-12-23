# End-to-end smokes (WebdriverIO + tauri-driver)

Layer 2 of the [test plan](../docs/TEST_PLAN.md): drive the **real built app** —
real Svelte UI ↔ real Rust backend ↔ real `config.txt` writes — over WebDriver.
Heavier and flakier than the unit suite, so it's a small set of critical-path
smokes, run by hand before each release rather than on every push.

## How it stays hermetic

The app honors `FASTPEQ_TEST_DATA_DIR`: when set, that directory becomes both the
app-data dir **and** the (fake) Equalizer APO config dir, so a run reads/writes
only its own throwaway `config.txt` and preset library — never the machine's real
APO install. The harness seeds that dir (`helpers/seed.js`) with a few presets +
categories before launch, and asserts against the `config.txt` the backend writes.

The WebView2 profile is isolated too: the harness sets `WEBVIEW2_USER_DATA_FOLDER`
into the throwaway dir. In practice msedgedriver already hands the driven app a
scoped temp profile, but that's an implementation detail — the test binary shares
the installed app's bundle identifier, so its *default* profile (and localStorage:
UI prefs, per-preset view state) is the user's real one. The override pins the
isolation down rather than relying on driver behavior; don't remove it.

**Close the installed fastpeq before running.** It usually sits in the tray; the
single-instance plugin makes the test binary exit immediately, and every spec
fails with `session not created: Chrome instance exited`.

## Layout

- `wdio.conf.js` — boots `tauri-driver`, points it at the debug build, injects the
  test data dir, seeds the library.
- `helpers/seed.js` — seeds the data dir; reads back `config.txt`.
- `helpers/driver.js` — downloads the `msedgedriver` that matches the installed
  WebView2 runtime, and lets it reach the app on GitHub's runners.
- `specs/smoke.e2e.js` — launch, apply, bypass round-trip, create, device filter,
  sub-presets (create a pad variant, pick one from the row's dropdown).

## Running locally (Windows)

1. **tauri-driver**: `cargo install tauri-driver`
2. **Build the app**: `npx tauri build --debug --no-bundle`. This must be a
   `tauri build` (it runs `npm run build` then embeds `dist/` into the debug
   binary). A plain `cargo build` produces a debug binary that loads the frontend
   from the dev server (`devUrl`, localhost:1420) instead, so the app shows
   `ERR_CONNECTION_REFUSED` and every spec fails to find the UI.
3. **Run**: `npm run e2e`. It first puts the `msedgedriver` that matches the
   installed WebView2 runtime into `e2e/drivers/`, and downloads a new one when
   the runtime has moved to another major version. The runtime is separate from
   the Edge browser and can be a version apart. To use a driver of your own,
   point `MSEDGEDRIVER` at it.

Run it from a normal terminal, not as administrator. In an elevated app WebView2
ignores the setting `msedgedriver` uses to reach it, and every spec fails with
`DevToolsActivePort file doesn't exist`.

## CI

`.github/workflows/e2e.yml` runs the whole thing on `windows-latest`, only when
started by hand (Actions tab → E2E → Run workflow). Run it on `main` before each
release and tag only when it passes; see "Releasing" in the main README. It is
not scheduled and doesn't run on push or PR, because it is slower than the unit
suite and depends on the WebView2 version of the runner image.
