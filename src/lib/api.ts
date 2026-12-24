// Typed wrappers around the Rust IPC commands. The whole app surface lives here,
// so adding a feature is: add a core method -> a command -> a wrapper here.
import { invoke } from "@tauri-apps/api/core";
import type { ApoOutputState, ApoStatus, Config, Tone } from "./types";

export type { ApoOutputState, ApoStatus, Config, Tone };

export const apoStatus = () => invoke<ApoStatus>("apo_status");
export const listPresets = () => invoke<string[]>("list_presets");
export const activePreset = () => invoke<string | null>("active_preset");
export const applyPreset = (name: string) => invoke<void>("apply_preset", { name });
export const toggleBypass = () => invoke<void>("toggle_bypass");
export const bypassed = () => invoke<boolean>("bypassed");
export const captureCurrent = (name: string) => invoke<void>("capture_current", { name });
/** A deleted preset's variants, parked in the history archive (see DeleteReceipt). */
export interface ArchivedVariants {
  archive: string;
  /** The variant that was selected at delete time. */
  selected: string | null;
}
/** What deletePreset set aside, for restorePreset. */
export interface DeleteReceipt {
  /** The preset's exact file, in the archive; `null` when there was none. */
  file: string | null;
  /** Its history revision, for when that file is gone; `null` when nothing could
   *  be snapshotted. */
  revision: string | null;
  variants: ArchivedVariants | null;
}
/** Delete a preset (and park its variants). Resolves to the undo receipt. */
export const deletePreset = (name: string) => invoke<DeleteReceipt>("delete_preset", { name });
/** Undo a preset delete: its file and its variants, with the one selected. */
export const restorePreset = (name: string, receipt: DeleteReceipt) =>
  invoke<void>("restore_preset", { name, receipt });
/** What displaced a history revision's content. */
export type RevisionOp = "save" | "delete" | "restore";
/** One preset-history revision (normalized snapshot), newest first from the list. */
export interface Revision {
  id: string;
  savedAtMs: number;
  op: RevisionOp;
  /** The user's name for this version (shown after "vX"), or null. */
  tag: string | null;
}
/** Name (or clear, with an empty string) a history revision. */
export const setRevisionTag = (name: string, id: string, tag: string) =>
  invoke<void>("set_revision_tag", { name, id, tag });
/** Hide a history revision while retaining its snapshot in the on-disk archive. */
export const deleteRevision = (name: string, id: string) =>
  invoke<void>("delete_revision", { name, id });
export const presetHistory = (name: string) => invoke<Revision[]>("preset_history", { name });
/** Revision counts per preset (presets without history absent). A preset's
 *  current content is version `count + 1`; its oldest snapshot is v1. */
export const presetVersions = () => invoke<Record<string, number>>("preset_versions");
export const getRevision = (name: string, id: string) =>
  invoke<Config>("get_revision", { name, id });
export const renamePreset = (from: string, to: string) =>
  invoke<void>("rename_preset", { from, to });
export type Category = string; // free-form: speaker / headphone / iem / estat / earbud / …
export const presetCategories = () => invoke<Record<string, Category>>("preset_categories");
export const setCategory = (name: string, category: Category | null) =>
  invoke<void>("set_category", { name, category });

/** A preset's sub-presets (pad / tip variants) and the one its file mirrors —
 *  `selected` is `null` only when the sidecar names nothing usable. */
export interface VariantSet {
  variants: string[];
  selected: string | null;
}
/** Every preset that has variants; the rest are absent. */
export const presetVariants = () => invoke<Record<string, VariantSet>>("preset_variants");
/** Add a variant copied from the preset's current content and select it (the
 *  first one also seeds "Default" from that content). */
export const createVariant = (name: string, variant: string) =>
  invoke<void>("create_variant", { name, variant });
/** Make `variant` the one the preset file mirrors; apply the preset to hear it. */
export const selectVariant = (name: string, variant: string) =>
  invoke<void>("select_variant", { name, variant });
/** Delete a variant. Resolves to its undo handle for restoreVariant (the
 *  archived file), or `null` when there was no file to archive. */
export const deleteVariant = (name: string, variant: string) =>
  invoke<string | null>("delete_variant", { name, variant });
/** Undo a variant delete: move the archived file back under that name. */
export const restoreVariant = (name: string, variant: string, handle: string) =>
  invoke<void>("restore_variant", { name, variant, handle });
export const renameVariant = (name: string, from: string, to: string) =>
  invoke<void>("rename_variant", { name, from, to });

export const getPreset = (name: string) => invoke<Config>("get_preset", { name });
export const savePreset = (name: string, config: Config) =>
  invoke<void>("save_preset", { name, config });
/** The hardware device's part in a live preview. */
export interface DeviceStage {
  /** The device's pregain (dB, ≤ 0). */
  pregain: number;
  /** The preamp the EQ needs once software runs all of it. The config sent along
   *  has only the share left to software; the backend falls back to this one when
   *  the device goes away. */
  totalPreamp: number;
}
/** Live preview of an edit of `preset`, which is then the one that plays; a bypass
 *  ends. `device` is the hardware device's part when offload is active; `null`
 *  keeps the automatic pregain. `commit` flashes the device (persist): the editor
 *  uses it, debounced, to latch a live edit on a commit-to-apply device; ordinary
 *  live writes leave it false. `reassert` marks a write that isn't an edit: it does
 *  nothing unless `preset` is the one that plays, and a bypass goes on, to end with
 *  this EQ. */
