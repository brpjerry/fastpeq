//! Shared application state: the core [`Manager`] plus the currently active
//! preset, behind a mutex. All operations funnel through here so the tray, the
//! hotkey, and the IPC commands stay consistent.

use crate::audio;
use fastpeq_core::apo::{device as apo_device, env};
use fastpeq_core::json_file::{read_json, write_json, write_json_text};
use fastpeq_core::{
    Category, Config, ImportReport, Manager as CoreManager, OffloadMode, PresetStore, Tone,
    offload, provenance,
};
use fastpeq_hw::{self as hardware, DetectedDevice, HardwareSession};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Manager};

/// Whether Equalizer APO will actually process the *current* output — the
/// result of the background endpoint check (see [`AppState::refresh_apo_output`]).
///
/// Distinct from [`ApoStatus::installed`]: APO's Configurator enables it per
/// render endpoint, so an installed APO still won't touch every output.
#[derive(Serialize, Clone, Copy, PartialEq, Eq, Default, Debug)]
#[serde(rename_all = "kebab-case")]
pub enum ApoOutputState {
    /// APO is hooked into the active output — software EQ is audible.
    Active,
    /// APO isn't installed at all.
    NotInstalled,
    /// Installed, but not enabled for the active output.
    NotOnOutput,
    /// Enabled for the active output, but Windows audio enhancements are off
    /// for it, so APO never loads.
    EnhancementsOff,
    /// Not checked yet, or not determinable. The UI treats this as "fine" so it
    /// never flashes a warning before the first check lands.
    #[default]
    Unknown,
}

impl From<apo_device::EndpointApo> for ApoOutputState {
    fn from(state: apo_device::EndpointApo) -> Self {
        match state {
            apo_device::EndpointApo::Active => ApoOutputState::Active,
            apo_device::EndpointApo::NotOnEndpoint => ApoOutputState::NotOnOutput,
            apo_device::EndpointApo::EnhancementsOff => ApoOutputState::EnhancementsOff,
            apo_device::EndpointApo::Unknown => ApoOutputState::Unknown,
        }
    }
}

/// Reported to the UI so it can show APO status / errors.
#[derive(Serialize, Clone)]
pub struct ApoStatus {
    pub installed: bool,
    pub config_path: Option<String>,
    pub error: Option<String>,
    /// Whether APO reaches the active output, from the background check.
    pub output_state: ApoOutputState,
    /// The output the check ran against, so the UI can name it.
    pub output_name: Option<String>,
}

/// Reported to the UI's hardware panel.
#[derive(Serialize, Clone, Default)]
pub struct HardwareStatus {
    /// The global toggle: offload to the active output when it supports it.
    pub enabled: bool,
    /// Whether EQ is *currently* being offloaded: the toggle is on, the active
    /// output is a supported device, **and** the worker holds a live connection
    /// to it. `false` when the output isn't offloadable — or the device
    /// connection is down (unplugged, worker error).
    pub active: bool,
    /// Whether the one-time startup offload reconcile has finished. `false` only
    /// during the brief window at launch while the ~1 s HID enumeration (re)connects
    /// the device. The active preset itself resolves immediately from its stamp; this
    /// just tells the UI whether the device session is up yet, so it can show a
    /// non-blocking "connecting to hardware" hint until this flips true.
    pub reconciled: bool,
    /// The device currently being offloaded to (when `active`).
    pub device: Option<DetectedDevice>,
    /// Device firmware version, once read.
    pub version: Option<String>,
    /// The last worker error (e.g. the device was unplugged), if any.
    pub error: Option<String>,
    /// How many bands run on the device — the "first X" sent to hardware.
    pub max_filters: Option<usize>,
    /// Which strategy picks the bands sent to hardware (persisted preference).
    pub mode: OffloadMode,
}

/// Persisted backend settings, read at startup before the WebView exists (so it
/// can't live in the frontend's localStorage). Stored as `settings.json` in the
/// app data dir.
#[derive(Serialize, Deserialize, Default)]
struct Settings {
    /// Custom preset storage directory; `None` uses the default under app data.
    presets_dir: Option<String>,
    /// The EQ-routing mode (offload off / which bands go to hardware); `None` = the
    /// default (`ApoOnly`, offload off).
    #[serde(default)]
    offload_mode: Option<OffloadMode>,
}

fn settings_path(data_dir: &Path) -> PathBuf {
    data_dir.join("settings.json")
}

/// Top-level JSON type a UI state document must have (see [`UI_STATE_DOCS`]).
#[derive(Clone, Copy, PartialEq)]
enum JsonShape {
    Object,
    Array,
}

/// The frontend-owned UI state documents, one `<key>.json` file each in the app
/// data dir (like `hotkeys.json` — see [`AppState::set_ui_state`]). The backend
/// never interprets them; the shape is the same coarse guard the hotkeys file
/// has, so a confused caller can't replace a file with garbage.
const UI_STATE_DOCS: &[(&str, JsonShape)] = &[
    ("hotkeys", JsonShape::Array), // global hotkey bindings (dedicated commands)
    ("preset-view", JsonShape::Object), // per-preset editor view state + measurements
    ("targets", JsonShape::Array), // user-imported target curves
    ("prefs", JsonShape::Object),  // UI preferences (filter set, tone step, …)
    ("theme", JsonShape::Object),  // accent color
];

/// The expected shape for an allowlisted key, or an error for anything else
/// (the key becomes a file name, so unknown keys are rejected outright).
fn ui_state_shape(key: &str) -> Result<JsonShape, String> {
    UI_STATE_DOCS
        .iter()
        .find(|(k, _)| *k == key)
        .map(|(_, shape)| *shape)
        .ok_or_else(|| format!("unknown UI state key: {key}"))
}

fn ui_state_path(data_dir: &Path, key: &str) -> PathBuf {
    data_dir.join(format!("{key}.json"))
}

/// Reject writes for unknown keys, non-JSON content, or the wrong top-level type.
fn validate_ui_state(key: &str, json: &str) -> Result<(), String> {
    let shape = ui_state_shape(key)?;
    let parsed: serde_json::Value =
        serde_json::from_str(json).map_err(|e| format!("invalid {key} JSON: {e}"))?;
    let ok = match shape {
        JsonShape::Object => parsed.is_object(),
        JsonShape::Array => parsed.is_array(),
    };
    if !ok {
        let expected = match shape {
            JsonShape::Object => "object",
            JsonShape::Array => "array",
        };
        return Err(format!("{key} must be a JSON {expected}"));
    }
    Ok(())
}

/// Change the saved settings. Fails, leaving the file as it is, when it exists
/// but can't be read: saving over it would drop the settings not being changed.
fn update_settings(data_dir: &Path, change: impl FnOnce(&mut Settings)) -> Result<(), String> {
    let path = settings_path(data_dir);
    let mut settings: Settings =
        read_json(&path).map_err(|e| format!("could not read settings.json: {e}"))?;
    change(&mut settings);
    write_json(&path, &settings).map_err(|e| e.to_string())
}

/// How long the end of a bypass waits for a device to take its part of the EQ. A
/// push takes up to about 0.4 s.
const SETTLE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(1);

/// The device's part in a live edit: the editor owns both preamp stages.
#[derive(Deserialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DeviceStage {
    /// The device's pregain (dB, `≤ 0`).
    pub pregain: f64,
    /// The preamp the EQ needs when software runs all of it. The edit itself has
    /// only the share left to software.
    pub total_preamp: f64,
}

/// A whole base EQ: every band, whichever side runs it.
#[derive(Clone, Default, PartialEq, Debug)]
struct FullEq {
    config: Config,
    /// The device's part, when the editor divided the preamp: `config` then has
    /// only the share that is left to software. `None`: `config` has it all, and a
    /// device gets the pregain its bands need.
    device: Option<DeviceStage>,
}

impl From<Config> for FullEq {
    fn from(config: Config) -> Self {
        FullEq {
            config,
            device: None,
        }
    }
}

impl FullEq {
    /// The EQ as software runs it with no device to take a part.
    fn for_software(&self) -> Config {
        let mut config = self.config.clone();
        if let Some(device) = self.device {
            offload::set_master_preamp(&mut config, device.total_preamp);
        }
        config
    }
}

/// Cached active preset. `Unknown` forces a disk re-derive on the next read; the
/// app sets it to `Known` whenever it applies or bypasses, so the common path
/// (clicking a preset, refreshing the tray) skips the scan over every preset.
enum Active {
    Known(Option<String>),
    Unknown,
}

/// E2E test override. When `FASTPEQ_TEST_DATA_DIR` is set, the app runs fully
/// self-contained: that directory is both the app data dir *and* the APO config
/// dir, so a run reads/writes only its own throwaway `config.txt` and preset
/// library and never touches the machine's real Equalizer APO install. Empty is
/// treated as unset.
fn test_data_dir() -> Option<PathBuf> {
    std::env::var_os("FASTPEQ_TEST_DATA_DIR")
        .map(PathBuf::from)
        .filter(|p| !p.as_os_str().is_empty())
}

/// Build the inner state for a given presets directory, (re)detecting APO. Used
/// at startup and whenever the presets directory changes.
fn build_inner(data_dir: &Path, presets_dir: PathBuf) -> Inner {
    let backup_path = data_dir.join("config.backup.txt");
    // In E2E mode and in unit tests, skip the registry and treat the data dir as
    // the APO config dir; otherwise detect the real install.
    let detected = if cfg!(test) || test_data_dir().is_some() {
        Ok(env::ApoInstall {
            config_path: data_dir.to_path_buf(),
        })
    } else {
        env::detect()
    };
    // Without Equalizer APO the app still runs: the manager operates on a
    // private config dir under app data (the E2E layout), so the preset
    // library, tone sidecar, provenance stamps, and bypass all keep working.
    // Nothing reads that config.txt, so software EQ is silent — the EQ reaches
    // the ears only via hardware offload (Hardware Only mode on a supported
    // device). `apo_error` keeps the UI informed.
    let (install, apo_error) = match detected {
        Ok(install) => (install, None),
        Err(e) => (
            env::ApoInstall {
                config_path: data_dir.to_path_buf(),
            },
            Some(e.to_string()),
        ),
    };
    let store = PresetStore::new(&presets_dir);
    let _ = store.ensure_dir();
    let manager = CoreManager::new(install, store, backup_path);
    let tone = manager.tone().unwrap_or_default(); // cache; sidecar is persistence
    Inner {
        manager,
        apo_error,
        presets_dir,
        bypassed: false,
        restore: None,
        tone,
        active: Active::Unknown,
        last_full: None,
        live_written: false,
        loaded: BTreeMap::new(),
    }
}

pub struct AppState {
    data_dir: PathBuf,
    inner: Mutex<Inner>,
    /// The active hardware-EQ offload connection, if any. Kept separate from
    /// [`Inner`] (the core EQ/preset state) so it survives a presets-dir rebuild
    /// and so its lock never nests with the manager. `None` means offload is off.
    hardware: Mutex<Option<HardwareSession>>,
    /// Which strategy picks the bands sent to hardware. Persisted in settings.json;
    /// applies to every offload write (tray/hotkey/UI), so it lives here.
    offload_mode: Mutex<OffloadMode>,
    /// Cache for [`sync_offload`]: the `(offload_enabled, default-output-name)` the
    /// session was last reconciled against. When unchanged, sync skips the expensive
    /// HID enumeration, so an on-demand reconcile is near-free in steady state.
    last_sync: Mutex<Option<(bool, Option<String>)>>,
    /// Result of the background APO endpoint check: whether APO reaches the active
    /// output, and which output that was. Refreshed by [`refresh_apo_output`] from
    /// the same off-UI-thread points that reconcile offload, and served from here
    /// by [`status`] so no IPC call ever blocks on COM + registry.
    ///
    /// [`refresh_apo_output`]: AppState::refresh_apo_output
    /// [`status`]: AppState::status
    apo_output: Mutex<(ApoOutputState, Option<String>)>,
    /// Serializes [`sync_offload`]: reconciles run off the UI thread and can be
    /// requested from several places at once (focus, mode change, …); this makes an
    /// overlapping request a no-op instead of racing the session open/close.
    sync_guard: Mutex<()>,
    /// Set true once the startup reconcile thread has finished its first
    /// [`sync_offload`]. Surfaced via [`HardwareStatus::reconciled`] so the UI knows
    /// when the device session is up and can drop its "connecting to hardware" hint.
    initial_synced: AtomicBool,
}

struct Inner {
    /// Always available. When Equalizer APO isn't detected it runs against a
    /// private config dir under app data (see [`build_inner`]) — presets and
    /// hardware offload still work; only software EQ is silent.
    manager: CoreManager,
    /// `Some` when Equalizer APO wasn't detected — the UI shows it and knows
    /// software EQ won't be audible.
    apo_error: Option<String>,
    /// The directory presets are currently stored in.
    presets_dir: PathBuf,
    /// Whether the EQ is currently bypassed (so the toggle is a true toggle and
    /// the UI can reflect a bypass triggered from the tray/hotkey).
    bypassed: bool,
    /// The base config that was live when bypass began, re-applied on un-bypass
    /// so the exact prior state returns (including unsaved edits).
    restore: Option<FullEq>,
    /// Cached global tone overlay, so live-drag writes don't re-read the sidecar.
    tone: Tone,
    /// Cached active preset (see [`Active`]).
    active: Active,
    /// While hardware offload is active, the most recent *full* (un-split) base EQ
    /// applied. The live `config.txt` only holds the software remainder, so this is
    /// what bypass captures and un-bypass restores (across both stages). `None`
    /// when offload is off.
    last_full: Option<FullEq>,
    /// Whether this run has written the live EQ. Until then `config.txt` may hold
    /// just the software remainder an earlier run left there.
    live_written: bool,
    /// Presets as last read or saved, for when their folder is moved away.
    loaded: BTreeMap<String, Config>,
}

