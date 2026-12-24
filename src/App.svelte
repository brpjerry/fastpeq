<script lang="ts">
  import { onMount, tick } from "svelte";
  import { SvelteSet } from "svelte/reactivity";
  import { listen, emit } from "@tauri-apps/api/event";
  import { getCurrentWindow } from "@tauri-apps/api/window";
  import { open as openDialog } from "@tauri-apps/plugin-dialog";
  import * as api from "./lib/api";
  import Editor, { type EditorDraft } from "./lib/Editor.svelte";
  import Settings from "./lib/Settings.svelte";
  import HotkeysPage from "./lib/HotkeysPage.svelte";
  import TonePanel from "./lib/TonePanel.svelte";
  import PresetsPanel, { scrollCurrentIntoView } from "./lib/PresetsPanel.svelte";
  import PresetPreview from "./lib/PresetPreview.svelte";
  import { starterConfig } from "./lib/starter";
  import { addTarget, initTargets } from "./lib/targets.svelte";
  import { renamePresetView, clearPresetView, initPresetView } from "./lib/preset-view.svelte";
  import { parseRew, normalize, downsample } from "./lib/measurement";
  import { getToneStep, defaultBandCount, initPrefs, getSubPresets } from "./lib/prefs.svelte";
  import { DEFAULT_VARIANT, variantLabel, variantNoun } from "./lib/variants";
  import { initTheme } from "./lib/theme";
  import { createDebounce, createTrailingThrottle } from "./lib/throttle";
  import { getHotkeys, accelerators, initHotkeys, renameHotkeyPreset, updateHotkey, type Hotkey } from "./lib/hotkeys.svelte";
  import { resolveAudioDevice } from "./lib/audio-device";
  import { OSD_EVENT, payloadForHotkey } from "./lib/osd";

  let status = $state<api.ApoStatus | null>(null);
  let presets = $state<string[]>([]);
  let categories = $state<Record<string, string>>({});
  let versions = $state<Record<string, number>>({}); // history counts → "vN" badges
  let variants = $state<Record<string, api.VariantSet>>({}); // sub-presets per preset (absent = none)
  let active = $state<string | null>(null);
  let selected = $state<string | null>(null);
  let toast = $state<Toast | null>(null); // see showToast below
  let busy = $state(false);
  let showSettings = $state(false);
  let showHotkeys = $state(false);
  let failedHotkeys = $state<string[]>([]); // binding ids that couldn't register
  let devices = $state<api.AudioDevice[]>([]); // audio outputs for the "switch device" hotkey
  let offload = $state<api.HardwareStatus | null>(null); // hardware EQ offload state
  let windowFocused = $state(true); // gates the OSD overlay: only show feedback when unfocused
  let isBypassed = $state(false);
  let bandCount = $state(defaultBandCount());
  let presetsDirPath = $state("");
  let previewName = $state<string | null>(null); // read-only preview overlay (right-click a preset)
  let refreshing = $state(false);
  let editorReloadToken = $state(0);

  // How to name the active output in the APO banners. The backend reports the
  // friendly name alongside the check; fall back to a generic phrase if the
  // endpoint disappeared between the check and the render.
  const outputLabel = $derived(
    status?.output_name ? `"${status.output_name}"` : "the current output",
  );

  // Global tone overlay (bass/mid/treble), layered over the active preset by the
  // backend. Writes are throttled while a knob is being dragged.
  let tone = $state<api.Tone>({ bass: 0, mid: 0, treble: 0, invert: false, swap: false });
  const toneFlat = $derived(
    tone.bass === 0 && tone.mid === 0 && tone.treble === 0 && !tone.invert && !tone.swap,
  );
  // Hardware Only: everything runs on the device and Equalizer APO stays flat —
  // tone is inert while it's engaged. Keyed on `active` (offload actually
  // engaged): on any other output the EQ (and tone) runs in software as usual.
  const hardwareOnly = $derived(!!offload?.active && offload.mode === "hardware-only");
  // The editor's Auto Preamp is forced on while offload manages the preamp
  // stage(s): Min. APO preamp (APO carries no headroom — the device's pregain
  // does) and Hardware Only (APO carries nothing at all).
  const forceAutoPreamp = $derived(
    !!offload?.active && (offload.mode === "minimize-preamp" || offload.mode === "hardware-only"),
  );
  // Startup offload reconcile: the active preset resolves immediately from its
  // provenance stamp (so the preset and its filters show right away), but the
  // ~1 s HID enumeration to (re)connect the device runs in the background. Show a
  // non-blocking "connecting" hint until the backend reports it finished
  // (`reconciled`); `fastpeq:changed` → reload() then clears it. Latches once at
  // startup — `reconciled` never flips back to false.
  const connectingHardware = $derived(!!offload?.enabled && !offload.reconciled);
  const toneThrottle = createTrailingThrottle(() => {
    api.setTone(tone).catch((e) => flash(String(e)));
  }, 80);
  function pushTone() {
    if (!status?.installed || hardwareOnly) return;
    toneThrottle.schedule();
  }
  function setKnob(which: "bass" | "mid" | "treble", v: number) {
    tone[which] = v;
    pushTone();
  }
  function resetTone() {
    toneThrottle.cancel();
    tone = { bass: 0, mid: 0, treble: 0, invert: false, swap: false };
    if (status?.installed) toneThrottle.flush();
  }
  const clampTone = (v: number) => Math.max(-12, Math.min(12, v)); // matches the tone Knob range

  // A global hotkey fired (emitted from the backend): run its bound action. A
  // binding whose preset is gone just no-ops (a rename is followed — see
  // renameHotkeyPreset — so only a delete can strand one).
  function dispatchHotkey(id: string) {
    const h = getHotkeys().find((x) => x.id === id);
    if (!h) return;
    // Tone is inert while Hardware Only offload is engaged (APO stays flat) —
    // a tone hotkey flashes why instead of silently changing a knob that
    // wouldn't be applied.
    const toneAction = h.action === "tone-up" || h.action === "tone-down" || h.action === "tone-reset";
    if (toneAction && hardwareOnly) {
      flash("Tone is off in Hardware Only mode");
      return;
    }
    if (h.action === "bypass") {
      toggleBypass();
    } else if (h.action === "preset") {
      if (h.preset && presets.includes(h.preset)) open(h.preset);
    } else if (h.action === "tone-up" || h.action === "tone-down") {
      const control = h.tone ?? "bass";
      const delta = getToneStep() * (h.action === "tone-up" ? 1 : -1);
      setKnob(control, clampTone(tone[control] + delta));
    } else if (h.action === "device") {
      if (h.device) switchHotkeyDevice(h).catch((e) => flash(String(e)));
      return;
    } else if (h.action === "tone-reset") {
      resetTone();
    }
    maybeOsd(h);
  }

  async function switchHotkeyDevice(h: Hotkey) {
    // Refresh even while unfocused: Windows may have recreated the endpoint
    // since startup without the cached picker list ever seeing the change.
    devices = await api.listAudioDevices();
    const device = resolveAudioDevice(h.device!, h.deviceName, devices);
    const stillBound = () => getHotkeys().some((current) =>
      current.id === h.id && current.action === "device" &&
      current.device === h.device && current.deviceName === h.deviceName,
    );
    if (!stillBound()) return; // edited/deleted while enumeration was pending
    await api.setDefaultAudioDevice(device.id);
    // Only persist a proven switch, and don't overwrite an edit made in flight.
    if (stillBound() && (h.device !== device.id || h.deviceName !== device.name)) {
      updateHotkey(h.id, { device: device.id, deviceName: device.name });
    }
    devices = devices.map((d) => ({ ...d, is_default: d.id === device.id }));
    refreshOffload();
    maybeOsd({ ...h, device: device.id, deviceName: device.name });
  }

  // When the main window is unfocused (the only time the user can't see the
  // in-window feedback), surface the hotkey's result in the OSD overlay window.
  function maybeOsd(h: ReturnType<typeof getHotkeys>[number]) {
    if (windowFocused) return;
    const payload = payloadForHotkey(h, {
      tone, // setKnob already updated this synchronously
      bypassed: !isBypassed, // toggleBypass flips it; this is the state it becomes
      presetName: h.preset && presets.includes(h.preset) ? h.preset : undefined,
      presetVariant: variantSubtitle(h.preset),
    });
    if (payload) emit(OSD_EVENT, payload).catch(() => {});
  }

  // Reconcile hardware offload with the active output (off the UI thread) and pick
  // up the fresh status. Called on demand — window focus and output switches — so
  // offload follows the active output without polling. Returns the promise so a
  // caller that also re-reads `apo_status` can wait for the backend's APO endpoint
  // re-check, which this same command triggers.
  function refreshOffload() {
    return api
      .refreshHardware()
      .then((s) => (offload = s))
      .catch(() => {});
  }

  // Audio outputs can change as hardware is plugged/unplugged, so refresh on
  // mount and window focus (the picker only matters on the Hotkeys page).
  function loadDevices() {
    api.listAudioDevices().then((d) => (devices = d)).catch(() => {});
  }

  // A save can mint a new history revision, moving the preset's "vN" badge —
  // refresh just the counts (the editor calls this; full reloads cover the rest).
  function refreshVersions() {
    api.presetVersions().then((v) => (versions = v)).catch(() => {});
  }

  // (Re)register the global hotkeys whenever the list changes, debounced so a
  // burst of edits (typing a key) doesn't thrash OS registration. Reading
  // `accelerators()` at fire time picks up the final state of the burst.
  const hotkeyRegistration = createDebounce(() => {
    api.setHotkeys(accelerators()).then((f) => (failedHotkeys = f)).catch(() => {});
  }, 300);
  $effect(() => {
    void accelerators(); // dependency: re-runs on every add/edit/remove/reorder
    hotkeyRegistration.schedule();
    return () => hotkeyRegistration.cancel(); // also drops a pending run on unmount
  });

  async function reload() {
    // The reads are independent, so batch them into two parallel IPC rounds
    // instead of eight sequential round-trips — reload runs on every window
    // focus, so the latency is felt.
    const [st, dir, hw] = await Promise.all([
      api.apoStatus(),
      api.presetsDir(),
      api.hardwareStatus().catch(() => null),
    ]);
    status = st;
    presetsDirPath = dir;
    offload = hw;
    // The backend works with or without Equalizer APO (without it, presets run
    // against a private config dir and only hardware offload is audible), so
    // the library always loads — the banner explains the difference.
    const [pres, cats, vers, vars, act, byp, tn] = await Promise.all([
      api.listPresets(),
      api.presetCategories(),
      api.presetVersions(),
      api.presetVariants(),
      api.activePreset(),
      api.bypassed(), // backend owns bypass state (tray/hotkey too)
      api.getTone(),
    ]);
    presets = pres;
    categories = cats;
    versions = vers;
    variants = vars;
    const bypassEnded = isBypassed && !byp;
    active = act;
    isBypassed = byp;
    tone = tn;
    if (selected && !presets.includes(selected)) {
      selected = null;
      draft = null; // a new preset of that name must not get these changes
    }
    // A preset that disappeared (deleted or renamed elsewhere) can't be previewed.
    if (previewName && !presets.includes(previewName)) previewName = null;
    // Default the editor to the active preset when nothing is selected
    // (e.g. on startup), so it opens in the right panel automatically.
    if (!selected && active) selected = active;
    // The EQ is back as it was before the bypass; its Auto Preamp may not be.
    // Not when the editor shows another preset than the one that plays again.
    if (bypassEnded && active && active === selected) editor?.reassertLive();
  }

  async function refresh() {
    if (refreshing) return;
    refreshing = true;
    try {
      // Spin for a beat so the click registers even though reload is instant.
      await Promise.all([reload(), new Promise((r) => setTimeout(r, 450))]);
    } catch (e) {
      flash(String(e));
    } finally {
      refreshing = false;
    }
  }

  function flash(m: string) {
    showToast({ text: m });
  }

  // A toast can carry an action (Undo) and a deferred cleanup: `onExpire` runs
  // when the toast times out or is replaced — but NOT when the action is taken.
  // That's what lets delete postpone clearing the per-preset view state until
  // the undo window has passed.
  type Toast = { text: string; action?: { label: string; run: () => void }; onExpire?: () => void };
  let toastTimer: ReturnType<typeof setTimeout> | null = null;

  function showToast(next: Toast | null, ms = 2600) {
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = null;
    toast?.onExpire?.(); // a replaced toast still gets its deferred cleanup
    toast = next;
    if (next) toastTimer = setTimeout(() => showToast(null), ms);
  }

  function runToastAction() {
    const t = toast;
    if (!t?.action) return;
    // Taking the action consumes the toast without the expiry cleanup.
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = null;
    toast = null;
    t.action.run();
  }

  async function guard(action: () => Promise<void>) {
    busy = true;
    try {
      await action();
    } catch (e) {
      flash(String(e));
    } finally {
      busy = false;
    }
  }

  /** Load a preset into the live config, which also ends a bypass. */
  async function applyPreset(name: string) {
    const applying = api.applyPreset(name);
    editor?.holdWhile(applying); // nothing of the preset shown may land on top
    await applying;
    isBypassed = false;
  }

  // Clicking a preset loads it from its saved file into the live config AND the
  // editor — so re-clicking the one you've been editing reverts unsaved live
  // changes, and clicking another switches the live sound to it.
  const open = (name: string) =>
    guard(async () => {
      await applyPreset(name);
      active = name;
      selected = name;
      editorReloadToken++; // force the editor to reload even if already selected
      await tick();
      scrollCurrentIntoView();
    });


  // The preview is view-only, so both of its write actions just close it and hand
  // off to the list's own paths — Apply loads the preset like clicking it, Delete
  // runs the same archival + undo flow as the row's X button.
  function applyFromPreview(name: string) {
    previewName = null;
    open(name);
  }
  function deleteFromPreview(name: string) {
    previewName = null;
    remove(name);
  }

  function flashImport(r: api.ImportReport, empty: string) {
    const n = r.imported.length;
    const s = r.skipped.length;
    if (n) {
      flash(`Imported ${n} preset${n === 1 ? "" : "s"}${s ? `, skipped ${s} already present` : ""}`);
    } else if (s) {
      flash(`All ${s} preset${s === 1 ? "" : "s"} already imported`);
    } else {
      flash(empty);
    }
  }

  const importPeace = () =>
    guard(async () => {
      const r = await api.importPeacePresets();
      await reload();
      showSettings = false;
      flashImport(r, "No PEACE presets found in the config folder");
    });

  const importFiles = () =>
    guard(async () => {
      const selected = await openDialog({
        multiple: true,
        title: "Select PEACE preset(s)",
        filters: [{ name: "PEACE preset", extensions: ["peace"] }],
      });
      if (!selected) return; // cancelled — stay on settings
      const paths = Array.isArray(selected) ? selected : [selected];
      const r = await api.importPeaceFiles(paths);
      await reload();
      showSettings = false;
      flashImport(r, "Nothing imported");
    });

  // Add a target curve from a REW/CSV text file (freq + level rows), normalised
  // to a 0 dB midband like measurements, so the two compare directly.
  const addTargetCurve = () =>
    guard(async () => {
      const picked = await openDialog({
        multiple: false,
        title: "Import target curve",
        filters: [{ name: "Curve (text/CSV)", extensions: ["txt", "csv"] }],
      });
      if (!picked || Array.isArray(picked)) return;
      const points = downsample(normalize(parseRew(await api.readTextFile(picked))));
      if (!points.length) {
        flash("No curve data found in that file");
        return;
      }
      const name = (picked.split(/[\\/]/).pop() ?? "target").replace(/\.[^.]+$/, "");
      addTarget(name, points);
      flash(`Added target “${name}”`);
    });

  const openPresets = () => guard(async () => await api.openPresetsDir());

  const changePresetsDir = () =>
    guard(async () => {
      const picked = await openDialog({ directory: true, title: "Choose preset storage folder" });
      if (!picked || Array.isArray(picked)) return;
      await api.setPresetsDir(picked);
      await reloadFolder();
      flash("Preset folder changed");
    });

  const resetPresetsDir = () =>
    guard(async () => {
      await api.resetPresetsDir();
      await reloadFolder();
      flash("Using the default preset folder");
    });

  // What plays stays. A preset in the new folder that only has the same name isn't
  // the one the unsaved changes were made to.
  async function reloadFolder() {
    await reload();
    if (!draft) return;
    const there = await api.getPreset(draft.name).catch(() => null);
    if (JSON.stringify(there) !== JSON.stringify(draft?.saved)) draft = null;
  }

  // Toggle: bypass drops the filters (keeping the preamp); toggling again
  // restores the preset that was active when you bypassed. The backend owns the
  // bypass state and the captured preset, so the hotkey and tray toggle the same
  // way; reload() then syncs `active`/`isBypassed` back from it.
  const toggleBypass = () =>
    guard(async () => {
      const wasBypassed = isBypassed;
      await api.toggleBypass();
      await reload();
      if (wasBypassed) {
        // The editor isn't reloaded: it still shows what was restored, unsaved
        // edits included.
        if (active) {
          selected = active;
          flash(`Restored “${active}”`);
        } else {
          flash("Un-bypassed");
        }
      } else {
        flash("Bypassed — filters off, preamp kept");
      }
    });

  // Deleting is a single click, so it's undoable: the backend moves the preset's
  // files into its archive and returns where they are; the toast offers Undo for
  // a beat. The per-preset view state (imported measurement, target) is
  // cleared only when the toast expires, so an undo finds it intact.
  const remove = (name: string) =>
    guard(async () => {
      const category = categories[name] ?? null;
      const shown = selected === name;
      const unsaved = shown ? (editor?.takeDraft() ?? null) : null;
      const receipt = await api.deletePreset(name);
      if (selected === name) selected = null;
      await reload();
      if (receipt.file || receipt.revision) {
        showToast(
          {
            text: `Deleted “${name}”`,
            action: { label: "Undo", run: () => undoDelete(name, receipt, category, shown, unsaved) },
            onExpire: () => clearPresetView(name),
          },
          8000,
        );
      } else {
        // There was no file left to set aside — no dead Undo button.
        clearPresetView(name);
        flash(`Deleted “${name}”`);
      }
    });

  // Undo brings back the preset with its variants, then its category. What plays
  // stays: this preset is only that if it was, and nothing else was chosen since.
  // The editor shows it again if it did, with the changes that weren't saved, unless
  // that would drop the changes made to another preset since.
  const undoDelete = (
    name: string,
    receipt: api.DeleteReceipt,
    category: string | null,
    shown: boolean,
    unsaved: EditorDraft | null,
  ) =>
    guard(async () => {
      await api.restorePreset(name, receipt);
      if (category !== null) await api.setCategory(name, category);
      if (shown && !draft && !editor?.unsavedConfig()) {
        draft = unsaved && { ...unsaved, reloadToken: editorReloadToken };
        selected = name;
      }
      await reload();
      flash(`Restored “${name}”`);
    });

  // --- Sub-presets (pad / tip variants) ---------------------------------------
  // The backend keeps the preset file equal to the selected variant, so every
  // path below ends in the ordinary apply/reload; only the selection changes.

  // Presets whose variant list is expanded in the panel. Session view state,
  // held here rather than in the panel so it survives the Settings / Hotkeys
  // round trips that remount the panel, and follows a rename.
  const expandedPresets = new SvelteSet<string>();

  const variantNounFor = (name: string) => variantNoun(categories[name]);
  const labelFor = (name: string, variant: string) => variantLabel(variant, variantNounFor(name));

  // "<variant> pads" for a preset with a selected variant, when the feature is
  // on — what the editor header and the OSD show after the preset's name (the
  // tray words its label the same way, backend-side).
  function variantSubtitle(name: string | null | undefined): string | undefined {
    if (!name || !getSubPresets()) return undefined;
    const current = variants[name]?.selected;
    return current ? labelFor(name, current) : undefined;
  }
  const editorSubtitle = $derived(variantSubtitle(selected) ?? null);
  let editor = $state.raw<ReturnType<typeof Editor> | undefined>(undefined); // bind:this
  // Settings and Hotkeys take the editor's place; its unsaved changes wait here
  // for it to come back (also while going from one page to the other).
  let draft = $state.raw<EditorDraft | null>(null);
  function togglePage(page: "settings" | "hotkeys") {
    if (editor) draft = editor.takeDraft();
    showSettings = page === "settings" && !showSettings;
    showHotkeys = page === "hotkeys" && !showHotkeys;
  }

  // Picking from a row's variant list is the explicit selection: it sticks (the
  // row click and the hotkey load it from now on) and plays right away. The
  // preset file changes under the editor, so the editor follows it *before*
  // the live apply: should that fail, it must not keep showing the old
  // variant's filters under the new name (a Save would write them into it).
  const pickVariant = (name: string, variant: string) =>
    guard(async () => {
      await api.selectVariant(name, variant);
      const vs = variants[name];
      if (vs) variants = { ...variants, [name]: { ...vs, selected: variant } };
      selected = name;
      editorReloadToken++;
      await applyPreset(name);
      active = name;
      await tick();
      scrollCurrentIntoView();
    });

  const newVariant = (parent: string, nameRaw: string) =>
    guard(async () => {
      const name = nameRaw.trim();
      if (!name) { flash("Type a name first"); return; }
      // A first variant also seeds "Default", so that name is taken up front.
      const taken = variants[parent]?.variants ?? [DEFAULT_VARIANT];
      if (taken.some((v) => v.toLowerCase() === name.toLowerCase())) {
        flash(`“${name}” already exists`);
        return;
      }
      await api.createVariant(parent, name);
      // Rolled while tuning: the tuning was meant for these pads. Saving it now
      // lands it in the new variant (the preset file mirrors it), while the
      // previous pads — Default, on a first roll — keep what was saved.
      const tuning = selected === parent ? (editor?.unsavedConfig() ?? null) : null;
      if (tuning) {
        try {
          await api.savePreset(parent, tuning);
        } catch (e) {
          // The variant exists and is selected: show that, and keep the unsaved
          // edits in the editor — its Save now writes them into the new variant.
          await reload();
          flash(`Created “${labelFor(parent, name)}”, but could not save the tuning: ${e}`);
          return;
        }
      }
      await reload(); // the variant list shows it whatever the apply below does
      selected = parent;
      editorReloadToken++;
      await applyPreset(parent);
      active = parent;
      flash(`Created “${labelFor(parent, name)}” for “${parent}”`);
    });

  // Deleting the selected variant makes the backend fall back to another one
  // (rewriting the preset file), so the editor and the live sound follow it.
  const removeVariant = (name: string, variant: string) =>
    guard(async () => {
      const wasSelected = variants[name]?.selected === variant;
      const handle = await api.deleteVariant(name, variant);
      await reload();
      if (wasSelected && selected === name) editorReloadToken++;
      // The delete is done whatever the live apply does: its Undo is offered
      // either way, with any apply error on the same toast.
      let applyError: string | null = null;
      if (wasSelected && active === name) {
        try {
          await applyPreset(name);
        } catch (e) {
          applyError = String(e);
        }
      }
      const text =
        `Deleted “${labelFor(name, variant)}”` +
        (applyError ? `, but could not apply: ${applyError}` : "");
      if (handle) {
        showToast(
          {
            text,
            action: { label: "Undo", run: () => undoDeleteVariant(name, variant, handle, wasSelected) },
          },
          8000,
        );
      } else {
        flash(text);
      }
    });

  const undoDeleteVariant = (name: string, variant: string, handle: string, reselect: boolean) =>
    guard(async () => {
      await api.restoreVariant(name, variant, handle);
      if (reselect) await api.selectVariant(name, variant);
      await reload();
      if (reselect && selected === name) editorReloadToken++;
      if (reselect && active === name) await applyPreset(name);
      flash(`Restored “${labelFor(name, variant)}”`);
    });

  const renameVariant = (name: string, from: string, toRaw: string) => {
    const to = toRaw.trim();
    if (!to || to === from) return;
    const taken = variants[name]?.variants ?? [];
    if (taken.some((v) => v !== from && v.toLowerCase() === to.toLowerCase())) {
      flash(`“${to}” already exists`);
      return;
    }
    guard(async () => {
      await api.renameVariant(name, from, to);
      await reload();
    });
  };


  // Returning from Settings recreates the preset list (resetting its scroll to
  // the top), so jump back to the active preset instead of leaving it at top.
  // (scrollCurrentIntoView is shared from PresetsPanel's module script.)
  let wasOnSubPage = false;
  $effect(() => {
    const onSubPage = showSettings || showHotkeys;
    if (wasOnSubPage && !onSubPage) scrollCurrentIntoView();
    wasOnSubPage = onSubPage;
  });


    async function setCategoryFor(name: string, value: string | null) {
    const current = categories[name] ?? null;
    if (value === current) return;
    categories = { ...categories };
    if (value === null) delete categories[name];
    else categories[name] = value;
    try {
      await api.setCategory(name, value);
    } catch (e) {
      flash(String(e));
      if (current === null) delete categories[name];
      else categories[name] = current;
    }
  }

  const newPreset = (nameRaw: string) =>
    guard(async () => {
      const name = nameRaw.trim();
      if (!name) { flash("Type a name first"); return; }
      if (presets.some((p) => p.toLowerCase() === name.toLowerCase())) {
        flash(`“${name}” already exists`);
        return;
      }
      await api.savePreset(name, starterConfig(bandCount));
      await applyPreset(name);
      await reload();
      active = name;
      selected = name;
      editorReloadToken++;
      flash(`Created “${name}” with ${bandCount} bands`);
    });

  const capture = (nameRaw: string) =>
    guard(async () => {
      const name = nameRaw.trim();
      if (!name) { flash("Type a name first"); return; }
      if (presets.some((p) => p.toLowerCase() === name.toLowerCase())) {
        flash(`“${name}” already exists`);
        return;
      }
      await api.captureCurrent(name);
      await reload();
      active = name;
      selected = name;
      flash(`Saved current config as “${name}”`);
    });

  const commitRename = (from: string, toRaw: string) => {
    const to = toRaw.trim();
    if (!to || to === from) return;
    if (presets.some((p) => p !== from && p.toLowerCase() === to.toLowerCase())) {
      flash(`“${to}” already exists`);
      return;
    }
    guard(async () => {
      await api.renamePreset(from, to);
      // `to` may be the name of a preset deleted a moment ago, whose Undo toast
      // still owes it a cleanup: settle that before this preset's data moves in.
      showToast(null);
      renamePresetView(from, to);
      if (expandedPresets.delete(from)) expandedPresets.add(to); // its list stays open
      renameHotkeyPreset(from, to); // bindings key off the name — keep them pointed at it
      if (draft?.name === from) draft = { ...draft, name: to };
      if (selected === from) {
        editor?.follow(to);
        selected = to;
      }
      await reload();
      flash(`Renamed to “${to}”`);
    });
  };


  onMount(() => {
    // Load every backend-persisted store first (one local file read each), so
    // the panels don't render defaults and then flip once the files resolve.
    // initHotkeys feeds the accelerators() effect, which registers once loaded.
    Promise.all([initHotkeys(), initPrefs(), initTargets(), initPresetView(), initTheme()])
      .catch(() => {})
      .then(() => {
        bandCount = defaultBandCount(); // captured before initPrefs resolved
        reload().then(scrollCurrentIntoView); // on open, jump to the active preset
      });
    loadDevices();
    const unlisten = listen("fastpeq:changed", () => reload());
    const unlistenHotkey = listen<string>("hotkey-pressed", (e) => dispatchHotkey(e.payload));
    // Track window focus so the OSD overlay only fires when the user can't see
    // the in-window feedback (minimized to tray, or another app in front).
    const win = getCurrentWindow();
    win.isFocused().then((f) => (windowFocused = f)).catch(() => {});
    const unlistenFocus = win.onFocusChanged(({ payload }) => (windowFocused = payload));
    // Pick up external changes to the presets folder when the window is focused.
    const onFocus = () => {
      loadDevices();
      // Belt-and-braces resync: output changes are normally caught live by the
      // backend's OS watcher (which emits fastpeq:changed), this covers anything
      // missed while we were away. It also re-runs the APO endpoint check, so it
      // has to finish before reload() re-reads apo_status — otherwise the status
      // comes back one refresh stale.
      refreshOffload().finally(reload);
    };
    window.addEventListener("focus", onFocus);
    return () => {
      unlisten.then((f) => f());
      unlistenHotkey.then((f) => f());
      unlistenFocus.then((f) => f());
      window.removeEventListener("focus", onFocus);
    };
  });
