# Persistence catalog

Every piece of state fastpeq persists, where it lives, who writes it, and the
rules it follows. Current as of v0.11.2.

## Principles

- **Real files over WebView storage.** WebView2's localStorage sits in a
  browser profile shared by the installed app and any debug build, and an
  unclean shutdown can silently discard it — real hotkey bindings were lost
  that way once. Everything the user would miss now lives in backend-owned
  files; localStorage survives only as a one-time migration source and a
  secondary backup copy.
- **Every write is atomic.** All files go through
  `write_config_atomic` / `write_text_atomic`
  ([writer.rs](../crates/fastpeq-core/src/apo/writer.rs)): a uniquely-named
  sibling temp file, then a rename over the target. This matters doubly for
  the live `config.txt`, which Equalizer APO hot-reloads the instant it
  changes — a half-written file would be read mid-save. The temp file is also
  flushed to disk before the rename, so a power loss can't leave a damaged
  file — except by the `_live` variants, for the two files rewritten many times
  a second while a control is dragged: `config.txt` and `.tone.json`.
- **Never seed-overwrite unreadable data.** When a store's file exists but
  can't be parsed, the store starts from defaults and the file is left alone
  (it may be recoverable by hand); it's only rewritten on the user's next
  edit. The old localStorage store was once wiped by exactly the opposite
  behavior. A file that can't be read at all (locked by another program) is
  an error, never "no file".
- **Damaged JSON is kept.** `settings.json`, the UI state files,
  `.categories.json` and `.variants.json` read as defaults when they don't
  parse. The next change first renames the damaged file to `<name>.damaged-<n>`
  ([json_file.rs](../crates/fastpeq-core/src/json_file.rs)); a file that can't
  be read makes the change fail instead.
- **So is an unreadable preset.** The editor allows no edit and no Save while a
  preset's file can't be read, until it loads or a version is restored from its
  history. A write that replaces such a file first copies it to
  `.history/.deleted/<name>/`, and fails if it can't.
- **Provenance over inference.** Which preset is active is *recorded* (a stamp
  in `config.txt`), not re-derived from content equivalence, so Auto Preamp
  rewrites and hardware offload can't confuse it.
- **A preset file is the projection of its selected sub-preset.** When a
  preset has pad/tip variants, `<Name>.txt` always equals the selected
  variant's file under `.variants/`, so every reader of the preset — apply,
  hotkeys, the editor, history, offload — sees the variant in use without
  knowing variants exist. Only the selection ever changes which one that is.

## Storage locations

| Location | Path (default) | Contents |
| --- | --- | --- |
| App data dir | `%APPDATA%\com.fastpeq.desktop` | Backend settings, hotkeys, UI-state docs, one-time config backup |
| Preset store | `<app data>\presets` (user-relocatable) | Preset `.txt` files + sidecar metadata |
| APO config dir | From registry `HKLM\SOFTWARE\EqualizerAPO\ConfigPath` | The live `config.txt` APO watches |
| WebView localStorage | WebView2 profile (shared by main + OSD windows) | Backup copies + legacy migration sources only |
| Hardware device | e.g. Moondrop DHA15 over USB HID | The offloaded EQ bands + pregain (RAM and flash) |
| Registry | `HKLM\SOFTWARE\EqualizerAPO` | **Read-only** — APO detection, never written |
| Registry | `HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\MMDevices\Audio\Render\{guid}` | **Read-only** — per-output APO check (`FxProperties` effect CLSIDs + the enhancements switch), never written |
| Registry | `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` | The "Start with Windows" entry — the only registry value fastpeq writes |

Two overrides collapse the first three into one directory:

- **E2E** (`FASTPEQ_TEST_DATA_DIR`): that directory becomes both the app data
  dir *and* the APO config dir, so a test run is fully self-contained.
- **APO not installed**: the manager falls back to the app data dir as a
  private config dir (same layout as E2E). Everything keeps working —
  presets, tone sidecar, provenance, bypass — but nothing reads that
  `config.txt`, so sound shaping only happens via Hardware Only offload.
  `ApoStatus.installed` stays `false` so the UI can say so.

`installed` is a machine-wide fact and doesn't mean APO reaches what you're
listening to: its Configurator enables APO *per render endpoint*, and Windows'
per-device enhancements switch can silence it on an endpoint it is enabled for.
`ApoStatus.output_state` carries that separate answer, refreshed in the
background by `AppState::refresh_apo_output` whenever the default output changes
(see [device.rs](../crates/fastpeq-core/src/apo/device.rs)).