impl Inner {
    /// Note a write of the live EQ. `split` is all of it, when a device runs part.
    fn wrote_live(&mut self, split: Option<FullEq>) {
        self.last_full = split;
        self.live_written = true;
    }
}

impl AppState {
    pub fn initialize(app: &AppHandle) -> tauri::Result<Self> {
        let data_dir = match test_data_dir() {
            // The test dir may not exist on first launch; the real one does.
            Some(dir) => {
                let _ = std::fs::create_dir_all(&dir);
                dir
            }
            None => app.path().app_data_dir()?,
        };
        // Unreadable means defaults for this run; the file itself stays.
        let settings: Settings = read_json(&settings_path(&data_dir)).unwrap_or_default();
        let presets_dir = settings
            .presets_dir
            .clone()
            .map(PathBuf::from)
            .unwrap_or_else(|| data_dir.join("presets"));
        let offload_mode = settings.offload_mode.unwrap_or_default();
        let inner = build_inner(&data_dir, presets_dir);
        let state = AppState {
            data_dir,
            inner: Mutex::new(inner),
            hardware: Mutex::new(None),
            offload_mode: Mutex::new(offload_mode),
            last_sync: Mutex::new(None),
            apo_output: Mutex::new((ApoOutputState::Unknown, None)),
            sync_guard: Mutex::new(()),
            initial_synced: AtomicBool::new(false),
        };
        Ok(state)
    }

    /// Reconcile the live offload session with the active output: open a session
    /// (and offload the current EQ) when the active output becomes a supported
    /// device, or close it (restoring the full EQ to software) when it stops being
    /// one.
    ///
    /// Called on demand — startup, focus, a mode change, an output switch, and the
    /// OS default-device notification ([`audio::watch_default_output`]) — never on
    /// a timer, and always off the UI thread (the HID enumeration takes ~1 s). It
    /// first checks a cached `(enabled, default-output-name)` key via the cheap
    /// `default_output_name()` and returns early when nothing changed, so most calls
    /// cost ~a few ms.
    pub fn sync_offload(&self) {
        // One reconcile at a time — overlapping requests (e.g. focus + mode change)
        // just no-op rather than racing the session open/close.
        let Ok(_guard) = self.sync_guard.try_lock() else {
            return;
        };
        let enabled = self.offload_enabled();
        let output_name = if enabled {
            audio::default_output_name()
        } else {
            None
        };
        // Skip the costly work when neither the on/off state nor the active output
        // has changed since we last reconciled.
        {
            let mut last = self.last_sync.lock().unwrap();
            let key = (enabled, output_name.clone());
            if last.as_ref() == Some(&key) {
                return;
            }
            *last = Some(key);
        }

        // The output (or on/off state) changed — resolve the supported device for it
        // (this is the part that enumerates HID) and reconcile the session.
        let target = output_name.as_deref().and_then(hardware::device_for_output);
        let current = self
            .hardware
            .lock()
            .unwrap()
            .as_ref()
            .map(|s| s.descriptor.id.clone());
        match (&target, &current) {
            (Some(t), Some(c)) if &t.id == c => return, // already on the right device
            (None, None) => return,                     // already off
            _ => {}
        }

        self.release_device();
        if let Some(dev) = target {
            match hardware::profile(&dev.id) {
                Ok(profile) => {
                    let session = HardwareSession::start(dev, profile);
                    // Wait (bounded, off the UI thread) for the worker's open to
                    // settle, so a status read right after this reconcile sees a
                    // connected session instead of the brief open race.
                    session.wait_ready(std::time::Duration::from_secs(3));
                    self.engage_device(session);
                }
                Err(_) => {
                    // The device vanished (or HID glitched) between detection and
                    // open. Clear the sync cache so the next reconcile retries,
                    // instead of treating this output as already handled.
                    *self.last_sync.lock().unwrap() = None;
                }
            }
        }
        self.invalidate_active();
    }

    /// End the session, if there is one, and take the EQ off its device.
    ///
    /// Software gets all of the EQ back first. While both play it, the pregain of
    /// the device keeps that below what either plays alone. The other way around,
    /// software's share of the preamp would be all there is for a moment. It also
    /// means that nothing is missing should the next device not open.
    fn release_device(&self) {
        let Some(session) = self.hardware.lock().unwrap().take() else {
            return;
        };
        self.leave_device();
        // RAM only, as in `engage_device`: the EQ in its flash is there to be used
        // without us. Unless offload is off now. A bypass has emptied the flash if
        // our EQ was on the device, and may have left a pregain there.
        let flash = if self.is_bypassed() {
            session.pregain() != 0.0
        } else {
            !self.offload_enabled()
        };
        let _ = if flash {
            session.push_commit(Vec::new(), 0.0)
        } else {
            session.push_live(Vec::new(), 0.0)
        };
        session.stop();
    }

    /// Start offloading to the device `session` has open, with the current EQ.
    fn engage_device(&self, session: HardwareSession) {
        let commit_to_apply = session.profile.commit_to_apply;
        *self.hardware.lock().unwrap() = Some(session);
        // RAM only — following the output shouldn't wear the device's flash.
        if self.is_bypassed() {
            // The device may hold an EQ of its own. Ours waits in `restore`, and
            // software has its whole preamp. A device that plays only what is in
            // its flash can't go quiet without a commit.
            self.clear_hardware_eq(commit_to_apply);
            return;
        }
        let Some(full) = self.full_eq() else {
            return;
        };
        match self.offload_apply(&full.config, None, false, None) {
            Ok(true) => self.inner.lock().unwrap().wrote_live(Some(full)),
            // It is gone again: software keeps all of the EQ.
            Ok(false) => {
                let written = self
                    .manager()
                    .apply_config(&full.for_software(), &self.tone_cache());
                if written.is_ok() {
                    self.inner.lock().unwrap().wrote_live(None);
                }
            }
            Err(_) => {}
        }
    }

    /// No longer offloading: put the full EQ back into software. Without a
    /// `last_full` it is there already, from a write since the session was taken.
    fn leave_device(&self) {
        let manager = self.manager();
        self.undivide_restore();
        let (bypassed, last_full) = {
            let inner = self.inner.lock().unwrap();
            (inner.bypassed, inner.last_full.clone())
        };
        let Some(full) = last_full else {
            return;
        };
        let taken_over = if bypassed {
            // Only its preamp: software takes over the headroom, not the filters.
            // The EQ in `restore` may be a later one, which isn't due yet.
            manager.bypass_config(&full.for_software())
        } else {
            manager.apply_config(&full.for_software(), &self.tone_cache())
        };
        // Otherwise it is still the only place that has all of the EQ.
        if taken_over.is_ok() {
            self.inner.lock().unwrap().last_full = None;
        }
    }

    /// The editor's division of the preamp no longer fits (another device, routing
    /// mode or tone): let the end of the bypass, if there is one, divide it anew.
    fn undivide_restore(&self) {
        let mut inner = self.inner.lock().unwrap();
        inner.restore = inner.restore.take().map(|full| full.for_software().into());
    }

    /// Re-run the APO endpoint check against the current default output and cache
    /// the result for [`status`](Self::status).
    ///
    /// "APO is installed" isn't the same as "APO processes what I'm listening to":
    /// APO's Configurator enables it per render endpoint, and Windows' per-device
    /// "Enable audio enhancements" switch can silence it on an endpoint it *is*
    /// enabled for. Without this check the UI would show a healthy `live` state
    /// while nothing reaches the ears.
    ///
    /// Called from the same places as [`sync_offload`](Self::sync_offload) — startup,
    /// the OS default-device notification, and focus — so it is always off the UI
    /// thread even though it only costs a few ms of COM plus a couple of registry
    /// opens. No caching key: it's cheap enough to just redo, and the user can flip
    /// the underlying registry state at any time via APO's Configurator.
    pub fn refresh_apo_output(&self) {
        // E2E runs against a throwaway config dir with no APO behind it; leave the
        // check `Unknown` so the UI stays in its normal state.
        if test_data_dir().is_some() {
            return;
        }
        // Copy the flag out and drop the lock — the probe below blocks on COM, and
        // `inner` must never be held across that.
        let installed = self.inner.lock().unwrap().apo_error.is_none();
        let result = match audio::default_output() {
            // No default output at all (nothing plugged in): nothing to report.
            None => (ApoOutputState::Unknown, None),
            Some((_, name)) if !installed => (ApoOutputState::NotInstalled, Some(name)),
            Some((id, name)) => (apo_device::endpoint_state(&id).into(), Some(name)),
        };
        *self.apo_output.lock().unwrap() = result;
    }

    /// The current full (un-split) EQ: the cached `last_full` while offloading,
    /// otherwise the live `config.txt`. One that this run hasn't written may be a
    /// remainder, so there the preset its stamp names comes first.
    fn full_eq(&self) -> Option<FullEq> {
        let (manager, last_full, live_written) = {
            let inner = self.inner.lock().unwrap();
            (
                inner.manager.clone(),
                inner.last_full.clone(),
                inner.live_written,
            )
        };
        if last_full.is_some() {
            return last_full;
        }
        if !live_written
            && let Ok(Some(name)) = manager.active_preset()
            && let Ok(cfg) = manager.load_preset(&name)
        {
            return Some(provenance::set(&cfg, &name).into());
        }
        manager.base_config().ok().map(FullEq::from)
    }

    fn default_presets_dir(&self) -> PathBuf {
        self.data_dir.join("presets")
    }

    /// The directory presets are currently stored in.
    pub fn presets_dir(&self) -> String {
        self.inner.lock().unwrap().presets_dir.display().to_string()
    }

    /// Switch to a new preset storage directory (created if needed), persist the
    /// choice, and rebuild the manager so reads/writes use it.
    pub fn set_presets_dir(&self, path: &str) -> Result<(), String> {
        let dir = PathBuf::from(path);
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        self.update_presets_dir(Some(dir))
    }

    /// Reset back to the default directory under the app data folder.
    pub fn reset_presets_dir(&self) -> Result<(), String> {
        self.update_presets_dir(None)
    }

    /// Persist the presets-dir choice (`None` = the default) and rebuild the
    /// manager on it. Persist-first, like [`set_offload_mode`](Self::set_offload_mode):
    /// a failed settings write leaves the running state untouched.
    fn update_presets_dir(&self, dir: Option<PathBuf>) -> Result<(), String> {
        let mut other = dir.as_ref().map(|d| d.to_string_lossy().into_owned());
        let mut swap = || {
            update_settings(&self.data_dir, |settings| {
                std::mem::swap(&mut settings.presets_dir, &mut other);
            })
        };
        swap()?;
        let path = dir.unwrap_or_else(|| self.default_presets_dir());
        let (before, after) = (self.manager(), PresetStore::new(&path));
        let loaded = self.inner.lock().unwrap().loaded.clone();
        // Whether the new folder has no other preset of that name.
        let same = |name: &String| match after.load(name) {
            Ok(preset) => {
                let was = before.load_preset(name).ok();
                was.as_ref().or(loaded.get(name)) == Some(&preset)
            }
            Err(e) => e.kind() == std::io::ErrorKind::NotFound,
        };
        // A preset there that only has the name of the one that plays doesn't play.
        if let Err(e) = self.restamp(|playing| playing.filter(same)) {
            // The current folder stays.
            return Err(match swap() {
                Ok(()) => e,
                Err(settings) => format!("{e}. The next start uses the new folder: {settings}"),
            });
        }
        let kept = loaded.iter().filter(|(name, _)| same(name));
        let loaded = kept.map(|(name, eq)| (name.clone(), eq.clone())).collect();
        let mut inner = self.inner.lock().unwrap();
        // A new folder doesn't change what is playing (or bypassed), so what we
        // know about that carries over.
        *inner = Inner {
            bypassed: inner.bypassed,
            restore: inner.restore.take(),
            last_full: inner.last_full.take(),
            live_written: inner.live_written,
            loaded,
            ..build_inner(&self.data_dir, path)
        };
        Ok(())
    }

    /// Change which preset the EQ that plays is said to be from, wherever that is
    /// noted: in `config.txt`, and in what a device or a bypass has us keep aside.
    /// If `config.txt` can't be written, nothing changes.
    fn restamp(&self, change: impl Fn(Option<String>) -> Option<String>) -> Result<(), String> {
        self.invalidate_active();
        let manager = self.manager();
        let live = manager.current_config().map_err(|e| e.to_string())?;
        manager
            .stamp_live(change(provenance::name(&live)).as_deref())
            .map_err(|e| e.to_string())?;
        let mut inner = self.inner.lock().unwrap();
        let Inner {
            restore, last_full, ..
        } = &mut *inner;
        for full in [restore, last_full].into_iter().flatten() {
            full.config = match change(provenance::name(&full.config)) {
                Some(name) => provenance::set(&full.config, &name),
                None => provenance::strip(&full.config),
            };
        }
        Ok(())
    }