export const applyLive = (
  config: Config,
  preset: string,
  { device = null, commit = false, reassert = false }: LiveOptions = {},
) => invoke<void>("apply_live", { preset, config, device, commit, reassert });
export interface LiveOptions {
  device?: DeviceStage | null;
  commit?: boolean;
  reassert?: boolean;
}

export const getTone = () => invoke<Tone>("get_tone");
export const setTone = (tone: Tone) => invoke<void>("set_tone", { tone });

/** (Re)register global hotkeys; resolves to the ids that failed to register. */
export const setHotkeys = (bindings: { id: string; accelerator: string }[]) =>
  invoke<string[]>("set_hotkeys", { bindings });

/** Persisted hotkey bindings — a raw JSON document owned by hotkeys.svelte.ts,
 *  stored by the backend as hotkeys.json in the app data dir (atomic writes),
 *  so bindings survive webview profile loss. `null` = never saved. */
export const loadHotkeyBindings = () => invoke<string | null>("load_hotkey_bindings");
export const saveHotkeyBindings = (json: string) => invoke<void>("save_hotkey_bindings", { json });

/** A frontend store's persisted UI state document (preset view state, targets,
 *  prefs, theme) — a raw JSON document stored by the backend as `<key>.json` in
 *  the app data dir (atomic writes), so it survives webview profile loss like
 *  the hotkey bindings. `null` = never saved. Keys are allowlisted backend-side. */
export type UiStateKey = "preset-view" | "targets" | "prefs" | "theme";
export const loadUiState = (key: UiStateKey) => invoke<string | null>("load_ui_state", { key });
export const saveUiState = (key: UiStateKey, json: string) =>
  invoke<void>("save_ui_state", { key, json });

/** An audio output device, for the "switch output device" hotkey principal. */
export interface AudioDevice {
  id: string;
  name: string;
  is_default: boolean;
}
export const listAudioDevices = () => invoke<AudioDevice[]>("list_audio_devices");
export const setDefaultAudioDevice = (id: string) =>
  invoke<void>("set_default_audio_device", { id });

/** A hardware-EQ device fastpeq can offload a preset's first bands to. */
export interface HardwareDevice {
  id: string;
  name: string;
  manufacturer: string;
  model: string;
  max_filters: number;
  /** Whether the device's pregain is host-adjustable; false = it headrooms
   *  itself and the Device preamp slider is hidden. */
  user_pregain: boolean;
  /** Whether the device only takes effect on a flash commit (the DHA15) — the
   *  editor flashes a commit on mouse release so the change latches. */
  commit_to_apply: boolean;
  /** How long (ms) the editor freezes edits after a flash commit (the device's
   *  audio drops out while it applies). */
  commit_delay_ms: number;
}
/** EQ routing: offload off (`apo-only`), or which bands go to hardware. */
export type OffloadMode =
  | "apo-only"
  | "first-x"
  | "largest-change"
  | "minimize-preamp"
  | "hardware-only";

/** Current hardware-offload state. `enabled` is the global toggle; `active` means
 *  offload is actually engaged — the active output is a supported device AND the
 *  worker holds a live connection to it (a dead/unplugged device is not active). */
export interface HardwareStatus {
  enabled: boolean;
  active: boolean;
  /** False only during the brief startup window while the offload reconcile
   *  (~1 s HID enumeration) runs — the active preset can't be detected until
   *  offload engages, so the UI shows a loading indicator until this is true. */
  reconciled: boolean;
  device: HardwareDevice | null;
  version: string | null;
  error: string | null;
  max_filters: number | null;
  mode: OffloadMode;
}
export const listHardwareDevices = () => invoke<HardwareDevice[]>("list_hardware_devices");
/** Cheap status read (no reconcile). */
export const hardwareStatus = () => invoke<HardwareStatus>("hardware_status");
/** Reconcile offload with the active output (off the UI thread), then return status.
 *  Call on demand — focus, opening the panel, a mode change, an output switch. */
export const refreshHardware = () => invoke<HardwareStatus>("refresh_hardware");
export const setOffloadMode = (mode: OffloadMode) => invoke<void>("set_offload_mode", { mode });
/** Filter positions (document order) in `config` currently sent to hardware. */
export const offloadSelection = (config: Config) =>
  invoke<number[]>("offload_selection", { config });

/** Whether fastpeq is registered to start with Windows — the entry Task
 *  Manager lists under "Startup apps". Read live from the registry, so a
 *  change made in Task Manager shows up here. */
export const autostartEnabled = () => invoke<boolean>("autostart_enabled");
/** Add or remove the startup entry. The registered command line carries
 *  `--minimized`, so a login launch goes straight to the tray. */
export const setAutostart = (enabled: boolean) => invoke<void>("set_autostart", { enabled });

export const readTextFile = (path: string) => invoke<string>("read_text_file", { path });

export const presetsDir = () => invoke<string>("presets_dir");
export const setPresetsDir = (path: string) => invoke<void>("set_presets_dir", { path });
export const resetPresetsDir = () => invoke<void>("reset_presets_dir");
export const openPresetsDir = () => invoke<void>("open_presets_dir");

export interface ImportReport {
  imported: string[];
  skipped: string[];
  ignored: number;
}
export const importPeacePresets = () => invoke<ImportReport>("import_peace_presets");
export const importPeaceFiles = (paths: string[]) =>
  invoke<ImportReport>("import_peace_files", { paths });