## App data dir (backend-owned, all atomic writes)

Owner: `AppState` in [state.rs](../src-tauri/src/state.rs).

| File | Format | What / when |
| --- | --- | --- |
| `settings.json` | JSON object | `presets_dir` (custom store location, `null` = default) and `offload_mode` (the 5-way EQ routing). Read at startup **before the WebView exists**, which is why it can't live in a frontend store. Written when either setting changes. |
| `hotkeys.json` | JSON array (opaque) | The global hotkey bindings. The backend never interprets the document — the schema belongs to [hotkeys.svelte.ts](../src/lib/hotkeys.svelte.ts) — but a write must at least be a JSON array. |
| `preset-view.json` | JSON object (opaque) | Per-preset curve-editor view state keyed by preset name: selected target, compensate/reference toggles, target offset/align frequency, and the **imported FR measurement** (the highest-value data here — a user can't trivially re-create an import). Owner: [preset-view.svelte.ts](../src/lib/preset-view.svelte.ts). |
| `targets.json` | JSON array (opaque) | User-imported target curves (id, name, points), normalised to a 0 dB midband. Owner: [targets.svelte.ts](../src/lib/targets.svelte.ts). |
| `prefs.json` | JSON object (opaque) | One document for all UI prefs: `filterSet`, `toneVolumeCap`, `toneStep`, `toneHeadroom`, `specialtyIcons`, `bluetoothIcons`, `filterShapes`, `autoPreamp`, `bandCount`, `gainLimit`, `subPresets` (the sub-presets switch, default on — off only hides the UI). Every read validates its field (the file is hand-editable), so a bad value falls back to its default. Owner: [prefs.svelte.ts](../src/lib/prefs.svelte.ts). |
| `theme.json` | JSON object (opaque) | `{ "accent": "<id>" }` — the accent color. Owner: [theme.ts](../src/lib/theme.ts). |
| `config.backup.txt` | APO text | The user's pre-fastpeq `config.txt`, copied **exactly once** (`backup_once`) before fastpeq's first live write, and never touched again. |

The opaque UI-state documents go through one generic mechanism (the
`UI_STATE_DOCS` allowlist behind `load_ui_state` / `save_ui_state`). The
backend allowlists the keys (a key becomes a file name, so unknown keys are
rejected outright) and checks each document's top-level JSON type (object vs
array) so a confused caller can't replace a file with garbage. `hotkeys.json`
keeps its dedicated `load_hotkey_bindings` / `save_hotkey_bindings` command
names for the frontend, but they are thin wrappers over the same allowlist
entry.

### Frontend store lifecycle (all five stores)

1. On App mount (and OSD startup for the theme), `init<Store>()` loads the
   backend file — **before** the first data `reload()`, so panels don't render
   defaults and then flip.
2. File exists and parses → it is authoritative; nothing is written back.
3. File exists but is damaged / wrong shape → defaults (the theme keeps its
   cached accent), **no write**. The backend can't read it at all → the
   localStorage backup, **no write**.
4. No file → one-time migration from localStorage (the whole-doc backup key
   first, then the pre-file per-pref legacy keys), then persisted.
5. Every subsequent edit writes the file (source of truth) *and* the
   localStorage backup. A failed file write isn't surfaced — the backup still
   holds the data and the next edit retries.

The accent is special-cased for startup: `applyAccent` (CSS variables only) is
split from `setAccent` (persists), so the synchronous pre-mount apply of the
*cached* accent can never clobber `theme.json` with a stale value.

## Preset store (default `<app data>\presets`, relocatable via Settings)

Owner: `PresetStore` / `Manager` in
[store.rs](../crates/fastpeq-core/src/store.rs) and
[manager.rs](../crates/fastpeq-core/src/manager.rs). The location itself is
persisted in `settings.json`; moving it re-points the manager without copying
files.