</script>

<main>
  <header>
    <div class="brand">
      <h1>fast<span>peq</span></h1>
      <p class="tag">Equalizer APO preset manager</p>
    </div>
    <div class="settings">
      <button
        class="kbd-btn"
        class:on={showHotkeys}
        onclick={() => togglePage("hotkeys")}
        aria-label={showHotkeys ? "Back to presets" : "Hotkeys"}
        title={showHotkeys ? "Back to presets" : "Hotkeys"}
      >
        {#if showHotkeys}
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <line x1="19" y1="12" x2="5" y2="12" />
            <polyline points="12 19 5 12 12 5" />
          </svg>
        {:else}
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <rect x="2" y="6" width="20" height="12" rx="2" />
            <path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M6 14h.01M18 14h.01M9 14h6" />
          </svg>
        {/if}
      </button>
      <button
        class="gear"
        class:on={showSettings}
        onclick={() => togglePage("settings")}
        aria-label={showSettings ? "Back to presets" : "Settings"}
        title={showSettings ? "Back to presets" : "Settings"}
      >
        {#if showSettings}
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <line x1="19" y1="12" x2="5" y2="12" />
            <polyline points="12 19 5 12 12 5" />
          </svg>
        {:else}
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
            <circle cx="12" cy="12" r="3" />
          </svg>
        {/if}
      </button>
    </div>
  </header>

  {#if !showSettings && !showHotkeys}
    {#if status && !status.installed}
      <div class="banner error">
        <strong>Equalizer APO not detected — software EQ is off.</strong>
        Presets still work on a supported hardware device in Hardware Only mode.
        For software EQ, install Equalizer APO and restart fastpeq.
      </div>
      <!-- APO is installed, but the Configurator enables it per output device, so it
           can still miss the one you're listening on. Naming the output matters: the
           fix is a different device's checkbox, not a reinstall. -->
    {:else if status && status.output_state === "not-on-output"}
      <div class="banner error">
        <strong>Equalizer APO isn't enabled for {outputLabel} — software EQ is off.</strong>
        Run the Equalizer APO Configurator, tick this device, and reboot.
      </div>
    {:else if status && status.output_state === "enhancements-off"}
      <div class="banner error">
        <strong>Audio enhancements are off for {outputLabel} — software EQ is off.</strong>
        Equalizer APO is installed for this device but Windows won't load it. Turn
        "Enhance audio" back on for it in Windows Sound settings.
      </div>
    {/if}
    {#if connectingHardware}
      <div class="banner info connecting">
        <span class="spinner" aria-hidden="true"></span>
        <span>Connecting to your hardware EQ device — the preset is already applied.</span>
      </div>
    {/if}
  {/if}

  {#if showSettings}
    <Settings
      {status}
      {presetsDirPath}
      {busy}
      bind:bandCount
      onAddTarget={addTargetCurve}
      onImportFiles={importFiles}
      onImportPeace={importPeace}
      onOpenPresets={openPresets}
      onChangePresetsDir={changePresetsDir}
      onResetPresetsDir={resetPresetsDir}
      onHardwareChanged={reload}
    />
  {:else if showHotkeys}
    <HotkeysPage {presets} {categories} {devices} failedIds={failedHotkeys} />
  {:else}
  <div class="workspace">
  <TonePanel bind:tone {status} {toneFlat} disabled={hardwareOnly} onPushTone={pushTone} onResetTone={resetTone} />
  <div class="grid">
    <PresetsPanel
      {presets}
      {categories}
      {versions}
      {active}
      {selected}
      {isBypassed}
      {status}
      {refreshing}
      {busy}
      {bandCount}
      onRefresh={refresh}
      onToggleBypass={toggleBypass}
      onOpen={open}
      onPreview={(n) => (previewName = n)}
      onRemove={remove}
      onSetCategory={setCategoryFor}
      onNewPreset={newPreset}
      onCapture={capture}
      onRename={commitRename}
      {variants}
      expanded={expandedPresets}
      subPresets={getSubPresets()}
      onPickVariant={pickVariant}
      onNewVariant={newVariant}
      onRemoveVariant={removeVariant}
      onRenameVariant={renameVariant}
    />

    {#if selected}
      <Editor
        bind:this={editor}
        name={selected}
        bind:draft
        subtitle={editorSubtitle}
        {tone}
        bypassed={isBypassed}
        playing={active === selected}
        apoState={status?.output_state ?? "unknown"}
        apoOutput={status?.output_name ?? null}
        {forceAutoPreamp}
        offloadActive={!!offload?.active}
        offloadDevice={offload?.device?.id}
        {hardwareOnly}
        hwUserPregain={offload?.device?.user_pregain ?? true}
        hwCommitToApply={offload?.device?.commit_to_apply ?? false}
        hwCommitDelay={offload?.device?.commit_delay_ms ?? 500}
        reloadToken={editorReloadToken}
        onApplied={(n) => {
          active = n;
          isBypassed = false;
        }}
        onSaved={refreshVersions}
      />
    {:else}
      <section class="panel">
        <div class="placeholder">Select a preset to edit its filters, or save your current config.</div>
      </section>
    {/if}
  </div>
  </div>
  {/if}

  {#if previewName}
    <PresetPreview
      name={previewName}
      {busy}
      onClose={() => (previewName = null)}
      onApply={applyFromPreview}
      onDelete={deleteFromPreview}
    />
  {/if}

{#if toast}
    <div class="toast">
      <span>{toast.text}</span>
      {#if toast.action}
        <button class="toast-action" onclick={runToastAction}>{toast.action.label}</button>
      {/if}
    </div>
  {/if}
</main>

<style>
  main {
    max-width: 1200px;
    height: 100%;
    margin: 0 auto;
    padding: 16px 20px 18px;
    display: flex;
    flex-direction: column;
  }

  header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    margin-bottom: 10px;
  }
  .brand {
    display: flex;
    align-items: baseline;
    gap: 12px;
  }
  .settings {
    position: relative;
    display: flex;
    align-items: center;
    gap: 4px;
  }
  .gear,
  .kbd-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 6px;
    border-radius: 8px;
    color: var(--text);
  }
  .gear svg,
  .kbd-btn svg {
    width: 18px;
    height: 18px;
    display: block;
  }
  .gear.on,
  .kbd-btn.on {
    background: var(--panel-2);
  }

  h1 {
    margin: 0;
    font-size: 26px;
    letter-spacing: -0.5px;
  }
  h1 span {
    color: var(--accent);
  }
  .tag {
    margin: 0;
    color: var(--muted);
  }

  .banner {
    border: 1px solid var(--border);
    border-radius: 9px;
    padding: 8px 12px;
    margin-bottom: 12px;
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 14px;
  }
  .banner.error {
    background: #2a1c1c;
    border-color: #5a2d2a;
  }

  /* Startup: a non-blocking hint that the hardware device is still connecting
     (the preset itself is already shown and applied). */
  .banner.info {
    background: var(--panel-2);
    justify-content: flex-start;
    color: var(--muted);
  }
  .spinner {
    flex: none;
    width: 15px;
    height: 15px;
    border-radius: 50%;
    border: 2px solid var(--border);
    border-top-color: var(--accent);
    animation: spin 0.7s linear infinite;
  }
  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }

  /* Layout for the action variant (Undo); position/skin come from app.css. */
  .toast {
    display: flex;
    align-items: center;
    gap: 14px;
  }
  .toast-action {
    flex: none;
    padding: 3px 12px;
    font-size: 12px;
    font-weight: 600;
    color: var(--accent);
    border-color: var(--accent);
  }
  .toast-action:hover {
    background: var(--accent);
    color: #fff;
  }

  .workspace {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    gap: 18px;
  }
  .grid {
    flex: 1;
    min-height: 0;
    min-width: 0;
    display: grid;
    grid-template-columns: 0.9fr 1.1fr;
    gap: 18px;
  }
  @media (min-width: 1080px) {
    .workspace {
      flex-direction: row;
    }
  }

  @media (max-width: 820px) {
    main {
      height: auto;
    }
    .grid {
      grid-template-columns: 1fr;
    }
  }

</style>
