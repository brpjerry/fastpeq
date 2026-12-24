# fastpeq

A fast, clean, High-DPI-friendly preset manager for [Equalizer APO](https://equalizerapo.com/)
— a lightweight alternative to PEACE.

![fastpeq main view](assets/main-view.png)

## Why

PEACE is the de-facto Equalizer APO GUI, but it's slow, **restarts its engine on
every preset switch**, clutters APO's config folder, and scales poorly on
High-DPI displays. The one modern alternative, Mega Switcher, has been
unmaintained since 2022.

fastpeq leans on a fact PEACE ignores: **Equalizer APO watches `config.txt` and
live-reloads it**. So switching a preset is just an atomic file write — instant,
no restart, no process churn.

## Features

- **Instant preset switching** — an atomic `config.txt` write; no engine restart, no process churn.
- **Parametric band editor** — add / remove / enable bands, edit type and Fc / Gain / Q inline.
  Supports `PK`, `LS`, `HS`, `LSC`, `HSC`, `LP`, `HP`, `LPQ`, `HPQ`, `BP`, `NO`, `AP`;
  `LSC` / `HSC` take either a Q or a slope in dB per octave (`LSC 12 dB …`), and an `LS` / `HS`
  keeps a Q it comes with (Equalizer APO then reads its Fc as a corner frequency).
  A configurable **gain limit** (±12 dB by default, *Settings → Filter gain limit*) keeps a single
  band's gain in range as you edit it; presets you already have keep the gain they were saved
  with until you touch that band's gain.
- **Live response curve** — a client-side RBJ-biquad magnitude plot that updates as you type.
- **Expanded curve editor** — a full-window graph with draggable band handles (drag to set
  frequency & gain, scroll to change Q), a filter-shape overlay, per-channel (L / R) editing,
  **undo / redo** (`Ctrl+Z` / `Ctrl+Y`), and **A/B compare** against the last-saved version.
- **Target curves & compensation** — import a reference target (REW/CSV text), overlay it, and
  view the response as deviation from it, with a live FR-to-target dB gap at the cursor and
  per-preset **offset / align-at-frequency** controls.
- **Measurement overlay** — import a REW measurement per preset to see the corrected response.
- **Preamp, balance & tone** — a preamp with an optional **Auto** mode that keeps the EQ from
  clipping, channel balance, global bass / mid / treble tone controls (with polarity invert and
  L / R swap), and a sine tone generator.
- **Preset organisation** — search, device-type filter, and per-preset category icons.
- **Sub-presets** — keep one tuning per set of ear pads or IEM tips inside a preset:
  **+ New Pads** / **+ New Tips** copies the selected preset — unsaved editor edits included, so
  a tuning made for new pads lands in the new variant — and the preset's list entry gains a caret
  that expands its variants ("Default pads", "Dekoni pads", …, each with rename and delete).
  Clicking the preset or pressing its hotkey loads whichever variant was last picked. A Settings
  switch hides the feature.
- **Configurable global hotkeys** — bind any number of `Ctrl+Alt` / `Ctrl+Shift` keys to switch
  presets or audio outputs, toggle bypass, or nudge / reset the tone controls, working anywhere
  in Windows. If Windows recreates an audio endpoint, pressing its hotkey recovers and saves
  the association by device name (including case, spacing, and instance-number changes).
  Ambiguous or missing matches leave the saved association unchanged.
- **Hardware EQ offload** — send a preset's first bands to a supported DAC/amp that runs
  parametric EQ in hardware (currently the **Moondrop DHA15**, **Tanchjim Space Pro** and
  **FiiO KA17**); overflow bands stay in Equalizer APO. The hardware EQ persists in the device
  and keeps working even when fastpeq is closed.
- **Start with Windows** — an optional startup entry (Task Manager's *Startup apps*) that
  brings fastpeq up minimized to the tray at login, so your preset is in place before you
  play anything.
- **System tray**, single-instance, first-run backup of your config.
- **PEACE import** — bring your existing `.peace` presets across, keeping each band's filter
  type (shelves, passes, notches) and whether it was switched off.

![fastpeq curve editor](assets/curve-editor.png)

## Installation

1. Install [Equalizer APO](https://sourceforge.net/projects/equalizerapo/) (the audio engine
   fastpeq drives) and reboot if prompted.
2. Download the latest installer from the [**Releases**](https://github.com/brpjerry/fastpeq/releases)
   page:
   - `fastpeq_<version>_x64-setup.exe` — NSIS installer (recommended), or
   - `fastpeq_<version>_x64_en-US.msi` — MSI installer.
3. Run it and launch fastpeq. It auto-detects APO; on first run it backs up your existing
   `config.txt` before taking over preset switching.

> Windows 10/11, x64. fastpeq edits only the `Preamp:`/`Filter:` lines it manages and preserves
> everything else in your config verbatim. A preset with separate parts for different devices or
> conditions (several `Device:` lines, `Stage:`, `If:`) can be applied but not edited. Use it with
> **APO Only** and flat tone controls: hardware offload ignores the conditions, and the tone
> controls go at the end of the config, where other conditions may apply.

## Building from source

Requires the **Rust toolchain (MSVC)** and **Node.js** (`^22.18`, `^24.11` or `>=26`, for
[Vite+](https://viteplus.dev)). The frontend toolchain — Vite, Vitest, Oxlint and
Oxfmt — comes from the `vite-plus` dev dependency, so no global install is needed;
run its CLI as `npx vp …`.

```sh
# Core library only (fast; no frontend needed) — the default workspace member.
cargo test                      # parse/serialize + store/writer/manager suites
cargo test -- --ignored         # also the live APO-detection smoke test

# Full app
npm install
npm run tauri dev               # run fastpeq with hot-reload
npm run tauri build             # produce the NSIS + MSI installers

# Frontend checks
npm run check                   # vp check (format, lint, types) + svelte-check
npm test                        # unit/component tests (vp test)
npx vp fmt                      # apply formatting
```

### Accepted npm advisories

Five packages have `npm audit` advisories that no in-range update fixes yet
and that we accept. All of them are dev tooling only. The installers embed only
the Vite build in `dist/`, and none of these packages ends up in it. We treat
their Dependabot alerts as tolerable risk. Revisit an entry when
`npm ls minimatch glob css-what parse5 domutils` no longer shows the affected
version. `npm audit` also lists the packages that depend on these five; they
have no advisories of their own.

- **`minimatch` 10.2.6**: two advisories.
  - Before 11.0.1, a crafted glob pattern can blow up preprocessing time
    ([GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249)).
  - Before 11.0.8, `minimatch.escape()` can return a pattern that matches more
    or less than the literal input
    ([GHSA-c859-jr93-m5j4](https://github.com/advisories/GHSA-c859-jr93-m5j4)).

  It comes in through the E2E stack: `mocha` and the `glob` 13 it depends on
  (from `@wdio/mocha-framework`), and `readdir-glob` (from `webdriverio` →
  `archiver`). The only patterns any of them see are our own:
  the `specs` glob in `e2e/wdio.conf.js`. webdriverio uses archiver only to zip
  browser extensions with `append()`, so readdir-glob never runs. Nothing in
  this chain calls `escape()`: mocha calls `minimatch()` directly, readdir-glob
  doesn't use it, and glob 13 only re-exports it.
  Don't add an `overrides` entry to force minimatch 11. glob 13's entry point
  is a bundle with its own copy of minimatch inlined, so an override would hide
  the alert but leave the code in place. mocha and readdir-glob also both
  declare `^10`.
- **`glob` 13.0.7**: one advisory. From 13.0.5 and before 14.0.6, `ignore`
  patterns skip the brace-expansion limit that normal patterns get
  ([GHSA-qxr8-q827-836c](https://github.com/advisories/GHSA-qxr8-q827-836c)).

  It comes in through `mocha` (from `@wdio/mocha-framework`), whose CLI file
  lookup (`lib/cli/lookup-files.js`) calls `glob.sync()` with no `ignore`
  option. wdio hands mocha the spec files with `mocha.addFile()`, so that lookup
  does not even run. mocha 12.0.3 is the latest release and declares `glob`
  `^13`. The `glob` 14.0.7 that `@wdio/config` uses has the fix.
- **`css-what` 6.2.2**: three advisories, all fixed in 8.1.0.
  - Parsing a selector and writing it back with `stringify()` can let CSS out of
    the selector
    ([GHSA-4x64-245j-54h4](https://github.com/advisories/GHSA-4x64-245j-54h4)).
  - A selector nested thousands of levels deep overflows the stack in `parse()`
    ([GHSA-2xp8-p559-r942](https://github.com/advisories/GHSA-2xp8-p559-r942))
    and in `stringify()`
    ([GHSA-9j36-46c5-8qff](https://github.com/advisories/GHSA-9j36-46c5-8qff)).

  It comes in through the E2E stack: `cheerio-select` and the `css-select` 5 it
  depends on (from `webdriverio` → `cheerio`), which both declare `^6.1.0`.
  webdriverio loads cheerio only in `getHTML()`, which our specs don't call, and
  passes it selectors of its own. Neither package calls `stringify()`.
- **`parse5` 7.3.0**: one advisory. Before 8.1.1, two consecutive low
  surrogates in the parsed HTML make the parser throw, which can crash the
  process
  ([GHSA-wp8c-jm64-5g84](https://github.com/advisories/GHSA-wp8c-jm64-5g84)).

  It comes in through `webdriverio` → `cheerio` 1.2.0, the latest release, which
  needs parse5 7, and so do the two parse5 adapters it uses. Only `getHTML()`
  loads cheerio (see `css-what`), and it would parse nothing but our own app's
  page. This entry can go once cheerio moves to parse5 8.1.1 or newer.
- **`domutils` 3.2.2**: six advisories, all fixed in 4.1.0.
  - Deeply nested or very wide documents take quadratic time in
    `removeSubsets()`
    ([GHSA-42h4-gpjh-8xhf](https://github.com/advisories/GHSA-42h4-gpjh-8xhf)),
    in `find()` and `findAll()`
    ([GHSA-qx47-vpjg-465w](https://github.com/advisories/GHSA-qx47-vpjg-465w))
    and when comparing node positions
    ([GHSA-pvqx-4ghw-x6gp](https://github.com/advisories/GHSA-pvqx-4ghw-x6gp)).
  - Deeply nested documents overflow the stack during text extraction
    ([GHSA-f3vc-4w2g-4762](https://github.com/advisories/GHSA-f3vc-4w2g-4762))
    and in `findOne()`, `existsOne()` and `getElementById()`
    ([GHSA-5pwf-qwq7-cwxj](https://github.com/advisories/GHSA-5pwf-qwq7-cwxj)).
  - Nested feed items multiply the media objects `getFeed()` returns
    ([GHSA-67qx-9g9r-35qr](https://github.com/advisories/GHSA-67qx-9g9r-35qr)).

  It comes in through `webdriverio` → `cheerio` and three packages cheerio
  depends on (`cheerio-select`, `css-select` 5 and `htmlparser2` 10), which all
  declare `^3`. As with `parse5`, nothing loads it because our specs don't call
  `getHTML()`. This entry can go once cheerio and those packages move to
  domutils 4.1.0 or newer.

## Releasing

Update the application version with the repository helper, which keeps the
frontend, Tauri, and Rust manifest and lockfile records in sync:

```sh
npm run bump-version -- 0.9.0
```

AI assistants: use this command for every version bump rather than editing
individual manifest or lockfile version fields.

Before you tag a release, run the end-to-end tests on the commit you are about to
tag and wait for them to pass: **Actions → E2E → Run workflow** on `main`, or

```sh
gh workflow run e2e.yml --ref main
```

They drive the real app and take several minutes, so they only run when started
by hand. Neither CI nor the release workflow runs them or checks that they ran.
See [`e2e/README.md`](e2e/README.md).

The release workflow does check the installers before it creates the draft: it
installs the MSI and the setup program on a clean Windows machine, upgrades the
latest published release with them, and removes them again. If any of that fails,
there is no draft. The check is
[`scripts/check-installers.ps1`](scripts/check-installers.ps1).

### Vendored WiX template

`src-tauri/main.wxs` is a copy of tauri-bundler's stock MSI template with one
deliberate change: the Start Menu shortcut no longer carries an explicit
`Icon="ProductIcon"`.

WiX stages a referenced `<Icon>` into `C:\Windows\Installer\{ProductCode}\`, and
the MSI's ProductCode is regenerated for every release. Because a taskbar pin
copies the shortcut's `IconLocation` verbatim at pin time, the next release's
major upgrade deleted that folder and left the pin pointing at a file that no
longer existed — the icon turned into a blank page until the user unpinned and
repinned. Without the attribute, the shell resolves the icon from
`fastpeq.exe` at its stable `INSTALLDIR` path instead, which is what the desktop
shortcut and the NSIS installer already did. The Add/Remove Programs icon is
unaffected; it comes from `ARPPRODUCTICON`.

When bumping Tauri, re-download the stock template for the new bundler version
and re-apply that one change instead of hand-merging — see the header comment in
the file.

## Design

A hard split between a UI-agnostic Rust core and a thin Tauri + Svelte shell.

| Component | Role |
|-----------|------|
| `crates/fastpeq-core` | Detect APO, parse/edit/serialize configs, preset store, atomic writes, hardware/software split + biquad math (`offload`) |
| `crates/fastpeq-hw` | Hardware-EQ device drivers (USB HID) + `fastpeq-hw-cli`, a driver-development CLI that drives the same surface without the GUI |
| `crates/win32-bindgen` | Dev tooling: generates the shell's checked-in Win32 bindings (`src-tauri/src/win32.rs`) with `windows-bindgen` and tests that they're current. To add an API, list it in `bindings.txt` and run `FASTPEQ_BLESS_BINDINGS=1 cargo test -p fastpeq-win32-bindgen` |
| `src-tauri` | Tauri 2 commands, system tray, configurable global hotkeys, single-instance, Windows startup entry |
| `src/` | Svelte + TS UI: preset list, band editor, response curve, curve editor |

The core models an APO configuration as an ordered list of lines. It only understands `Preamp:`
and `Filter:` lines; everything else (`Include:`, `Device:`, `GraphicEQ:`, `Convolution:`,
comments) is preserved **verbatim**, and on the channel it was written for, so edits never mangle
a user's config. The editor writes those lines ahead of the bands, so it opens a config with
several `Device:`, `Stage:` or `If:` parts as read-only instead of moving its bands into another
part. The correctness guarantee is a lossless model round-trip:

```
parse(serialize(config)) == config
```

Unrecognised types or variants that can't be reproduced faithfully (e.g. `LS 6dB`) are kept as
raw lines rather than coerced.

### Hardware EQ offload

Some DACs/amps can run parametric EQ on-chip. fastpeq can route a preset's EQ between Equalizer APO
and such a device. Under **Settings → Hardware EQ offload** a single control (adjustable with
nothing connected) picks the routing; offload **follows your active output device** and engages only
while the current default output is a supported device — switch to a different output and nothing is
offloaded:

- **APO Only** — offload off; every band stays in Equalizer APO.
- **First X** — the first X bands (X = the device's budget) go to hardware, the rest to APO.
- **Biggest effect** — the X bands that alter the response most (largest area under the bell/shelf).
- **Min. APO preamp** — the boosts, so Equalizer APO's preamp stays near 0 and the device's pregain
  handles the headroom (forces the editor's **Auto Preamp** on so the APO bands can't clip).
- **Hardware Only** — run everything on the device where it fits (selection tuning in progress).

The band editor marks each offloaded band with a **HW** chip, so you can see exactly which bands
the device is running versus Equalizer APO. While offload is on, the preamp control splits into two
sliders — **APO** (the software remainder) and **Device** (the hardware pregain) — so each gain
stage can be set independently (Auto sizes both to avoid clipping). Devices whose pregain isn't
host-adjustable (the DHA15 computes its own headroom from the written bands; its pregain register
ignores writes) show only the APO slider.

The split logic and the device biquad math are pure and live in `fastpeq_core::offload`; the
USB/HID I/O lives in its own crate (`crates/fastpeq-hw`), mirroring how Windows output-device
switching is isolated in `audio.rs`. Each device family is a self-contained *driver*, so adding
hardware means adding a driver and registering it. A dedicated worker thread **rate-limits** and
coalesces updates, since devices can't be rewritten as fast as APO's file reload; live edits go to
volatile RAM and an applied preset is committed to the device's flash.

The crate ships **`fastpeq-hw-cli`** (`cargo run -p fastpeq-hw -- help`), which drives every
entry point the app uses — device detection, output-name matching, capability profiles,
push/pull/version, and the rate-limited worker session — plus raw HID enumeration and report I/O
for bringing up devices that don't have a driver yet. If a new device works through the CLI, it
works in fastpeq.

> Supported devices: **Moondrop DHA15** (`fastpeq-hw/src/moondrop.rs`), **Tanchjim Space Pro**
> (`fastpeq-hw/src/walkplay.rs` — the Walkplay-platform protocol, scheme No16, 10 bands ±10 dB), and
> **FiiO KA17** (`fastpeq-hw/src/fiio.rs` — FiiO's parameter protocol, 10 bands ±12 dB in the USER1–3
> preset slots). All protocols are community **reverse-engineered** (no official spec). Set
> `FASTPEQ_HW_DRYRUN=1` (or pass `--dry-run` to the CLI) to log device packets without sending them.
> Each driver is validated against real hardware by ignored tests: `cargo test -p fastpeq-hw --
> --ignored dha15` / `-- --ignored space_pro` / `-- --ignored ka17` (writes to RAM only).

## Roadmap

1. **Core** ✅ — model, parser, serializer, round-trip tests, APO detection.
2. **Switch MVP** ✅ — atomic `config.txt` writer, preset store, tray switching, bypass hotkey,
   single-instance, first-run config backup.
3. **Editor** ✅ — parametric band CRUD, preamp/balance, live response curve.
4. **Curve editor & presets** ✅ — expanded graph with draggable handles, target curves &
   compensation, REW measurement overlay, tone generator, PEACE import.
5. **Tooling & hotkeys** ✅ — editor undo/redo, A/B compare, auto-preamp, target offset/align,
   and a configurable global-hotkeys page.
6. **Polish** *(next)* — autostart ✅, an audio-output-device hotkey action ✅, richer target tooling.