| File | Format | What |
| --- | --- | --- |
| `<Name>.txt` | Native APO config text | One preset per file — deliberately plain APO text so presets are shareable/importable as-is. The parse/serialize round-trip is the core invariant (`parse(serialize(c)) == c`); unmodeled lines survive as `Line::Raw`. Presets **never** contain a provenance stamp (stripped on save) or the tone overlay (stripped on capture). |
| `.categories.json` | JSON object | Preset name → device-type category (`headphone`, `iem`, `speaker`, …). Tracks renames and deletes. |
| `.variants/<Name>/<Variant>.txt` | Native APO config text | The preset's **sub-presets** (one per set of ear pads / IEM tips), every one including the one in use. The first "+ New Pads" / "+ New Tips" seeds `Default.txt` from the preset's *saved* content; after that "Default" is an ordinary variant. A roll made with unsaved editor edits then saves them (an ordinary `save_preset`), which lands them in the new variant while the previous one keeps what was saved. **Invariant:** `<Name>.txt` equals the selected variant's file — selecting copies the variant over the preset file, and every preset write (`Manager::write_preset`: save, restore) writes both. Switching records no history — unless `<Name>.txt` was changed behind the app's back (hand-edited, or saved while the sidecar named a missing variant): that content is then recorded as a `save` revision before the switch overwrites it. The preset's single `.history/<Name>/` timeline covers saves from every variant. The directory follows renames; deleting the last variant removes it. Owner: `Manager` (`create_variant` / `select_variant` / `delete_variant` / `rename_variant`). |
| `.variants.json` | JSON object | Preset name → `{ "selected": "<Variant>" }`: which variant `<Name>.txt` currently mirrors. Tracks renames and deletes. If it names a variant whose file is gone, the preset reads as "none selected" until the next pick — a lost sidecar only loses the highlight, never a variant. |
| `.history/<name>/<unix-ms>-<op>.txt` | Native APO config text | Per-preset version history (see `PRESET-HISTORY.md`): the content each save/delete/restore displaced, **normalized** (master preamp, no-op filters, and stamp stripped; trims/disabled bands/raw lines verbatim), plus an optional user **version tag** as a `# fastpeq:tag=` comment that rides with its content (into `config.txt`/the preset file on restore, back to the snapshot when displaced). Content-unique per preset (tags don't count as content), newest 30 kept, renames follow. History failures never fail the user's operation. |
| `.history/.deleted/<name>/` | Native APO config text | Archive for user-deleted history revisions, whole preset files, and deleted variant files, plus copies of preset and variant files that couldn't be read when a save or restore replaced them. Each deleted source file is moved here instead of removed, with a numeric suffix on name collisions, so it is preserved for manual recovery but ignored by preset/history lists and version counts. The archived file name of a deleted preset or variant is its Undo handle: `restore_preset` / `restore_variant` move the exact file back (never over one recreated under the name meanwhile). Its content is also recorded as a `delete` revision of its preset for the history browser, removed again when Undo brings the file back. |
| `.history/.deleted/<name>/.variants-<unix-ms>/` | Directory of APO text | A deleted preset's whole `.variants/<name>/` directory, parked intact — likewise one left behind when `<Name>.txt` vanished behind the app's back, parked the moment a new preset is written under that name (it never inherits them). `delete_preset` returns its name in the undo receipt alongside the preset's archived file; Undo moves both back and marks the variant that was selected. |
| `.tone.json` | JSON object | The global tone overlay's knob values: `bass`/`mid`/`treble` (dB) + `invert`/`swap`. The sidecar is the persistence layer; `AppState` holds a cache so live knob drags don't re-read it. Written even while Hardware Only offload keeps the overlay out of the live config (`Manager::save_tone`), so the knobs come back when the mode changes. |

## The live `config.txt` (APO's config dir)

The one file Equalizer APO actually reads, and the reason atomic writes exist.
fastpeq composes it from three layers on every apply:

```text
# fastpeq:preset=<name>        ← provenance stamp (leading line)
Preamp: -6 dB                  ← the base EQ (preset or live edit)
Filter 1: ON PK Fc 100 Hz ...
# fastpeq tone overlay (managed — edit with the app's tone knobs)
Filter: ON LSC Fc 105 Hz ...   ← tone overlay block (fenced, recomposable)
Copy: L=R R=L                  ← polarity/swap routing, when enabled
# end fastpeq tone overlay
```

- **Provenance stamp** ([provenance.rs](../crates/fastpeq-core/src/provenance.rs)):
  `# fastpeq:preset=<name>`, an APO-ignored comment recording which preset
  produced the config. Authoritative — the named preset is the active one for as
  long as it exists, whatever the EQ below says. An edit stamps the preset it was
  made in, and bypass strips the stamp. A config without a stamp has no active
  preset. The stamp follows a rename and names a preset captured from what plays.
  It goes away when a new preset folder has another preset of that name: the EQ
  plays on, and the editor shows that preset as not playing.
- **Tone overlay** ([tone.rs](../crates/fastpeq-core/src/tone.rs)): fenced by
  sentinel comments so it can be stripped and recomposed without disturbing
  the base EQ; `strip(compose(base, tone)) == base` holds even with L/R swap.
  A flat tone composes to nothing.
- **Hardware offload** rewrites what "base EQ" means here: in the split modes
  the file holds only the software remainder; in **Hardware Only** it holds no
  EQ at all (stamp + non-EQ raw lines only — APO is a pass-through, and the
  tone overlay is withheld too).
- Bypass keeps the preamp but drops filters, tone, and the stamp. A hardware
  device keeps its pregain too. Bypass lasts until it is toggled off, a preset is
  applied, or a band is edited. A tone, output, offload mode or preset folder
  change in between is saved as usual and takes effect when bypass ends, and so
  does what the editor does on its own, such as ending an A/B compare when it closes.

## WebView localStorage (backup / migration only)

Shared by the main and OSD windows (same origin). Access is wrapped by
[storage.ts](../src/lib/storage.ts), which swallows failures.

| Key | Role |
| --- | --- |
| `fastpeq.hotkeys` | Backup of `hotkeys.json` + pre-file migration source |
| `fastpeq.presetView` | Backup of `preset-view.json` + migration source |
| `fastpeq.targets` | Backup of `targets.json` + migration source |
| `fastpeq.prefs` | Whole-document backup of `prefs.json` |
| `fastpeq.accent` | Backup of `theme.json` **and** the synchronous pre-mount cache (no flash of default blue) |
| `fastpeq.filterSet`, `fastpeq.toneVolumeCap`, `fastpeq.toneStep`, `fastpeq.toneHeadroom`, `fastpeq.specialtyIcons`, `fastpeq.bluetoothIcons`, `fastpeq.filterShapes`, `fastpeq:autoPreamp`, `fastpeq.bandCount` | Legacy pre-`prefs.json` keys — read once during migration (only keys actually set are carried over), then left untouched |

## Hardware device (Moondrop DHA15, Tanchjim Space Pro, FiiO KA17)

Owner: [crates/fastpeq-hw](../crates/fastpeq-hw/). The device holds
the offloaded bands + pregain in two tiers:

- **RAM** (`push_live`): live edits while dragging, and the automatic push
  when offload engages because the active output changed — following the
  output must not wear the flash.
- **Flash** (`push_commit`): deliberate actions — applying a preset, changing
  the routing mode, clearing on bypass — so the EQ survives the device being
  unplugged or used with another source (the point of Hardware Only mode).
  The worker coalesces rapid pushes and a requested commit sticks until it is
  written (even across shutdown), so a flash save is never dropped. On
  commit-to-apply devices (the DHA15) the flash is written inline — RAM
  writes never reach the audio there. On devices that apply RAM writes live
  (KA17, Space Pro) the state is applied volatile immediately and the flash
  is **debounced** (~2 s of quiet), so cycling presets from the tray wears
  the flash once per burst, not once per press.

fastpeq never *reads* the EQ back from the device; the app's own files are
always the source of truth for what to push. It only reads the firmware version
and, before the first push of a session, the active preset slot of a KA17 or
Space Pro. On the KA17 the EQ goes to that slot if it is USER1–3, otherwise
fastpeq switches to USER1. On the Space Pro it always switches to Custom.

## Windows startup entry (registry, `HKCU`)

Owner: [autostart.rs](../src-tauri/src/autostart.rs), via
`tauri-plugin-autostart`. Settings' **Start with Windows** switch writes a
`fastpeq` value under `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`
holding the exe path plus `--minimized`; `lib.rs` reads that flag at launch and
leaves the main window hidden, so a login start goes straight to the tray.

The registry is the source of truth and nothing about the toggle is cached in
`prefs.json` — Windows exposes the same entry in Task Manager's *Startup apps*
tab, and turning it off there flips a separate `StartupApproved` value the
plugin also reads. Settings re-reads the live state each time it mounts, so the
switch and Task Manager never disagree.

## What is deliberately not persisted

- Bypass state, the un-bypass restore config, and `last_full` (the un-split EQ
  while offloading) — runtime-only in `AppState`; a restart re-derives from
  `config.txt`.
- The editor's manual two-stage preamp values while Auto is off — runtime-only
  so presets stay pure EQ.
- Window geometry (Tauri defaults), and anything derivable from the files
  above.