    /// Open the current presets directory in the system file explorer.
    pub fn open_presets_dir(&self) -> Result<(), String> {
        let dir = self.inner.lock().unwrap().presets_dir.clone();
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        #[cfg(windows)]
        std::process::Command::new("explorer")
            .arg(&dir)
            .spawn()
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// A clone of the core manager. Always available — without Equalizer APO it
    /// operates on the private fallback config dir (see [`build_inner`]).
    fn manager(&self) -> CoreManager {
        self.inner.lock().unwrap().manager.clone()
    }

    pub fn status(&self) -> ApoStatus {
        let (output_state, output_name) = self.apo_output.lock().unwrap().clone();
        let inner = self.inner.lock().unwrap();
        match &inner.apo_error {
            None => ApoStatus {
                installed: true,
                config_path: Some(inner.manager.install().config_file().display().to_string()),
                error: None,
                output_state,
                output_name,
            },
            // The fallback config path isn't APO's, so it isn't reported.
            Some(e) => ApoStatus {
                installed: false,
                config_path: None,
                error: Some(e.clone()),
                output_state,
                output_name,
            },
        }
    }

    pub fn list_presets(&self) -> Result<Vec<String>, String> {
        self.manager().list_presets().map_err(|e| e.to_string())
    }

    /// The active preset, served from the cache when known. Used by the tray
    /// (rebuilt after every command), so it avoids re-scanning the library each
    /// time. A miss falls back to a disk re-derive.
    pub fn active(&self) -> Option<String> {
        {
            let inner = self.inner.lock().unwrap();
            if let Active::Known(a) = &inner.active {
                return a.clone();
            }
        }
        self.redetect_active()
    }

    /// Re-derive the active preset from the live `config.txt` (catching changes
    /// made by another tool) and refresh the cache. The frontend calls this on
    /// reload/focus, so external edits are still picked up.
    pub fn redetect_active(&self) -> Option<String> {
        let derived = self.derive_active();
        self.inner.lock().unwrap().active = Active::Known(derived.clone());
        derived
    }

    /// Compute the active preset from the live config's provenance stamp alone: a
    /// preset the app applied stays "active" while its stamp is present and the
    /// preset still exists (bypass strips the stamp, so a bypassed config reads as
    /// none).
    ///
    /// The stamp, not a content re-scan, is the source of truth. This resolves an
    /// offloaded remainder — whose bands live on the device, not in `config.txt` —
    /// immediately, without waiting for the HID session to engage at startup, and
    /// makes software and hardware-offload output behave identically. Divergence
    /// from the saved preset (an unsaved live edit) is surfaced by the editor's own
    /// dirty state ("Save" / "● live"), not by dropping the active-preset link.
    fn derive_active(&self) -> Option<String> {
        self.manager().active_preset().ok().flatten()
    }

    /// The cached tone overlay (kept in sync by `set_tone`).
    fn tone_cache(&self) -> Tone {
        self.inner.lock().unwrap().tone
    }

    /// Mark the cached active preset stale, so the next read re-derives it from
    /// the live config. Used after any edit that may change what's active.
    fn invalidate_active(&self) {
        self.inner.lock().unwrap().active = Active::Unknown;
    }

    pub fn apply(&self, name: &str) -> Result<(), String> {
        let manager = self.manager();
        let config = self.load_config(name)?;
        // Offload the first X bands to hardware if active; otherwise full software.
        // Preset apply has no sliders → automatic pregain.
        let offloaded = self.offload_apply(&config, Some(name), true, None)?;
        if !offloaded {
            let tone = self.tone_cache();
            manager
                .apply_loaded_preset(name, &config, &tone)
                .map_err(|e| e.to_string())?;
        }
        let mut inner = self.inner.lock().unwrap();
        // Remember the stamped full base so a later bypass/un-bypass restores it.
        inner.wrote_live(offloaded.then(|| provenance::set(&config, name).into()));
        inner.bypassed = false;
        inner.restore = None;
        inner.active = Active::Known(Some(name.to_string()));
        Ok(())
    }

    /// Whether the EQ is currently bypassed (for the UI and tray checkmark).
    pub fn is_bypassed(&self) -> bool {
        self.inner.lock().unwrap().bypassed
    }

    /// Toggle bypass: drop the filters (keeping the preamp), or restore the
    /// preset that was active when bypass began. Shared by the Bypass button,
    /// the tray item, and the global hotkey so all three stay consistent.
    pub fn toggle_bypass(&self) -> Result<(), String> {
        let manager = self.manager();
        let (bypassed, restore) = {
            let inner = self.inner.lock().unwrap();
            (inner.bypassed, inner.restore.clone())
        };
        if bypassed {
            // Un-bypass: re-apply the exact base that was live before bypassing,
            // restoring both the software and (if offloaded) the hardware bands.
            let base = restore.unwrap_or_default();
            let pregain = base.device.map(|d| d.pregain);
            let offloaded = self.offload_apply(&base.config, None, true, pregain)?;
            if !offloaded {
                let tone = self.tone_cache();
                manager
                    .apply_config(&base.for_software(), &tone)
                    .map_err(|e| e.to_string())?;
            }
            let mut inner = self.inner.lock().unwrap();
            // The output may have moved to or off a device since bypass began.
            inner.wrote_live(offloaded.then_some(base));
            inner.bypassed = false;
            inner.restore = None;
            inner.active = Active::Unknown; // the restored config may or may not match a preset
        } else {
            // Capture the full base EQ (tone stripped) so un-bypass restores it
            // exactly — including unsaved edits — then drop the filters from both
            // the software config and (if offloaded) the device.
            let live = manager.base_config().map_err(|e| e.to_string())?;
            let last_full = self.inner.lock().unwrap().last_full.clone();
            // With a device, `live` is only the software remainder.
            let mut full = last_full.unwrap_or_else(|| live.clone().into());
            // Flatten the device's bands, if there is one, then drop the filters in
            // software. Both keep their preamp.
            if let Some(pregain) = self.clear_hardware_eq(true) {
                if let Some(device) = &mut full.device {
                    // As they are: a mode change may have divided it anew.
                    device.pregain = pregain;
                    if let Some(preamp) = live.preamp() {
                        offload::set_master_preamp(&mut full.config, preamp);
                    }
                }
                manager.bypass().map_err(|e| e.to_string())?;
            } else {
                full = full.for_software().into();
                manager
                    .bypass_config(&full.config)
                    .map_err(|e| e.to_string())?;
            }
            let mut inner = self.inner.lock().unwrap();
            inner.bypassed = true;
            inner.restore = Some(full);
            inner.active = Active::Known(None);
        }
        Ok(())
    }

    /// Save what plays as a new preset, which is then the one that plays.
    pub fn capture(&self, name: &str) -> Result<(), String> {
        let manager = self.manager();
        if self.is_bypassed() {
            return manager.capture_current(name).map_err(|e| e.to_string());
        }
        // With a device, `config.txt` has only the software remainder.
        let last_full = self.inner.lock().unwrap().last_full.clone();
        match last_full {
            Some(full) => manager.save_preset(name, &full.for_software()),
            None => manager.capture_current(name),
        }
        .map_err(|e| e.to_string())?;
        // It is saved, so this is no failure: the preset just doesn't show as playing.
        let _ = self.restamp(|_| Some(name.to_string()));
        Ok(())
    }

    /// Delete a preset. Returns the undo handles for the frontend's toast, which
    /// hands them to [`restore_preset`](Self::restore_preset).
    pub fn delete(&self, name: &str) -> Result<fastpeq_core::DeleteReceipt, String> {
        let receipt = self
            .manager()
            .delete_preset(name)
            .map_err(|e| e.to_string())?;
        self.invalidate_active(); // a deleted preset can no longer be "active"
        Ok(receipt)
    }

    pub fn rename(&self, from: &str, to: &str) -> Result<(), String> {
        self.manager()
            .rename_preset(from, to)
            .map_err(|e| e.to_string())?;
        let _ = self.load_config(to); // so that `loaded` has the new name
        // It is renamed, so this is no failure: the preset just doesn't show as playing.
        let _ = self.restamp(|playing| match playing {
            Some(name) if name == from => Some(to.to_string()),
            // What plays is of a deleted preset, whose name this one has now.
            Some(name) if name == to => None,
            playing => playing,
        });
        Ok(())
    }

    /// Undo a preset delete: its exact file and its variants come back.
    pub fn restore_preset(
        &self,
        name: &str,
        receipt: &fastpeq_core::DeleteReceipt,
    ) -> Result<(), String> {
        self.manager()
            .restore_preset(name, receipt)
            .map_err(|e| e.to_string())?;
        self.invalidate_active(); // the restored preset may (re)match the live stamp
        Ok(())
    }

    /// A preset's history revisions, newest first (for the history browser).
    pub fn preset_history(&self, name: &str) -> Result<Vec<fastpeq_core::Revision>, String> {
        self.manager()
            .preset_history(name)
            .map_err(|e| e.to_string())
    }

    /// One revision, parsed — the history browser's preview ghost.
    pub fn get_revision(&self, name: &str, id: &str) -> Result<Config, String> {
        self.manager()
            .load_revision(name, id)
            .map_err(|e| e.to_string())
    }

    /// Revision counts per preset — the preset list's "vN" badges (the current
    /// content is version `count + 1`).
    pub fn preset_versions(&self) -> Result<BTreeMap<String, usize>, String> {
        self.manager().history_counts().map_err(|e| e.to_string())
    }

    /// Set (or clear, with an empty string) a revision's user tag.
    pub fn set_revision_tag(&self, name: &str, id: &str, tag: &str) -> Result<(), String> {
        self.manager()
            .set_revision_tag(name, id, tag)
            .map_err(|e| e.to_string())
    }

    /// Hide a history revision while preserving its snapshot file in the
    /// history archive.
    pub fn delete_revision(&self, name: &str, id: &str) -> Result<(), String> {
        self.manager()
            .delete_revision(name, id)
            .map_err(|e| e.to_string())
    }

    /// Load a preset as a structured config (for the parametric editor).
    pub fn load_config(&self, name: &str) -> Result<Config, String> {
        let config = self
            .manager()
            .load_preset(name)
            .map_err(|e| e.to_string())?;
        let mut inner = self.inner.lock().unwrap();
        inner.loaded.insert(name.to_string(), config.clone());
        Ok(config)
    }

    /// Save a structured config back to a preset.
    pub fn save_config(&self, name: &str, config: &Config) -> Result<(), String> {
        self.manager()
            .save_preset(name, config)
            .map_err(|e| e.to_string())?;
        let _ = self.load_config(name); // so that `loaded` has the new content
        self.invalidate_active(); // the saved preset may now match the live config
        Ok(())
    }

    /// Live preview: write the given config straight to the live `config.txt`
    /// (with the one-time backup) WITHOUT touching any preset file. Saving the
    /// preset is a separate, explicit action. No tray refresh — it's called
    /// rapidly while dragging, so the tone is taken from the cache (no sidecar read).
    ///
    /// It is `preset`'s from here on, whatever played before, and a bypass ends.
    /// `reassert` marks a write that isn't an edit: the editor bringing the EQ of
    /// `preset` up to date (a derived preamp, the end of an A/B compare). That never
    /// changes which preset plays, as the editor may be showing another one. While
    /// bypassed, it goes into the EQ which comes back later.
    ///
    /// `device` comes with an edit made for software and a device together. The
    /// device may be gone by now, or go later: software then gets the EQ with its
    /// whole preamp.
    pub fn apply_config(
        &self,
        preset: &str,
        config: &Config,
        device: Option<DeviceStage>,
        commit: bool,
        reassert: bool,
    ) -> Result<(), String> {
        if reassert {
            if self.is_bypassed() {
                self.update_bypassed(preset, config, device);
                return Ok(());
            }
            let live = self.manager().current_config().map_err(|e| e.to_string())?;
            if provenance::name(&live).as_deref() != Some(preset) {
                return Ok(());
            }
        }
        let full = FullEq {
            config: provenance::set(config, preset),
            device,
        };
        // `commit` flashes the device (persist). Used by the editor to latch a live
        // edit on a commit-to-apply device (the DHA15), debounced so a drag isn't a
        // flash per frame; ordinary live writes pass `false`.
        let offloaded =
            self.offload_apply(&full.config, None, commit, device.map(|d| d.pregain))?;
        if !offloaded {
            let tone = self.tone_cache();
            self.manager()
                .apply_config(&full.for_software(), &tone)
                .map_err(|e| e.to_string())?;
        }
        let mut inner = self.inner.lock().unwrap();
        inner.wrote_live(offloaded.then_some(full));
        inner.bypassed = false; // a live edit writes real filters
        inner.restore = None;
        // Looked up once, not at every step of a drag.
        if !matches!(&inner.active, Active::Known(Some(name)) if name == preset) {
            inner.active = Active::Unknown;
        }
        Ok(())
    }

    /// Replace the EQ that comes back when bypass ends, if it is `preset`'s: the
    /// editor may be showing another preset than the one that was playing.
    fn update_bypassed(&self, preset: &str, config: &Config, device: Option<DeviceStage>) {
        let offloading = self.hardware_active();
        let mut inner = self.inner.lock().unwrap();
        if let Some(restore) = &mut inner.restore
            && provenance::name(&restore.config).as_deref() == Some(preset)
        {
            let full = FullEq {
                config: provenance::set(config, preset),
                device,
            };
            *restore = if offloading {
                full
            } else {
                full.for_software().into()
            };
        }
    }

    // --- Hardware EQ offload ---------------------------------------------------

    /// Mark the one-time startup offload reconcile as finished, so the UI can drop
    /// its "connecting to hardware" hint. Called once, from the startup thread after
    /// its [`sync_offload`].
    pub fn mark_initial_synced(&self) {
        self.initial_synced.store(true, Ordering::Release);
    }

    /// The current offload status for the UI's hardware panel. A cheap read — the
    /// session is reconciled with the active output by the background reconciler, not
    /// here (this is polled from the UI thread).
    pub fn hardware_status(&self) -> HardwareStatus {
        let enabled = self.offload_enabled();
        let mode = self.offload_mode();
        let reconciled = self.initial_synced.load(Ordering::Acquire);
        let hw = self.hardware.lock().unwrap();
        match hw.as_ref() {
            Some(session) => {
                let rt = session.status();
                HardwareStatus {
                    enabled,
                    // "Active" needs the toggle on AND the worker actually holding
                    // the device: a session can briefly outlive a turn-off until
                    // the reconciler closes it, and a dead worker (device
                    // unplugged, crash) must not read as offloading.
                    active: enabled && rt.connected,
                    reconciled,
                    device: Some(session.descriptor.clone()),
                    version: rt.version,
                    error: rt.error,
                    max_filters: Some(session.profile.max_filters),
                    mode,
                }
            }
            None => HardwareStatus {
                enabled,
                active: false,
                reconciled,
                mode,
                ..Default::default()
            },
        }
    }

    /// The current band-selection mode for hardware offload.
    pub fn offload_mode(&self) -> OffloadMode {
        *self.offload_mode.lock().unwrap()
    }

    /// Set the EQ-routing mode (the panel's 5-way control), persist it, and apply.
    /// `ApoOnly` turns offload off; the others turn it on.
    ///
    /// Opening/closing the device session needs HID enumeration (~1 s), so that's
    /// left to the background reconciler (off the UI thread) — we just invalidate its
    /// cache. A change *between* offloading modes only re-splits, which is cheap, so
    /// we do it inline for an immediate result — or leave it to the end of a bypass,
    /// which splits with the mode of that moment.
    pub fn set_offload_mode(&self, mode: OffloadMode) -> Result<(), String> {
        // Persist first: if the settings write fails, the in-memory mode stays
        // untouched, so the UI never shows a mode that won't survive a restart.
        update_settings(&self.data_dir, |settings| {
            settings.offload_mode = Some(mode);
        })?;
        *self.offload_mode.lock().unwrap() = mode;
        self.undivide_restore();

        // Force the background reconciler to re-evaluate on/off + device next tick.
        *self.last_sync.lock().unwrap() = None;
        if self.hardware_active() && !self.is_bypassed() {
            // Re-split the current EQ with the new mode (no HID enumeration).
            let cached = self.inner.lock().unwrap().last_full.clone();
            let full = match cached {
                Some(f) => f,
                None => self
                    .manager()
                    .base_config()
                    .map_err(|e| e.to_string())?
                    .into(),
            };
            let offloaded = mode != OffloadMode::ApoOnly
                && self.offload_apply(&full.config, None, true, None)?;
            if !offloaded {
                // Offload is off now, or the device turned out to be gone. One that
                // is still there keeps its part until the reconciler releases it, as
                // `release_device` does: software first.
                self.manager()
                    .apply_config(&full.for_software(), &self.tone_cache())
                    .map_err(|e| e.to_string())?;
            }
            self.inner
                .lock()
                .unwrap()
                .wrote_live(offloaded.then_some(full));
            self.invalidate_active();
        }
        Ok(())
    }

    /// Whether offload is on at all (any mode other than `ApoOnly`).
    fn offload_enabled(&self) -> bool {
        self.offload_mode() != OffloadMode::ApoOnly
    }

    fn hardware_active(&self) -> bool {
        self.hardware.lock().unwrap().is_some()
    }

    /// The positions (among `config`'s filters, in document order) that would be
    /// offloaded to the device right now — for the editor's per-band indicator.
    /// Empty when offload is off.
    pub fn offload_selection(&self, config: &Config) -> Vec<usize> {
        let mode = self.offload_mode();
        let hw = self.hardware.lock().unwrap();
        match hw.as_ref() {
            Some(session) => offload::selected_filter_positions(config, &session.profile, mode),
            None => Vec::new(),
        }
    }

    /// When hardware offload is active, split `full` (a base EQ), push the hardware
    /// bands to the worker, and write the software remainder to APO. Returns whether
    /// offload was active (and thus handled the write). `stamp` forces the
    /// provenance preset name (preset apply); `None` carries it like a live edit;
    /// `commit` saves the device's flash.
    ///
    /// If the worker has died (the channel send fails), the dead session is dropped
    /// and this returns `false`, so the caller falls back to writing the full EQ to
    /// software — the offloaded bands aren't lost.
    /// `device_pregain` (dB, `≤ 0`), when `Some`, overrides the auto device pregain
    /// and signals that the caller (the editor's two preamp sliders) owns both
    /// stages: the software master preamp in `full` is used as-is and the mode-3
    /// auto-recompute is skipped. `None` keeps the automatic behavior (used by the
    /// tray/preset/hotkey paths, which have no sliders).
    fn offload_apply(
        &self,
        full: &Config,
        stamp: Option<&str>,
        commit: bool,
        device_pregain: Option<f64>,
    ) -> Result<bool, String> {
        let mode = self.offload_mode();
        let bypassed = self.is_bypassed();
        let there = {
            let hw = self.hardware.lock().unwrap();
            let Some(session) = hw.as_ref() else {
                return Ok(false);
            };
            let split = offload::split(full, &session.profile, mode);
            let pregain = device_pregain.unwrap_or(split.hw_pregain);
            let mut sw = match stamp {
                Some(name) => provenance::set(&split.software, name),
                None => split.software,
            };
            // Hardware-only keeps APO a pass-through: the split already stripped
            // every preamp/filter, and the tone overlay is withheld too (a flat
            // tone composes to nothing) — the knobs' values stay persisted and
            // return when the mode or output changes.
            let tone = if mode == OffloadMode::HardwareOnly {
                Tone::default()
            } else {
                self.tone_cache()
            };
            // Minimize-preamp mode: set APO's master preamp to the auto-preamp
            // value over the remaining software bands *and* the tone overlay, so
            // what's left to APO can't clip while its preamp stays near 0 (the
            // boosts' headroom is on the device). Skipped when the editor supplies
            // an explicit pregain — then its APO slider already set the preamp.
            if mode == OffloadMode::MinimizePreamp && device_pregain.is_none() {
                let preamp = offload::auto_preamp(&sw, &tone);
                offload::set_master_preamp(&mut sw, preamp);
            }
            let write = || {
                self.manager()
                    .apply_config(&sw, &tone)
                    .map_err(|e| e.to_string())
            };

            // Software and the device don't change at the same moment. A device
            // that gets quieter goes first, one that gets louder last. In between,
            // the sound is then never louder than both before and after, whatever
            // software does and whichever of the two is slower.
            let before = session.pregain();
            let push = |bands, pregain| {
                // Some devices play only what is in their flash, and a bypass has
                // emptied that.
                if commit || (bypassed && session.profile.commit_to_apply) {
                    session.push_commit(bands, pregain)
                } else {
                    session.push_live(bands, pregain)
                }
            };
            // Whether the device has everything so far. Waiting for it on every
            // write would hold up a drag, but the end of a bypass can.
            let arrived = || match bypassed.then(|| session.settle(SETTLE_TIMEOUT)) {
                None | Some(Ok(true)) => Ok(true),
                Some(Ok(false)) => {
                    Err("The EQ device takes too long to answer. Still bypassed.".to_string())
                }
                Some(Err(_)) => Ok(false),
            };
            let write_after = |there: bool| {
                if there {
                    write()?;
                }
                Ok(there)
            };
            if pregain < before {
                if push(split.hw, pregain).is_err() {
                    false
                } else {
                    let done = arrived().and_then(write_after);
                    if done.is_err() && bypassed {
                        // The bypass goes on, on the device too.
                        let _ = push(Vec::new(), before);
                    }
                    done?
                }
            } else {
                // It may still be on its way down to `before`.
                arrived().and_then(write_after)? && push(split.hw, pregain).is_ok()
            }
        };
        if !there {
            self.clear_hardware_session();
        }
        Ok(there)
    }

    /// Take every band off the device without stopping the worker, in its flash too
    /// with `commit`. Its pregain stays, and is returned, so that a bypass is as
    /// loud as the EQ. `None` when there is no device, or not any more.
    fn clear_hardware_eq(&self, commit: bool) -> Option<f64> {
        let kept = {
            let hw = self.hardware.lock().unwrap();
            hw.as_ref()?.push_flat(commit)
        };
        if kept.is_err() {
            self.clear_hardware_session();
        }
        kept.ok()
    }

    /// Stop and drop the worker (e.g. after a disconnect). Does not touch APO.
    fn clear_hardware_session(&self) {
        let prev = self.hardware.lock().unwrap().take();
        if let Some(prev) = prev {
            prev.stop();
        }
        // Force the next reconcile to re-evaluate (the session no longer matches the
        // cached target — e.g. the worker died but the output is unchanged).
        *self.last_sync.lock().unwrap() = None;
    }

    pub fn categories(&self) -> Result<BTreeMap<String, Category>, String> {
        self.manager().categories().map_err(|e| e.to_string())
    }

    pub fn set_category(&self, name: &str, category: Option<Category>) -> Result<(), String> {
        self.manager()
            .set_category(name, category)
            .map_err(|e| e.to_string())
    }

    // --- Variants (sub-presets) ------------------------------------------------
    //
    // These only touch preset files and the `.variants.json` sidecar, never the
    // live config: the active preset is stamp-based, so its cache stays valid
    // (the frontend applies the preset itself after a select/create).

    /// Every preset's variants with its selection; presets without any are absent.
    pub fn preset_variants(&self) -> Result<BTreeMap<String, fastpeq_core::VariantSet>, String> {
        self.manager().variant_sets().map_err(|e| e.to_string())
    }

    /// Add a variant copied from the preset's current content, and select it.
    pub fn create_variant(&self, name: &str, variant: &str) -> Result<(), String> {
        self.manager()
            .create_variant(name, variant)
            .map_err(|e| e.to_string())
    }

    /// Make `variant` the one the preset file mirrors.
    pub fn select_variant(&self, name: &str, variant: &str) -> Result<(), String> {
        self.manager()
            .select_variant(name, variant)
            .map_err(|e| e.to_string())
    }

    /// Delete a variant; returns its undo handle (its archived file).
    pub fn delete_variant(&self, name: &str, variant: &str) -> Result<Option<String>, String> {
        self.manager()
            .delete_variant(name, variant)
            .map_err(|e| e.to_string())
    }

    /// Undo a variant delete (the caller re-selects it if it was selected).
    pub fn restore_variant(&self, name: &str, variant: &str, handle: &str) -> Result<(), String> {
        self.manager()
            .restore_variant(name, variant, handle)
            .map_err(|e| e.to_string())
    }

    pub fn rename_variant(&self, name: &str, from: &str, to: &str) -> Result<(), String> {
        self.manager()
            .rename_variant(name, from, to)
            .map_err(|e| e.to_string())
    }

    /// The active preset as the tray names it: "<name> · <variant> pads" when
    /// the preset has a selected variant and the window shows sub-presets (the
    /// Settings switch), worded as the window words it; else just the name.
    pub fn active_label(&self) -> Option<String> {
        let name = self.active()?;
        let manager = self.manager();
        let Some(variant) = manager
            .selected_variant(&name)
            .filter(|_| self.sub_presets_shown())
        else {
            return Some(name);
        };
        let category = manager.categories().ok().and_then(|mut m| m.remove(&name));
        Some(
            match fastpeq_core::category::variant_noun(category.as_deref()) {
                Some(noun) => format!("{name} · {variant} {noun}"),
                None => format!("{name} · {variant}"),
            },
        )
    }

    /// The frontend's "Enable sub-presets" preference (default on) — the one
    /// UI-state value the backend peeks at, tolerantly, so the tray hides
    /// variants when the window does. Anything unreadable reads as on.
    fn sub_presets_shown(&self) -> bool {
        self.ui_state("prefs")
            .ok()
            .flatten()
            .and_then(|json| serde_json::from_str::<serde_json::Value>(&json).ok())
            .and_then(|prefs| prefs.get("subPresets")?.as_bool())
            .unwrap_or(true)
    }

    /// The cached tone overlay (the sidecar is its persistence layer).
    pub fn tone(&self) -> Result<Tone, String> {
        Ok(self.tone_cache())
    }

    /// Update the global tone overlay, persist it, re-apply it to the live
    /// config, and refresh the cache.
    ///
    /// While hardware-only offload is engaged the overlay is persisted but NOT
    /// laid into the live config — `config.txt` stays flat (the UI disables the
    /// knobs; this guard keeps a stray call, e.g. a hotkey racing a mode change,
    /// from breaking the pass-through invariant). The values take effect again
    /// when the mode or the active output changes. Likewise while bypassed: they
    /// take effect when bypass ends.
    pub fn set_tone(&self, tone: &Tone) -> Result<(), String> {
        let manager = self.manager();
        let hardware_only =
            self.hardware_active() && self.offload_mode() == OffloadMode::HardwareOnly;
        if self.is_bypassed() || hardware_only {
            manager.save_tone(tone).map_err(|e| e.to_string())?;
        } else {
            manager.set_tone(tone).map_err(|e| e.to_string())?;
        }
        let was = std::mem::replace(&mut self.inner.lock().unwrap().tone, *tone);
        if (was.bass, was.mid, was.treble) != (tone.bass, tone.mid, tone.treble) {
            self.undivide_restore();
        }
        Ok(())
    }

    pub fn import_peace_presets(&self) -> Result<ImportReport, String> {
        let report = self
            .manager()
            .import_presets_from_config_dir()
            .map_err(|e| e.to_string())?;
        self.invalidate_active();
        Ok(report)
    }

    pub fn import_peace_files(&self, paths: Vec<String>) -> Result<ImportReport, String> {
        let paths: Vec<PathBuf> = paths.into_iter().map(PathBuf::from).collect();
        let report = self
            .manager()
            .import_peace_files(&paths)
            .map_err(|e| e.to_string())?;
        self.invalidate_active();
        Ok(report)
    }

    // --- Hotkey bindings: a UI state document with dedicated commands ---------
    // (they predate `load_ui_state`/`save_ui_state`; the storage and validation
    // are the shared allowlist mechanism below).

    /// The persisted hotkey bindings, or `None` when none have been saved yet.
    /// The backend never interprets the document — the frontend owns the schema.
    pub fn hotkey_bindings(&self) -> Result<Option<String>, String> {
        self.ui_state("hotkeys")
    }

    /// Persist the hotkey bindings atomically to `hotkeys.json`.
    ///
    /// Bindings used to live only in the WebView's localStorage, which sits in a
    /// browser profile shared by the installed app and any debug build run
    /// directly, and which an unclean shutdown can silently discard — real user
    /// data was lost that way once. A file in the app data dir survives all of
    /// that.
    pub fn set_hotkey_bindings(&self, json: &str) -> Result<(), String> {
        self.set_ui_state("hotkeys", json)
    }

    // --- UI state documents: opaque JSON owned by the frontend's stores -------

    /// A persisted UI state document, or `None` when it has never been saved. A
    /// file that exists but can't be read is an error, never `None`: the stores
    /// answer `None` by writing a first version of the file.
    /// Like the hotkey bindings, the backend never interprets the content — it
    /// only rejects keys outside the allowlist. (The one tolerant exception is
    /// the tray's read of the sub-presets switch, `sub_presets_shown`.)
    pub fn ui_state(&self, key: &str) -> Result<Option<String>, String> {
        ui_state_shape(key)?;
        match std::fs::read_to_string(ui_state_path(&self.data_dir, key)) {
            Ok(json) => Ok(Some(json)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(format!("could not read {key}.json: {e}")),
        }
    }

    /// Persist a UI state document atomically to `<key>.json`.
    ///
    /// These documents used to live only in the WebView's localStorage, which an
    /// unclean shutdown can silently discard (hotkey bindings were really lost
    /// that way once — see [`AppState::set_hotkey_bindings`]). A file in the app
    /// data dir survives that. The content is opaque, but each key's document
    /// must at least have the right top-level JSON type so a confused caller
    /// can't replace the file with garbage. A damaged file is kept (see
    /// [`write_json`]): imported measurements can't be made again from here.
    pub fn set_ui_state(&self, key: &str, json: &str) -> Result<(), String> {
        validate_ui_state(key, json)?;
        write_json_text::<serde_json::Value>(&ui_state_path(&self.data_dir, key), json)
            .map_err(|e| e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use fastpeq_core::{Filter, HwBand, Line};

    // --- Bypass ---------------------------------------------------------------

    /// A throwaway data dir under the OS temp dir, removed on drop.
    struct TempDir(PathBuf);

    impl TempDir {
        fn new(tag: &str) -> Self {
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let dir = std::env::temp_dir().join(format!(
                "fastpeq-state-{tag}-{}-{nanos}",
                std::process::id()
            ));
            std::fs::create_dir_all(&dir).unwrap();
            TempDir(dir)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// The app's state over `dir`, which stands in for both the data dir and
    /// Equalizer APO's config dir. No device, offload set to `mode`.
    fn app(dir: &TempDir, mode: OffloadMode) -> AppState {
        AppState {
            data_dir: dir.0.clone(),
            inner: Mutex::new(build_inner(&dir.0, dir.0.join("presets"))),
            hardware: Mutex::new(None),
            offload_mode: Mutex::new(mode),
            last_sync: Mutex::new(None),
            apo_output: Mutex::new((ApoOutputState::Unknown, None)),
            sync_guard: Mutex::new(()),
            initial_synced: AtomicBool::new(false),
        }
    }

    /// What a [`FakeDevice`] was told to run, and whether it went to its flash.
    #[derive(Clone)]
    struct Push {
        bands: Vec<HwBand>,
        pregain: f64,
        commit: bool,
    }

    /// Everything a [`FakeDevice`] was told to run, oldest first.
    type Pushes = std::sync::Arc<Mutex<Vec<Push>>>;

    /// An EQ device that takes every push until it is `broken`. It starts out with
    /// an EQ of its own, as one does that was flashed in an earlier session.
    struct FakeDevice {
        pushes: Pushes,
        broken: std::sync::Arc<AtomicBool>,
    }

    impl hardware::HardwareEq for FakeDevice {
        fn push(&mut self, bands: &[HwBand], pregain: f64, commit: bool) -> Result<(), String> {
            if self.broken.load(Ordering::SeqCst) {
                return Err("unplugged".into());
            }
            self.pushes.lock().unwrap().push(Push {
                bands: bands.to_vec(),
                pregain,
                commit,
            });
            Ok(())
        }
        fn pull(&mut self) -> Result<Vec<HwBand>, String> {
            Ok(self.pushes.lock().unwrap().last().cloned().unwrap().bands)
        }
        fn version(&mut self) -> Result<String, String> {
            Ok("fake".into())
        }
    }

    /// A session on a [`FakeDevice`] with room for two bands.
    fn device() -> (HardwareSession, Pushes) {
        device_with(false)
    }

    fn device_with(commit_to_apply: bool) -> (HardwareSession, Pushes) {
        let pushes = own_eq();
        let device = FakeDevice {
            pushes: pushes.clone(),
            broken: Default::default(),
        };
        (start(commit_to_apply, move || Ok(Box::new(device))), pushes)
    }

    /// A session on a [`FakeDevice`] that fails every push once the flag is set.
    fn breakable_device() -> (HardwareSession, std::sync::Arc<AtomicBool>) {
        let broken = std::sync::Arc::new(AtomicBool::new(false));
        let device = FakeDevice {
            pushes: own_eq(),
            broken: broken.clone(),
        };
        (start(false, move || Ok(Box::new(device))), broken)
    }

    /// The EQ a device comes with.
    fn own_eq() -> Pushes {
        let own = HwBand {
            kind: fastpeq_core::HwFilterType::Peak,
            freq: 60.0,
            gain: 9.0,
            q: 1.0,
        };
        std::sync::Arc::new(Mutex::new(vec![Push {
            bands: vec![own],
            pregain: 0.0,
            commit: false,
        }]))
    }

    /// A session with room for two bands, on the device that `open` returns.
    fn start(
        commit_to_apply: bool,
        open: impl FnOnce() -> Result<Box<dyn hardware::HardwareEq>, String> + Send + 'static,
    ) -> HardwareSession {
        let descriptor = DetectedDevice {
            id: "fake".into(),
            name: "Fake DAC".into(),
            manufacturer: String::new(),
            model: "Fake DAC".into(),
            max_filters: 2,
            user_pregain: true,
            commit_to_apply,
            commit_delay_ms: 0,
        };
        let profile = fastpeq_core::HardwareProfile {
            max_filters: 2,
            sample_rate: 96_000.0,
            gain_range: (-12.0, 12.0),
            q_range: (0.1, 10.0),
            freq_range: (20.0, 20_000.0),
            supports_low_shelf: true,
            supports_high_shelf: true,
            user_pregain: true,
            commit_to_apply,
            commit_delay_ms: 0,
        };
        HardwareSession::start_with(descriptor, profile, move |_| open())
    }

    /// The bands on the device once every push so far has landed. Ends the session.
    fn device_bands(state: &AppState, pushes: &Pushes) -> Vec<HwBand> {
        if let Some(session) = state.hardware.lock().unwrap().take() {
            session.stop();
        }
        pushes.lock().unwrap().last().cloned().unwrap().bands
    }

    /// A preamp and `gains.len()` peaks: an edit of `HD 600` that no file holds.
    fn unsaved_eq(gains: &[f64]) -> Config {
        let mut lines = vec![Line::Preamp {
            gain: -6.0,
            channel: fastpeq_core::Channel::Both,
        }];
        lines.extend(
            gains
                .iter()
                .enumerate()
                .map(|(i, &gain)| Line::Filter(Filter::peak(100.0 * (i + 1) as f64, gain, 1.0))),
        );
        provenance::set(&Config { lines }, "HD 600")
    }

    fn live_filters(state: &AppState) -> usize {
        state.manager().current_config().unwrap().filters().count()
    }

    // Bugs caught: 0, False positives: 0
    #[test]
    fn bypass_holds_while_leaving_an_offload_device() {
        let dir = TempDir::new("leave");
        let state = app(&dir, OffloadMode::FirstX);
        let (session, _) = device();
        state.engage_device(session);
        let eq = unsaved_eq(&[3.0, 4.0, 5.0]);
        state
            .apply_config("HD 600", &eq, None, false, false)
            .unwrap();
        state.toggle_bypass().unwrap();

        // Offload is off now, so the session closes and software takes over.
        *state.offload_mode.lock().unwrap() = OffloadMode::ApoOnly;
        state.sync_offload();
        assert!(!state.hardware_active());
        assert!(state.is_bypassed());
        assert_eq!(live_filters(&state), 0);

        state.toggle_bypass().unwrap();
        assert_eq!(state.manager().base_config().unwrap(), eq);
    }

    // Bugs caught: 0, False positives: 0
    #[test]
    fn bypass_holds_while_switching_to_an_offload_device() {
        let dir = TempDir::new("engage");
        let state = app(&dir, OffloadMode::FirstX);
        let eq = unsaved_eq(&[3.0, 4.0, 5.0]);
        state
            .apply_config("HD 600", &eq, None, false, false)
            .unwrap();
        state.toggle_bypass().unwrap();

        let (session, pushes) = device();
        state.engage_device(session);
        assert!(state.is_bypassed());
        assert_eq!(live_filters(&state), 0);

        // Ending bypass splits the EQ over both, and remembers the whole of it.
        state.toggle_bypass().unwrap();
        assert_eq!(live_filters(&state), 1);
        assert_eq!(state.full_eq(), Some(eq.into()));

        state.toggle_bypass().unwrap();
        assert_eq!(live_filters(&state), 0);
        assert_eq!(device_bands(&state, &pushes), Vec::new());
        assert!(
            pushes.lock().unwrap()[1].bands.is_empty(),
            "the EQ the device came with must go before anything else"
        );
    }

    /// Picking a device as the output must not erase the EQ in its flash. Only a
    /// device that plays nothing but its flash needs that to go quiet.
    // Bugs caught: 0, False positives: 0
    #[test]
    fn switching_to_a_device_while_bypassed_spares_its_flash() {
        for commit_to_apply in [false, true] {
            let dir = TempDir::new("flash");
            let state = app(&dir, OffloadMode::FirstX);
            state.toggle_bypass().unwrap();

            let (session, pushes) = device_with(commit_to_apply);
            state.engage_device(session);
            state.release_device();
            assert_eq!(device_bands(&state, &pushes), Vec::new());
            let flashed = pushes.lock().unwrap().iter().any(|push| push.commit);
            assert_eq!(flashed, commit_to_apply);
        }
    }

    /// Closing a session can take a while (it may owe the device a flash), and
    /// what the user does meanwhile already goes to software.
    // Bugs caught: 0, False positives: 0
    #[test]
    fn leaving_a_device_keeps_what_software_took_over_meanwhile() {
        let dir = TempDir::new("takeover");
        let state = app(&dir, OffloadMode::FirstX);
        state.save_config("HD 600", &unsaved_eq(&[1.0])).unwrap();
        let live = || state.manager().current_config().unwrap();
        let edit = |gains: &[f64]| {
            state
                .apply_config("HD 600", &unsaved_eq(gains), None, false, false)
                .unwrap();
        };
        let close_session = || state.hardware.lock().unwrap().take().unwrap().stop();

        // Bypass turned off.
        state.engage_device(device().0);
        state.apply("HD 600").unwrap();
        edit(&[2.0, 3.0]);
        state.toggle_bypass().unwrap();
        close_session();
        state.toggle_bypass().unwrap();
        let restored = live();
        state.leave_device();
        assert_eq!(live(), restored);

        // A band edited.
        state.engage_device(device().0);
        state.apply("HD 600").unwrap();
        close_session();
        edit(&[4.0, 5.0]);
        let edited = live();
        state.leave_device();
        assert_eq!(live(), edited);
    }

    // Bugs caught: 0, False positives: 0
    #[test]
    fn switching_to_a_device_keeps_an_unsaved_edit_of_a_preset() {
        let dir = TempDir::new("unsaved");
        let state = app(&dir, OffloadMode::FirstX);
        state.save_config("HD 600", &unsaved_eq(&[1.0])).unwrap();
        state.apply("HD 600").unwrap();
        state
            .apply_config("HD 600", &unsaved_eq(&[4.0, 5.0]), None, false, false)
            .unwrap();

        let gains = |bands: Vec<HwBand>| bands.iter().map(|b| b.gain).collect::<Vec<_>>();
        let (session, pushes) = device();
        state.engage_device(session);
        assert_eq!(gains(device_bands(&state, &pushes)), [4.0, 5.0]);

        // The same for a bypass switched on and off after the session closed.
        state.toggle_bypass().unwrap();
        state.toggle_bypass().unwrap();
        let (session, pushes) = device();
        state.engage_device(session);
        assert_eq!(gains(device_bands(&state, &pushes)), [4.0, 5.0]);
        assert_eq!(state.active().as_deref(), Some("HD 600"));

        // The next run finds only what the device left to software, so it has to
        // go by the preset.
        let state = app(&dir, OffloadMode::FirstX);
        let (session, pushes) = device();
        state.engage_device(session);
        assert_eq!(gains(device_bands(&state, &pushes)), [1.0]);
    }

    /// `eq` as the editor sends it when a device carries 4.5 dB of its preamp.
    fn split_edit(eq: &Config) -> (Config, Option<DeviceStage>) {
        let mut software = eq.clone();
        let total_preamp = eq.preamp().unwrap();
        offload::set_master_preamp(&mut software, total_preamp + 4.5);
        let device = DeviceStage {
            pregain: -4.5,
            total_preamp,
        };
        (software, Some(device))
    }

    // Bugs caught: 0, False positives: 0
    #[test]
    fn leaving_a_device_gives_software_the_whole_preamp() {
        for bypassed in [false, true] {
            let dir = TempDir::new("whole-preamp");
            let state = app(&dir, OffloadMode::FirstX);
            state.engage_device(device().0);
            let eq = unsaved_eq(&[3.0, 4.0, 5.0]);
            let (edit, stage) = split_edit(&eq);
            state
                .apply_config("HD 600", &edit, stage, false, false)
                .unwrap();
            let live = || state.manager().base_config().unwrap();
            assert_eq!(live().preamp(), Some(-1.5));
            // Nothing the device stays engaged through may lose track of the rest.
            state.toggle_bypass().unwrap();
            state.toggle_bypass().unwrap();
            state.set_offload_mode(OffloadMode::LargestChange).unwrap();
            state.engage_device(device().0);
            assert_eq!(live().preamp(), Some(-1.5));

            if bypassed {
                state.toggle_bypass().unwrap();
            }
            *state.offload_mode.lock().unwrap() = OffloadMode::ApoOnly;
            state.sync_offload();
            if bypassed {
                assert_eq!(live_filters(&state), 0);
                assert_eq!(live().preamp(), eq.preamp());
                state.toggle_bypass().unwrap();
            }
            assert_eq!(live(), eq);
        }
    }

    /// The window learns a moment later than the backend that the device is gone.
    // Bugs caught: 0, False positives: 0
    #[test]
    fn an_edit_split_for_a_device_that_just_left_plays_whole_in_software() {
        let dir = TempDir::new("late-split");
        let state = app(&dir, OffloadMode::FirstX);
        let eq = unsaved_eq(&[3.0, 4.0]);
        let (edit, stage) = split_edit(&eq);
        state
            .apply_config("HD 600", &edit, stage, false, false)
            .unwrap();
        assert_eq!(state.manager().base_config().unwrap(), eq);
    }

    /// Software's preamp plus the pregain a device was last sent.
    fn total_preamp(state: &AppState, pushes: &Pushes) -> f64 {
        let hw = state.hardware.lock().unwrap();
        assert!(hw.as_ref().unwrap().settle(3 * SETTLE_TIMEOUT).unwrap());
        let live = state.manager().current_config().unwrap();
        live.preamp().unwrap_or(0.0) + pushes.lock().unwrap().last().unwrap().pregain
    }

    // Bugs caught: 0, False positives: 0
    #[test]
    fn bypass_on_a_device_is_as_loud_as_the_eq() {
        for mode in [
            OffloadMode::FirstX,
            OffloadMode::MinimizePreamp,
            OffloadMode::HardwareOnly,
        ] {
            let dir = TempDir::new("pregain");
            let state = app(&dir, mode);
            let (session, pushes) = device();
            state.engage_device(session);
            // A preset, whose bands set the pregain, then an edit, where it is the
            // editor's.
            state.save_config("HD 600", &unsaved_eq(&[3.0])).unwrap();
            state.apply("HD 600").unwrap();
            for edit in [false, true] {
                if edit {
                    let (edit, stage) = split_edit(&unsaved_eq(&[3.0, 4.0, 5.0]));
                    state
                        .apply_config("HD 600", &edit, stage, false, false)
                        .unwrap();
                }
                let eq = total_preamp(&state, &pushes);
                assert!(pushes.lock().unwrap().last().unwrap().pregain < -2.9);
                state.toggle_bypass().unwrap();
                assert_eq!(total_preamp(&state, &pushes), eq, "{mode:?}");
                assert!(pushes.lock().unwrap().last().unwrap().bands.is_empty());
                state.toggle_bypass().unwrap();
                assert_eq!(total_preamp(&state, &pushes), eq, "{mode:?}");
            }
        }
    }

    /// An A/B compare plays the saved version, or the edit at a matched preamp.
    /// When it ends while bypassed, by a save or by leaving the editor, that must
    /// not be what comes back.
    // Bugs caught: 0, False positives: 0
    #[test]
    fn bypass_ends_with_what_the_editor_put_in_place_meanwhile() {
        for on_device in [false, true] {
            let dir = TempDir::new("meanwhile");
            let state = app(&dir, OffloadMode::FirstX);
            if on_device {
                state.engage_device(device().0);
            }
            state.save_config("HD 600", &unsaved_eq(&[1.0])).unwrap();
            state.save_config("HE 400", &unsaved_eq(&[2.0])).unwrap();
            state.apply("HD 600").unwrap();
            let mut audition = unsaved_eq(&[1.0]);
            offload::set_master_preamp(&mut audition, -9.0);
            state
                .apply_config("HD 600", &audition, None, false, false)
                .unwrap();
            state.toggle_bypass().unwrap();

            let eq = unsaved_eq(&[3.0, 4.0, 5.0]);
            let (edit, stage) = split_edit(&eq);
            let reassert = |preset| {
                state
                    .apply_config(preset, &edit, stage, false, true)
                    .unwrap();
            };
            // Another preset in the editor has no say in it.
            reassert("HE 400");
            state.toggle_bypass().unwrap();
            assert_eq!(state.full_eq().unwrap().config.preamp(), Some(-9.0));
            state.toggle_bypass().unwrap();

            reassert("HD 600");
            assert!(state.is_bypassed());
            assert_eq!(live_filters(&state), 0);
            state.toggle_bypass().unwrap();
            let full = state.full_eq().unwrap();
            assert_eq!(full.for_software(), eq);
            assert_eq!(live_filters(&state), if on_device { 1 } else { 3 });
            assert_eq!(state.active().as_deref(), Some("HD 600"));
        }
    }

    // Bugs caught: 0, False positives: 0
    #[test]
    fn a_broken_connection_leaves_the_whole_eq_to_software() {
        let eq = unsaved_eq(&[3.0, 4.0, 5.0]);
        let (edit, stage) = split_edit(&eq);
        let lose_connection = |tag: &str| {
            let dir = TempDir::new(tag);
            let state = app(&dir, OffloadMode::FirstX);
            let (session, broken) = breakable_device();
            state.engage_device(session);
            state
                .apply_config("HD 600", &edit, stage, false, false)
                .unwrap();
            let hw = state.hardware.lock().unwrap();
            let session = hw.as_ref().unwrap();
            assert!(session.settle(SETTLE_TIMEOUT).unwrap());
            broken.store(true, Ordering::SeqCst);
            session.push_live(Vec::new(), -9.0).unwrap(); // not what it has
            assert!(session.settle(SETTLE_TIMEOUT).is_err());
            drop(hw);
            (dir, state)
        };
        let live = |state: &AppState| state.manager().base_config().unwrap();

        for mode in [OffloadMode::ApoOnly, OffloadMode::LargestChange] {
            let (_dir, state) = lose_connection("broken-mode");
            state.set_offload_mode(mode).unwrap();
            assert_eq!(live(&state), eq, "{mode:?}");
            state.sync_offload();
            assert_eq!(live(&state), eq, "{mode:?}");
        }

        let (_dir, state) = lose_connection("broken-bypass");
        state.toggle_bypass().unwrap();
        assert_eq!(live(&state).preamp(), eq.preamp());
        state.toggle_bypass().unwrap();
        assert_eq!(live(&state), eq);
    }

    // Bugs caught: 1, False positives: 0
    #[test]
    fn moving_to_a_device_that_does_not_open_leaves_the_whole_eq_to_software() {
        for bypassed in [false, true] {
            let dir = TempDir::new("no-open");
            let state = app(&dir, OffloadMode::FirstX);
            state.engage_device(device().0);
            let eq = unsaved_eq(&[3.0, 4.0, 5.0]);
            let (edit, stage) = split_edit(&eq);
            state
                .apply_config("HD 600", &edit, stage, false, false)
                .unwrap();
            if bypassed {
                state.toggle_bypass().unwrap();
            }

            state.release_device();
            let busy = start(false, || Err("busy".into()));
            busy.wait_ready(std::time::Duration::from_secs(3));
            state.engage_device(busy);
            assert!(!state.hardware_active(), "nothing to offload to");
            let live = || state.manager().base_config().unwrap();
            if bypassed {
                assert_eq!(live().preamp(), eq.preamp());
                state.toggle_bypass().unwrap();
            }
            assert_eq!(live(), eq);
        }
    }

    /// What a [`ListeningDevice`] hears: the total preamp around every change it
    /// makes, with software as it is at that moment.
    struct Ear {
        config_file: PathBuf,
        bands: usize,
        pregain: f64,
        heard: Vec<f64>,
        /// Whether the device keeps us waiting for now.
        busy: bool,
        /// How often it wrote its flash.
        flashed: usize,
    }

    impl Ear {
        fn new(state: &AppState) -> Self {
            Ear {
                config_file: state.manager().install().config_file(),
                bands: 0,
                pregain: 0.0,
                heard: Vec::new(),
                busy: false,
                flashed: 0,
            }
        }
        fn now(&self) -> f64 {
            let software = std::fs::read_to_string(&self.config_file).unwrap();
            fastpeq_core::parse(&software).preamp().unwrap_or(0.0) + self.pregain
        }
    }

    /// A device as slow as a real one.
    struct ListeningDevice(std::sync::Arc<Mutex<Ear>>);

    impl hardware::HardwareEq for ListeningDevice {
        fn push(&mut self, bands: &[HwBand], pregain: f64, commit: bool) -> Result<(), String> {
            std::thread::sleep(std::time::Duration::from_millis(100));
            while self.0.lock().unwrap().busy {
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            let mut ear = self.0.lock().unwrap();
            ear.bands = bands.len();
            ear.flashed += usize::from(commit);
            for pregain in [ear.pregain, pregain] {
                ear.pregain = pregain;
                let total = ear.now();
                ear.heard.push(total);
            }
            Ok(())
        }
        fn pull(&mut self) -> Result<Vec<HwBand>, String> {
            Ok(Vec::new())
        }
        fn version(&mut self) -> Result<String, String> {
            Ok("fake".into())
        }
    }

    /// Wait until the device, if there is one, has everything.
    fn settle(state: &AppState) {
        if let Some(session) = state.hardware.lock().unwrap().as_ref() {
            assert!(session.settle(3 * SETTLE_TIMEOUT).unwrap());
        }
    }

    /// The saved version of an A/B compare, whose bands need no pregain, then a
    /// bypass during which the editor goes back to the edit.
    fn bypass_a_compare_and_leave_it(state: &AppState) {
        let mut saved = unsaved_eq(&[-3.0, -4.0, 5.0]);
        offload::set_master_preamp(&mut saved, -9.0);
        state
            .apply_config("HD 600", &saved, None, false, false)
            .unwrap();
        state.toggle_bypass().unwrap();
        let (edit, stage) = split_edit(&unsaved_eq(&[3.0, 4.0, 5.0]));
        state
            .apply_config("HD 600", &edit, stage, false, true)
            .unwrap();
    }

    /// Software follows a write at once and a device a moment later. In between,
    /// the preamp must not be higher than both before and after.
    // Bugs caught: 0, False positives: 0
    #[test]
    fn the_volume_never_jumps_up_on_the_way() {
        type Step = fn(&AppState);
        let edit: Step = |state| {
            let (edit, stage) = split_edit(&unsaved_eq(&[3.0, 4.0, 5.0]));
            state
                .apply_config("HD 600", &edit, stage, false, false)
                .unwrap();
        };
        let bypass: Step = |state| state.toggle_bypass().unwrap();
        let offload_off: Step = |state| {
            state.set_offload_mode(OffloadMode::ApoOnly).unwrap();
            state.sync_offload();
        };
        let cases: [(&str, &[Step], Step); 5] = [
            ("bypass", &[edit], bypass),
            ("bypass off", &[edit, bypass], bypass),
            (
                "bypass off after a compare",
                &[bypass_a_compare_and_leave_it],
                bypass,
            ),
            ("offload off", &[edit], offload_off),
            ("offload off while bypassed", &[edit, bypass], offload_off),
        ];
        for (name, before, step) in cases {
            let dir = TempDir::new("volume");
            let state = app(&dir, OffloadMode::FirstX);
            state.save_config("HD 600", &unsaved_eq(&[1.0])).unwrap();
            state.apply("HD 600").unwrap();
            let ear = std::sync::Arc::new(Mutex::new(Ear::new(&state)));
            let device = ListeningDevice(ear.clone());
            state.engage_device(start(false, move || Ok(Box::new(device))));
            for step in before {
                step(&state);
            }
            settle(&state);
            let from = ear.lock().unwrap().now();
            ear.lock().unwrap().heard.clear();

            step(&state);
            settle(&state);
            if let Some(session) = state.hardware.lock().unwrap().take() {
                session.stop();
            }
            let ear = ear.lock().unwrap();
            let (to, heard) = (ear.now(), &ear.heard);
            assert!(!heard.is_empty(), "{name}: nothing changed on the device");
            assert!(
                heard.iter().all(|&total| total <= from.max(to) + 1e-9),
                "{name}: {from} -> {heard:?} -> {to}"
            );
        }
    }

    // Bugs caught: 0, False positives: 1
    #[test]
    fn a_bypass_goes_on_when_the_device_takes_too_long_to_end_it() {
        let dir = TempDir::new("too-long");
        let state = app(&dir, OffloadMode::FirstX);
        state.save_config("HD 600", &unsaved_eq(&[1.0])).unwrap();
        state.apply("HD 600").unwrap();
        let ear = std::sync::Arc::new(Mutex::new(Ear::new(&state)));
        let device = ListeningDevice(ear.clone());
        state.engage_device(start(false, move || Ok(Box::new(device))));
        bypass_a_compare_and_leave_it(&state);
        settle(&state);
        let bypassed = {
            let mut ear = ear.lock().unwrap();
            ear.heard.clear(); // the preset before may have been louder
            ear.busy = true;
            ear.now()
        };

        assert!(state.toggle_bypass().is_err());
        assert!(state.is_bypassed());
        ear.lock().unwrap().busy = false;
        settle(&state);
        {
            let ear = ear.lock().unwrap();
            assert_eq!((ear.now(), ear.bands), (bypassed, 0));
            assert!(ear.heard.iter().all(|&total| total <= bypassed));
        }
        state.toggle_bypass().unwrap();
        assert!(!state.is_bypassed());
        settle(&state);
        assert_eq!(ear.lock().unwrap().bands, 2);
        state.clear_hardware_session(); // it reads files that go now
    }

    // Bugs caught: 0, False positives: 0
    #[test]
    fn a_bypass_stays_as_loud_as_it_is_when_the_device_is_left() {
        let dir = TempDir::new("leave-level");
        let state = app(&dir, OffloadMode::FirstX);
        state.save_config("HD 600", &unsaved_eq(&[1.0])).unwrap();
        state.apply("HD 600").unwrap();
        state.engage_device(device().0);
        bypass_a_compare_and_leave_it(&state);
        let live = || state.manager().current_config().unwrap().preamp();
        assert_eq!(live(), Some(-9.0));
        state.release_device();
        assert_eq!(live(), Some(-9.0));
        state.toggle_bypass().unwrap();
        assert_eq!(live(), Some(-6.0));
    }

    /// An edit while bypassed, which only a device that needs it for the sound may
    /// write to its flash. What that held before is the user's.
    // Bugs caught: 0, False positives: 0
    #[test]
    fn an_edit_that_ends_a_bypass_spares_the_flash_of_the_device() {
        for commit_to_apply in [false, true] {
            let dir = TempDir::new("edit-flash");
            let state = app(&dir, OffloadMode::FirstX);
            state.save_config("HD 600", &unsaved_eq(&[1.0])).unwrap();
            state.apply("HD 600").unwrap();
            state.toggle_bypass().unwrap();
            let ear = std::sync::Arc::new(Mutex::new(Ear::new(&state)));
            let device = ListeningDevice(ear.clone());
            state.engage_device(start(commit_to_apply, move || Ok(Box::new(device))));
            settle(&state);
            let flashed = || std::mem::take(&mut ear.lock().unwrap().flashed) > 0;
            flashed();

            let (edit, stage) = split_edit(&unsaved_eq(&[3.0, 4.0, 5.0]));
            ear.lock().unwrap().busy = true;
            assert!(
                state
                    .apply_config("HD 600", &edit, stage, false, false)
                    .is_err()
            );
            assert!(state.is_bypassed());
            ear.lock().unwrap().busy = false;
            settle(&state);
            assert_eq!(flashed(), commit_to_apply);
            state
                .apply_config("HD 600", &edit, stage, false, false)
                .unwrap();
            assert!(!state.is_bypassed());
            assert_eq!(ear.lock().unwrap().bands, 2);
            // A flash that is due is written at the end at the latest.
            state.hardware.lock().unwrap().take().unwrap().stop();
            assert_eq!(flashed(), commit_to_apply);
        }
    }

    /// The pregain is the same as before, so nothing has to wait for the device.
    // Bugs caught: 0, False positives: 0
    #[test]
    fn an_edit_that_ends_a_bypass_plays_on_a_device_that_needs_its_flash() {
        let dir = TempDir::new("edit-plays");
        let state = app(&dir, OffloadMode::FirstX);
        let (session, pushes) = device_with(true);
        state.engage_device(session);
        let (edit, stage) = split_edit(&unsaved_eq(&[3.0, 4.0, 5.0]));
        state
            .apply_config("HD 600", &edit, stage, true, false)
            .unwrap();
        state.toggle_bypass().unwrap();
        settle(&state);
        assert!(pushes.lock().unwrap().last().unwrap().bands.is_empty());
        state
            .apply_config("HD 600", &edit, stage, false, false)
            .unwrap();
        settle(&state);
        let last = pushes.lock().unwrap().last().cloned().unwrap();
        assert_eq!((last.bands.len(), last.commit), (2, true));
    }

    // Bugs caught: 0, False positives: 0
    #[test]
    fn a_bypass_does_not_end_on_a_pregain_that_the_device_does_not_have_yet() {
        let dir = TempDir::new("on-its-way");
        let state = app(&dir, OffloadMode::FirstX);
        let ear = std::sync::Arc::new(Mutex::new(Ear::new(&state)));
        let device = ListeningDevice(ear.clone());
        state.engage_device(start(false, move || Ok(Box::new(device))));
        let (edit, stage) = split_edit(&unsaved_eq(&[3.0, 4.0, 5.0]));
        ear.lock().unwrap().busy = true;
        state
            .apply_config("HD 600", &edit, stage, false, false)
            .unwrap();
        state.toggle_bypass().unwrap();

        // Louder in software, with the pregain the device was sent already.
        let mut louder = edit.clone();
        offload::set_master_preamp(&mut louder, 0.0);
        assert!(
            state
                .apply_config("HD 600", &louder, stage, false, false)
                .is_err()
        );
        assert!(state.is_bypassed());
        let live = || state.manager().current_config().unwrap().preamp();
        assert_eq!(live(), Some(-1.5));

        ear.lock().unwrap().busy = false;
        state
            .apply_config("HD 600", &louder, stage, false, false)
            .unwrap();
        assert_eq!(live(), Some(0.0));
        state.clear_hardware_session(); // it reads files that go now
    }

    /// Run `step` while `config.txt` can't be written.
    fn without_software(state: &AppState, step: impl FnOnce()) {
        let manager = state.manager();
        let no_folder = manager.install().config_file();
        state.inner.lock().unwrap().manager = CoreManager::new(
            manager.install().clone(),
            manager.store().clone(),
            no_folder.join("backup"), // has to be written first, and can't be
        );
        step();
        state.inner.lock().unwrap().manager = manager;
    }

    /// A write to software can take longer than one to the device. This one never
    /// arrives, so whatever the device does before it can be heard.
    // Bugs caught: 0, False positives: 0
    #[test]
    fn the_device_gets_no_louder_before_software_is_down() {
        let dir = TempDir::new("software-first");
        let state = app(&dir, OffloadMode::FirstX);
        let (session, pushes) = device();
        state.engage_device(session);
        let (edit, stage) = split_edit(&unsaved_eq(&[-3.0, -4.0, -5.0]));
        state
            .apply_config("HD 600", &edit, stage, false, false)
            .unwrap();
        state.toggle_bypass().unwrap();
        // The cuts need no pregain, so the end of the bypass moves all of the
        // preamp to software.
        let tone = Tone {
            bass: 1.0,
            ..Tone::default()
        };
        state.set_tone(&tone).unwrap();
        assert_eq!(total_preamp(&state, &pushes), -6.0);
        pushes.lock().unwrap().clear();

        without_software(&state, || assert!(state.toggle_bypass().is_err()));
        assert!(state.is_bypassed());
        settle(&state);
        assert!(pushes.lock().unwrap().iter().all(|p| p.pregain == -4.5));

        state.toggle_bypass().unwrap();
        assert_eq!(total_preamp(&state, &pushes), -6.0);
        assert_eq!(pushes.lock().unwrap().last().unwrap().pregain, 0.0);
    }

    // Bugs caught: 0, False positives: 0
    #[test]
    fn a_bypass_goes_on_when_software_cannot_be_written() {
        let dir = TempDir::new("software-fails");
        let state = app(&dir, OffloadMode::FirstX);
        state.save_config("HD 600", &unsaved_eq(&[1.0])).unwrap();
        state.apply("HD 600").unwrap();
        let (session, pushes) = device();
        state.engage_device(session);
        bypass_a_compare_and_leave_it(&state);
        without_software(&state, || assert!(state.toggle_bypass().is_err()));
        assert!(state.is_bypassed());
        assert_eq!(total_preamp(&state, &pushes), -9.0);
        assert_eq!(device_bands(&state, &pushes), Vec::new());
    }

    /// The editor divided the preamp for the bands that were on the device then.
    // Bugs caught: 0, False positives: 0
    #[test]
    fn bypass_ends_with_a_preamp_for_the_mode_there_is_now() {
        let dir = TempDir::new("mode-end");
        let state = app(&dir, OffloadMode::FirstX);
        let (session, pushes) = device();
        let profile = session.profile.clone();
        state.engage_device(session);
        let eq = unsaved_eq(&[-3.0, -4.0, 8.0]);
        let stage = DeviceStage {
            pregain: 0.0, // enough for the two cuts
            total_preamp: -6.0,
        };
        state
            .apply_config("HD 600", &eq, Some(stage), false, false)
            .unwrap();
        state.toggle_bypass().unwrap();
        state.set_offload_mode(OffloadMode::HardwareOnly).unwrap();
        state.toggle_bypass().unwrap();
        let split = offload::split(&eq, &profile, OffloadMode::HardwareOnly);
        assert!(split.hw_pregain < -5.0);
        assert_eq!(total_preamp(&state, &pushes), split.hw_pregain);
    }

    // Bugs caught: 0, False positives: 0
    #[test]
    fn bypass_holds_through_an_offload_mode_change() {
        let dir = TempDir::new("mode");
        let state = app(&dir, OffloadMode::FirstX);
        let (session, pushes) = device();
        state.engage_device(session);
        let eq = unsaved_eq(&[3.0, 4.0, 5.0]);
        state
            .apply_config("HD 600", &eq, None, false, false)
            .unwrap();
        state.toggle_bypass().unwrap();

        state.set_offload_mode(OffloadMode::MinimizePreamp).unwrap();
        assert!(state.is_bypassed());
        assert_eq!(live_filters(&state), 0);
        assert_eq!(state.full_eq(), Some(eq.into()));
        assert_eq!(device_bands(&state, &pushes), Vec::new());
    }

    // Bugs caught: 0, False positives: 0
    #[test]
    fn tone_change_while_bypassed_waits_for_bypass_to_end() {
        let dir = TempDir::new("tone");
        let state = app(&dir, OffloadMode::ApoOnly);
        let eq = unsaved_eq(&[3.0]);
        state
            .apply_config("HD 600", &eq, None, false, false)
            .unwrap();
        state.toggle_bypass().unwrap();

        let tone = Tone {
            bass: 4.0,
            ..Default::default()
        };
        state.set_tone(&tone).unwrap();
        assert!(state.is_bypassed());
        assert_eq!(live_filters(&state), 0);
        assert_eq!(state.manager().tone().unwrap(), tone); // saved all the same

        state.toggle_bypass().unwrap();
        assert_eq!(live_filters(&state), 2); // the band and the bass shelf
        assert_eq!(state.manager().base_config().unwrap(), eq);
    }

    // Bugs caught: 0, False positives: 0
    #[test]
    fn changing_the_preset_folder_keeps_bypass_and_the_eq_behind_it() {
        let dir = TempDir::new("folder");
        let state = app(&dir, OffloadMode::FirstX);
        let (session, _) = device();
        state.engage_device(session);
        let eq = unsaved_eq(&[3.0, 4.0, 5.0]);
        state
            .apply_config("HD 600", &eq, None, false, false)
            .unwrap();

        // Changed first, bypassed after: the bands on the device aren't lost.
        let folder = |name: &str| dir.0.join(name).to_string_lossy().into_owned();
        state.set_presets_dir(&folder("a")).unwrap();
        state.toggle_bypass().unwrap();
        // Changed while bypassed.
        state.set_presets_dir(&folder("b")).unwrap();
        assert!(state.is_bypassed());

        state.toggle_bypass().unwrap();
        assert!(!state.is_bypassed());
        assert_eq!(state.full_eq(), Some(eq.into()));
        assert_eq!(live_filters(&state), 1);
    }

    /// The EQ that plays once a bypass has ended, whatever preset it is from.
    fn plays(state: &AppState) -> Config {
        let full = {
            let inner = state.inner.lock().unwrap();
            inner.restore.clone().or(inner.last_full.clone())
        };
        let full = full.unwrap_or_else(|| state.manager().base_config().unwrap().into());
        provenance::strip(&full.config)
    }

    /// Run `check` with an unsaved edit of `HD 600` playing: in software, with a
    /// device, and while either is bypassed.
    fn with_an_edit_playing(name: &str, check: impl Fn(&AppState, &TempDir)) {
        for (offload, bypass) in [(false, false), (false, true), (true, false), (true, true)] {
            let dir = TempDir::new(&format!("{name}-{offload}-{bypass}"));
            let state = app(&dir, OffloadMode::FirstX);
            if offload {
                state.engage_device(device().0);
            }
            state.save_config("HD 600", &unsaved_eq(&[1.0])).unwrap();
            state.apply("HD 600").unwrap();
            state
                .apply_config("HD 600", &unsaved_eq(&[2.0, 3.0, 4.0]), None, false, false)
                .unwrap();
            if bypass {
                state.toggle_bypass().unwrap();
            }
            check(&state, &dir);
        }
    }

    /// The preset that plays, after ending a bypass if there is one.
    fn playing(state: &AppState) -> Option<String> {
        if state.is_bypassed() {
            state.toggle_bypass().unwrap();
        }
        state.redetect_active()
    }

    // Bugs caught: 0, False positives: 0
    #[test]
    fn a_renamed_preset_goes_on_playing() {
        with_an_edit_playing("rename", |state, _| {
            let before = plays(state);
            state.rename("HD 600", "Sennheiser").unwrap();
            assert_eq!(plays(state), before);
            assert_eq!(playing(state).as_deref(), Some("Sennheiser"));
            assert_eq!(plays(state), before);
        });
        // The EQ of a deleted preset goes on playing. It isn't that of the next one
        // to get the name.
        with_an_edit_playing("rename-onto", |state, _| {
            state.save_config("Other", &unsaved_eq(&[9.0])).unwrap();
            state.delete("HD 600").unwrap();
            state.rename("Other", "HD 600").unwrap();
            assert_eq!(playing(state), None);
        });
    }

    // Bugs caught: 0, False positives: 0
    #[test]
    fn a_new_folder_changes_neither_the_sound_nor_which_preset_it_is() {
        with_an_edit_playing("folders", |state, dir| {
            let folder = |name: &str| dir.0.join(name).to_string_lossy().into_owned();
            let before = plays(state);
            for (name, gain) in [("copy", 1.0), ("other", 7.0)] {
                PresetStore::new(dir.0.join(name))
                    .save("HD 600", &unsaved_eq(&[gain]))
                    .unwrap();
            }
            // The same preset, then none of that name, and the same one again.
            let same = Some("HD 600");
            for (name, active) in [("copy", same), ("empty", None), ("copy", same)] {
                state.set_presets_dir(&folder(name)).unwrap();
                assert_eq!(plays(state), before);
                if !state.is_bypassed() {
                    assert_eq!(state.redetect_active().as_deref(), active, "{name}");
                }
            }
            // Another preset that only has the name.
            state.set_presets_dir(&folder("other")).unwrap();
            // The editor shows it and works out its preamp.
            state
                .apply_config("HD 600", &unsaved_eq(&[7.0]), None, false, true)
                .unwrap();
            assert_eq!(plays(state), before);
            assert_eq!(playing(state), None);
            assert_eq!(plays(state), before);
            // Until it is chosen.
            state.apply("HD 600").unwrap();
            assert_eq!(playing(state).as_deref(), Some("HD 600"));
        });
    }

    // Bugs caught: 0, False positives: 0
    #[test]
    fn a_moved_folder_has_the_same_presets() {
        for (another, active) in [(None, Some("Sennheiser")), (Some(7.0), None)] {
            with_an_edit_playing("moved", |state, dir| {
                state.save_config("HD 600", &unsaved_eq(&[1.5])).unwrap();
                state.rename("HD 600", "Sennheiser").unwrap();
                let before = plays(state);
                let moved = dir.0.join("moved");
                std::fs::rename(state.presets_dir(), &moved).unwrap();
                if let Some(gain) = another {
                    PresetStore::new(&moved)
                        .save("Sennheiser", &unsaved_eq(&[gain]))
                        .unwrap();
                }
                state.set_presets_dir(&moved.to_string_lossy()).unwrap();
                assert_eq!(plays(state), before);
                assert_eq!(playing(state).as_deref(), active);
            });
        }
    }

    // A directory in a file's place stands in for a locked file in the next three.

    // Bugs caught: 0, False positives: 0
    #[test]
    fn an_unreadable_preset_in_a_new_folder_is_not_taken_for_the_one_that_plays() {
        with_an_edit_playing("unreadable", |state, dir| {
            let folder = dir.0.join("new");
            std::fs::create_dir_all(folder.join("HD 600.txt")).unwrap();
            state.set_presets_dir(&folder.to_string_lossy()).unwrap();
            assert_eq!(playing(state), None);
            // Nor, once an old version of it plays, for the one in the old folder.
            state
                .apply_config("HD 600", &unsaved_eq(&[7.0]), None, false, false)
                .unwrap();
            state.reset_presets_dir().unwrap();
            assert_eq!(playing(state), None);
        });
    }

    // Bugs caught: 0, False positives: 0
    #[test]
    fn a_locked_config_neither_undoes_a_rename_nor_half_changes_the_folder() {
        with_an_edit_playing("locked", |state, dir| {
            let config = state.manager().install().config_file();
            std::fs::remove_file(&config).unwrap();
            std::fs::create_dir(&config).unwrap();

            state.rename("HD 600", "Sennheiser").unwrap();
            assert_eq!(state.list_presets().unwrap(), ["Sennheiser"]);
            let folder = state.presets_dir();
            let new = dir.0.join("new").to_string_lossy().into_owned();
            assert!(state.set_presets_dir(&new).is_err());
            assert_eq!(state.presets_dir(), folder);
            assert_eq!(state.list_presets().unwrap(), ["Sennheiser"]);
            let settings: Settings = read_json(&settings_path(&dir.0)).unwrap();
            assert_eq!(settings.presets_dir, None);
        });
    }

    // Bugs caught: 0, False positives: 0
    #[test]
    fn a_folder_that_cannot_be_saved_as_the_choice_changes_nothing() {
        with_an_edit_playing("locked-choice", |state, dir| {
            let new = dir.0.join("new");
            PresetStore::new(&new)
                .save("HD 600", &unsaved_eq(&[7.0]))
                .unwrap();
            let settings = settings_path(&dir.0);
            let _ = std::fs::remove_file(&settings);
            std::fs::create_dir(&settings).unwrap();
            assert!(state.set_presets_dir(&new.to_string_lossy()).is_err());
            assert_eq!(playing(state).as_deref(), Some("HD 600"));
        });
    }

    // Bugs caught: 0, False positives: 0
    #[test]
    fn only_an_edit_makes_the_preset_in_the_editor_the_one_that_plays() {
        with_an_edit_playing("shown", |state, _| {
            state.save_config("Shown", &unsaved_eq(&[8.0])).unwrap();
            let before = plays(state);
            state
                .apply_config("Shown", &unsaved_eq(&[8.0]), None, false, true)
                .unwrap();
            assert_eq!(plays(state), before);
            state
                .apply_config("Shown", &unsaved_eq(&[8.5]), None, false, false)
                .unwrap();
            assert!(!state.is_bypassed());
            assert_eq!(plays(state), provenance::strip(&unsaved_eq(&[8.5])));
            assert_eq!(state.active().as_deref(), Some("Shown")); // for the tray
            assert_eq!(playing(state).as_deref(), Some("Shown"));
        });
    }

    // Bugs caught: 0, False positives: 0
    #[test]
    fn a_captured_preset_is_what_plays() {
        with_an_edit_playing("capture", |state, _| {
            if state.is_bypassed() {
                return; // what plays is no EQ
            }
            let before = plays(state);
            state.capture("Captured").unwrap();
            assert_eq!(state.load_config("Captured").unwrap(), before);
            assert_eq!(plays(state), before);
            assert_eq!(playing(state).as_deref(), Some("Captured"));
        });
    }

    // Bugs caught: 0, False positives: 0
    #[test]
    fn ending_bypass_restores_the_active_preset() {
        let dir = TempDir::new("active");
        let state = app(&dir, OffloadMode::FirstX);
        let (session, _) = device();
        state.engage_device(session);
        state.save_config("HD 600", &unsaved_eq(&[1.0])).unwrap();
        state.apply("HD 600").unwrap();
        // An unsaved edit on top: still that preset, before and after.
        state
            .apply_config("HD 600", &unsaved_eq(&[2.0, 3.0, 4.0]), None, false, false)
            .unwrap();
        assert_eq!(state.active().as_deref(), Some("HD 600"));

        state.toggle_bypass().unwrap();
        assert_eq!(state.active(), None);
        state.toggle_bypass().unwrap();
        assert_eq!(state.active().as_deref(), Some("HD 600"));

        // The editor's own update of a derived value leaves the bypass alone. An
        // edit ends it, and is an edit of the preset that was active before.
        state.toggle_bypass().unwrap();
        let eq = unsaved_eq(&[5.0, 6.0, 7.0]);
        state
            .apply_config("HD 600", &eq, None, false, true)
            .unwrap();
        assert!(state.is_bypassed());
        assert_eq!(live_filters(&state), 0);
        state
            .apply_config("HD 600", &eq, None, false, false)
            .unwrap();
        assert!(!state.is_bypassed());
        assert_eq!(live_filters(&state), 1);
        assert_eq!(state.active().as_deref(), Some("HD 600"));
    }

    // --- Settings files that can't be read ------------------------------------

    // A directory in a file's place stands in for a locked file: it is there,
    // and reading it fails, on every platform.

    // Bugs caught: 0, False positives: 0
    #[test]
    fn ui_state_tells_a_missing_file_from_an_unreadable_one() {
        let dir = TempDir::new("ui-state");
        let state = app(&dir, OffloadMode::ApoOnly);
        assert_eq!(state.ui_state("hotkeys"), Ok(None));

        std::fs::create_dir(dir.0.join("hotkeys.json")).unwrap();
        assert!(state.ui_state("hotkeys").is_err());
    }

    // Bugs caught: 0, False positives: 0
    #[test]
    fn saving_ui_state_keeps_every_damaged_file() {
        let dir = TempDir::new("damaged-ui-state");
        let state = app(&dir, OffloadMode::ApoOnly);
        let file = |name: &str| std::fs::read(dir.0.join(name)).unwrap();
        // Cut short, and complete but no longer text.
        let damaged = [&b"{\"HD 600\": {\"meas"[..], &b"{\"HD \xff\": {}}"[..]];
        for bytes in damaged {
            std::fs::write(dir.0.join("preset-view.json"), bytes).unwrap();
            state.set_ui_state("preset-view", "{}").unwrap();
            state.set_ui_state("preset-view", "{\"A\":{}}").unwrap();
        }
        assert_eq!(file("preset-view.json.damaged-1"), damaged[0]);
        assert_eq!(file("preset-view.json.damaged-2"), damaged[1]);
        assert_eq!(file("preset-view.json"), b"{\"A\":{}}");
        assert!(!dir.0.join("preset-view.json.damaged-3").exists());
    }

    /// The real thing, which only Windows has: another program holds the file.
    // Bugs caught: 0, False positives: 0
    #[cfg(windows)]
    #[test]
    fn a_locked_ui_state_file_is_an_error_and_stays_as_it_is() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = TempDir::new("locked-ui-state");
        let state = app(&dir, OffloadMode::ApoOnly);
        state.set_ui_state("hotkeys", "[1]").unwrap();
        let lock = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(dir.0.join("hotkeys.json"))
            .unwrap();
        assert!(state.ui_state("hotkeys").is_err());
        assert!(state.set_ui_state("hotkeys", "[]").is_err());
        drop(lock);
        assert_eq!(state.ui_state("hotkeys"), Ok(Some("[1]".into())));
    }

    // Bugs caught: 0, False positives: 0
    #[test]
    fn a_settings_change_keeps_a_copy_of_a_damaged_file() {
        let dir = TempDir::new("damaged-settings");
        let state = app(&dir, OffloadMode::ApoOnly);
        // Cut short, as after a power loss, and no longer text.
        let damaged = b"{\"presets_dir\": \"D:\\\\EQ\xff";
        std::fs::write(dir.0.join("settings.json"), damaged).unwrap();

        state.set_offload_mode(OffloadMode::FirstX).unwrap();
        state.set_offload_mode(OffloadMode::LargestChange).unwrap();

        let copies: Vec<_> = std::fs::read_dir(&dir.0)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().contains("damaged"))
            .collect();
        assert_eq!(copies.len(), 1);
        assert_eq!(std::fs::read(copies[0].path()).unwrap(), damaged);
        let saved = std::fs::read_to_string(dir.0.join("settings.json")).unwrap();
        assert!(saved.contains("largest-change"), "{saved}");
    }

    // Bugs caught: 0, False positives: 0
    #[test]
    fn a_settings_change_fails_while_the_file_is_unreadable() {
        let dir = TempDir::new("locked-settings");
        let state = app(&dir, OffloadMode::ApoOnly);
        std::fs::create_dir(dir.0.join("settings.json")).unwrap();

        let error = state.set_offload_mode(OffloadMode::FirstX).unwrap_err();
        assert!(error.contains("could not read"), "{error}");
        assert_eq!(state.offload_mode(), OffloadMode::ApoOnly);
    }

    #[test]
    fn ui_state_accepts_each_allowlisted_key_with_its_shape() {
        assert!(validate_ui_state("hotkeys", r#"[{"id":"h1","key":"B"}]"#).is_ok());
        assert!(validate_ui_state("preset-view", r#"{"A":{"targetId":"flat"}}"#).is_ok());
        assert!(validate_ui_state("targets", r#"[{"id":"t1"}]"#).is_ok());
        assert!(validate_ui_state("prefs", r#"{"toneStep":0.5}"#).is_ok());
        assert!(validate_ui_state("theme", r#"{"accent":"rose"}"#).is_ok());
    }

    #[test]
    fn ui_state_rejects_unknown_keys() {
        // The key becomes a file name in the data dir, so nothing outside the
        // allowlist (least of all a path) may pass.
        assert!(validate_ui_state("../evil", "{}").is_err());
        assert!(validate_ui_state("settings", "{}").is_err());
    }

    #[test]
    fn ui_state_rejects_garbage_and_wrong_shapes() {
        assert!(validate_ui_state("prefs", "{not json").is_err());
        assert!(validate_ui_state("prefs", "[]").is_err()); // object expected
        assert!(validate_ui_state("targets", "{}").is_err()); // array expected
        assert!(validate_ui_state("theme", "\"rose\"").is_err()); // bare scalar
        assert!(validate_ui_state("hotkeys", "{}").is_err()); // array expected
    }
}
