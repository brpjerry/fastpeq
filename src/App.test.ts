// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vite-plus/test";
import { render, fireEvent, cleanup, waitFor } from "@testing-library/svelte";
import { emit } from "@tauri-apps/api/event";
import { tick } from "svelte";
import * as api from "./lib/api";
import { ACCENTS } from "./lib/theme";
import {
  getFilterSet,
  setFilterSet,
  getSpecialtyIcons,
  setSpecialtyIcons,
  setBluetoothIcons,
  getFilterShapes,
  setFilterShapes,
  getToneStep,
  setToneStep,
  getToneVolumeCap,
  setToneVolumeCap,
  setAutoPreamp,
  setSubPresets,
} from "./lib/prefs.svelte";
import {
  addHotkey,
  updateHotkey,
  removeHotkey,
  getHotkeys,
  initHotkeys,
} from "./lib/hotkeys.svelte";
import {
  clearPresetView,
  getMeasurement,
  getTargetId,
  getTargetOffset,
  setMeasurement,
  setTargetId,
  setTargetOffset,
} from "./lib/preset-view.svelte";
import App from "./App.svelte";

// Capture event listeners (to fire "hotkey-pressed") and the window focus
// callback (to simulate the window losing focus for the OSD gate).
const { listeners, focus } = vi.hoisted(() => ({
  listeners: {} as Record<string, (e: { payload: unknown }) => void>,
  focus: { cb: null as null | ((e: { payload: boolean }) => void) },
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn((event: string, cb: (e: { payload: unknown }) => void) => {
    listeners[event] = cb;
    return Promise.resolve(() => {});
  }),
  emit: vi.fn(() => Promise.resolve()),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    isFocused: () => Promise.resolve(true),
    onFocusChanged: (cb: (e: { payload: boolean }) => void) => {
      focus.cb = cb;
      return Promise.resolve(() => {});
    },
  }),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("./lib/api", () => {
  const ok = () => vi.fn(() => Promise.resolve());
  const report = () => vi.fn(() => Promise.resolve({ imported: [], skipped: [], ignored: 0 }));
  return {
    // Data reads — configured per test below.
    apoStatus: vi.fn(),
    presetsDir: vi.fn(),
    listPresets: vi.fn(),
    presetCategories: vi.fn(),
    presetVersions: vi.fn(() => Promise.resolve({})),
    presetVariants: vi.fn(() => Promise.resolve({})),
    activePreset: vi.fn(),
    bypassed: vi.fn(),
    getTone: vi.fn(),
    getPreset: vi.fn(() => Promise.resolve({ lines: [] })),
    listAudioDevices: vi.fn(() => Promise.resolve([])),
    listHardwareDevices: vi.fn(() => Promise.resolve([])),
    hardwareStatus: vi.fn(() =>
      Promise.resolve({
        enabled: false,
        active: false,
        reconciled: true,
        device: null,
        version: null,
        error: null,
        max_filters: null,
        mode: "apo-only",
      }),
    ),
    refreshHardware: vi.fn(() =>
      Promise.resolve({
        enabled: false,
        active: false,
        reconciled: true,
        device: null,
        version: null,
        error: null,
        max_filters: null,
        mode: "apo-only",
      }),
    ),
    offloadSelection: vi.fn(() => Promise.resolve([])),
    autostartEnabled: vi.fn(() => Promise.resolve(false)),
    // Mutations — resolve to void / a report.
    applyPreset: ok(),
    toggleBypass: ok(),
    captureCurrent: ok(),
    deletePreset: vi.fn(() => Promise.resolve({ revision: null, variants: null })),
    restoreRevision: ok(),
    createVariant: ok(),
    selectVariant: ok(),
    deleteVariant: vi.fn(() => Promise.resolve(null)),
    restoreVariant: ok(),
    renameVariant: ok(),
    restoreVariants: ok(),
    renamePreset: ok(),
    setCategory: ok(),
    savePreset: ok(),
    applyLive: ok(),
    setTone: ok(),
    setDefaultAudioDevice: ok(),
    setOffloadMode: ok(),
    setAutostart: ok(),
    setHotkeys: vi.fn(() => Promise.resolve([])),
    loadHotkeyBindings: vi.fn(() => Promise.resolve(null)),
    saveHotkeyBindings: ok(),
    loadUiState: vi.fn(() => Promise.resolve(null)),
    saveUiState: ok(),
    readTextFile: vi.fn(() => Promise.resolve("")),
    setPresetsDir: ok(),
    resetPresetsDir: ok(),
    openPresetsDir: ok(),
    importPeacePresets: report(),
    importPeaceFiles: report(),
  };
});

const FLAT_TONE = { bass: 0, mid: 0, treble: 0, invert: false, swap: false };
const rows = (root: ParentNode) => [...root.querySelectorAll(".presets li:not(.empty)")];
// Match on the name alone — the label may carry a version badge (".ver").
const rowFor = (root: ParentNode, name: string) =>
  rows(root).find((li) => {
    const label = li.querySelector(".name");
    if (!label) return false;
    const badge = label.querySelector(".ver")?.textContent ?? "";
    return label.textContent!.replace(badge, "").trim() === name;
  })!;

beforeEach(() => {
  vi.mocked(api.listAudioDevices).mockReset().mockResolvedValue([]);
  vi.mocked(api.setDefaultAudioDevice).mockReset().mockResolvedValue();
  vi.mocked(api.apoStatus).mockResolvedValue({
    installed: true,
    config_path: "C:/config.txt",
    error: null,
    output_state: "active",
    output_name: "Headphones",
  });
  vi.mocked(api.presetsDir).mockResolvedValue("C:/presets");
  vi.mocked(api.bypassed).mockResolvedValue(false);
  vi.mocked(api.getTone).mockResolvedValue(FLAT_TONE);
  vi.mocked(api.activePreset).mockResolvedValue(null); // no active preset → no Editor rendered
  vi.mocked(api.listPresets).mockResolvedValue([]);
  vi.mocked(api.presetCategories).mockResolvedValue({});
  vi.mocked(api.presetVersions).mockResolvedValue({}); // per-test: mocks leak across tests here
  vi.mocked(api.presetVariants).mockResolvedValue({});
  // Offload off by default; tests that engage it override this per-test.
  vi.mocked(api.hardwareStatus).mockResolvedValue({
    enabled: false,
    active: false,
    reconciled: true,
    device: null,
    version: null,
    error: null,
    max_filters: null,
    mode: "apo-only",
  });
});
afterEach(cleanup);

function withLibrary() {
  vi.mocked(api.listPresets).mockResolvedValue(["64 Audio U12t", "Sennheiser HD600"]);
  vi.mocked(api.presetCategories).mockResolvedValue({
    "64 Audio U12t": "iem",
    "Sennheiser HD600": "headphone",
  });
}

describe("App preset list", () => {
  it("shows a small version badge only for presets with history", async () => {
    withLibrary();
    vi.mocked(api.presetVersions).mockResolvedValue({ "Sennheiser HD600": 2 });
    const { container } = render(App);
    await waitFor(() => expect(rows(container).length).toBe(2));
    // Two revisions -> the current content is v3.
    expect(rowFor(container, "Sennheiser HD600").querySelector(".ver")!.textContent).toBe("v3");
    expect(rowFor(container, "64 Audio U12t").querySelector(".ver")).toBeNull();
  });

  it("renders presets from the backend", async () => {
    withLibrary();
    const { container } = render(App);
    await waitFor(() => expect(rows(container).length).toBe(2));
    expect(container.textContent).toContain("64 Audio U12t");
    expect(container.textContent).toContain("Sennheiser HD600");
  });

  it("filters by search query", async () => {
    withLibrary();
    const { container } = render(App);
    await waitFor(() => expect(rows(container).length).toBe(2));
    await fireEvent.input(container.querySelector(".search")!, { target: { value: "64" } });
    expect(rows(container).length).toBe(1);
    expect(rows(container)[0].textContent).toContain("64 Audio U12t");
  });

  it("filters by device type via the icon dropdown", async () => {
    withLibrary();
    const { container } = render(App);
    await waitFor(() => expect(rows(container).length).toBe(2));

    await fireEvent.click(container.querySelector(".type-trigger")!);
    const menu = container.querySelector(".type-menu");
    expect(menu).toBeTruthy();

    const headphone = [...menu!.querySelectorAll(".cat-menu-item")].find(
      (b) => b.textContent!.trim() === "Headphone",
    );
    await fireEvent.click(headphone!);

    expect(rows(container).length).toBe(1);
    expect(rows(container)[0].textContent).toContain("Sennheiser HD600");
  });

  it("only offers device types that some preset uses", async () => {
    withLibrary(); // iem + headphone only
    const { container } = render(App);
    await waitFor(() => expect(rows(container).length).toBe(2));
    await fireEvent.click(container.querySelector(".type-trigger")!);
    const labels = [...container.querySelectorAll(".type-menu .cat-menu-item")].map((b) =>
      b.textContent!.trim(),
    );
    expect(labels).toContain("All types");
    expect(labels).toContain("Headphone");
    expect(labels).toContain("IEM");
    expect(labels).not.toContain("Speaker"); // no speaker presets exist
  });
});

describe("App category assignment", () => {
  it("cycles a preset's category on left-click", async () => {
    withLibrary();
    const { container } = render(App);
    await waitFor(() => expect(rows(container).length).toBe(2));

    await fireEvent.click(rowFor(container, "Sennheiser HD600").querySelector(".cat")!);
    await waitFor(() => expect(api.setCategory).toHaveBeenCalled());
    const calls = vi.mocked(api.setCategory).mock.calls;
    expect(calls[calls.length - 1][0]).toBe("Sennheiser HD600");
  });

  it("assigns a category from the right-click menu", async () => {
    withLibrary();
    const { container } = render(App);
    await waitFor(() => expect(rows(container).length).toBe(2));

    await fireEvent.contextMenu(rowFor(container, "Sennheiser HD600").querySelector(".cat")!, {
      clientX: 20,
      clientY: 20,
    });
    const menu = container.querySelector(".cat-menu:not(.type-menu)");
    expect(menu).toBeTruthy();

    const iem = [...menu!.querySelectorAll(".cat-menu-item")].find(
      (b) => b.textContent!.trim() === "IEM",
    );
    await fireEvent.click(iem!);
    await waitFor(() => expect(api.setCategory).toHaveBeenCalledWith("Sennheiser HD600", "iem"));
  });
});

describe("App settings", () => {
  beforeEach(() => {
    localStorage.clear();
    setFilterSet("full");
    setSpecialtyIcons(false);
    setBluetoothIcons(false);
    setFilterShapes(true);
    setToneStep(0.5);
  });

  it("applies an accent color to the document", async () => {
    const { container } = render(App);
    await fireEvent.click(container.querySelector(".gear")!);
    const swatches = [...container.querySelectorAll<HTMLButtonElement>(".swatch")];

    await fireEvent.click(swatches[1]);
    expect(document.documentElement.style.getPropertyValue("--accent")).toBe(ACCENTS[1].accent);
    expect(swatches[1].classList.contains("sel")).toBe(true);
  });

  it("sets the tone control step", async () => {
    const { container } = render(App);
    await fireEvent.click(container.querySelector(".gear")!);
    const oneDb = [...container.querySelectorAll(".seg-btn")].find((b) =>
      b.textContent!.includes("1 dB"),
    )!;
    await fireEvent.click(oneDb);
    expect(getToneStep()).toBe(1);
  });

  it("switches the editor's filter set", async () => {
    const { container } = render(App);
    await fireEvent.click(container.querySelector(".gear")!);
    const basic = [...container.querySelectorAll(".seg-btn")].find((b) =>
      b.textContent!.includes("Basic"),
    )!;
    await fireEvent.click(basic);
    expect(getFilterSet()).toBe("basic");
  });

  it("toggles a specialty category group", async () => {
    const { container } = render(App);
    await fireEvent.click(container.querySelector(".gear")!);
    const label = [...container.querySelectorAll(".switch")].find((l) =>
      l.textContent!.includes("Specialty"),
    )!;
    const sw = label.querySelector<HTMLInputElement>("input[type='checkbox']")!;

    const before = getSpecialtyIcons();
    sw.checked = !before;
    await fireEvent.change(sw);
    expect(getSpecialtyIcons()).toBe(!before);
  });

  it("registers the Windows startup entry from the Startup switch", async () => {
    vi.mocked(api.autostartEnabled).mockResolvedValue(false);
    const { container } = render(App);
    await fireEvent.click(container.querySelector(".gear")!);
    const label = await waitFor(() => {
      const l = [...container.querySelectorAll(".switch")].find((l) =>
        l.textContent!.includes("Start with Windows"),
      )!;
      // The switch stays disabled until the registry read resolves.
      expect(l.querySelector<HTMLInputElement>("input")!.disabled).toBe(false);
      return l;
    });
    const cb = label.querySelector<HTMLInputElement>("input[type='checkbox']")!;

    expect(cb.checked).toBe(false);
    cb.checked = true;
    await fireEvent.change(cb);
    expect(api.setAutostart).toHaveBeenCalledWith(true);
  });

  it("toggles the filter-shapes handle style", async () => {
    const { container } = render(App);
    await fireEvent.click(container.querySelector(".gear")!);
    const label = [...container.querySelectorAll(".switch")].find((l) =>
      l.textContent!.includes("filter shape"),
    )!;
    const cb = label.querySelector<HTMLInputElement>("input[type='checkbox']")!;

    const before = getFilterShapes();
    cb.checked = !before;
    await fireEvent.change(cb);
    expect(getFilterShapes()).toBe(!before);
  });
});

describe("App without Equalizer APO", () => {
  it("still lists and applies presets, for the hardware-only path", async () => {
    withLibrary();
    vi.mocked(api.apoStatus).mockResolvedValue({
      installed: false,
      config_path: null,
      error: "Equalizer APO registry key not found",
      output_state: "not-installed",
      output_name: "Headphones",
    });
    const { container, getByText } = render(App);

    // The banner explains the situation, but the app is not a brick: the
    // library loads and a preset can be applied (audible via a hardware device
    // in Hardware Only mode).
    await waitFor(() => getByText(/software EQ is off/i));
    await waitFor(() => expect(rows(container).length).toBe(2));

    const search = container.querySelector<HTMLInputElement>(".search")!;
    expect(search.disabled).toBe(false); // gates are backend-ready, not APO-installed
    await fireEvent.input(search, { target: { value: "Senn" } });
    await fireEvent.keyDown(search, { key: "Enter" });
    await waitFor(() => expect(api.applyPreset).toHaveBeenCalledWith("Sennheiser HD600"));
  });

  // APO installed but not reaching the *active output* is a separate failure with a
  // separate fix (its Configurator, not a reinstall), so the banner must name the
  // device rather than repeat "not detected".
  it("names the output when APO isn't enabled for it", async () => {
    withLibrary();
    vi.mocked(api.apoStatus).mockResolvedValue({
      installed: true,
      config_path: "C:/config.txt",
      error: null,
      output_state: "not-on-output",
      output_name: "Odyssey G80SD",
    });
    const { getByText, queryByText } = render(App);

    await waitFor(() => getByText(/isn't enabled for "Odyssey G80SD"/i));
    expect(queryByText(/not detected/i)).toBeNull();
  });

  it("points at the Windows enhancements switch when it's off for the output", async () => {
    withLibrary();
    vi.mocked(api.apoStatus).mockResolvedValue({
      installed: true,
      config_path: "C:/config.txt",
      error: null,
      output_state: "enhancements-off",
      output_name: "Speakers",
    });
    const { getByText } = render(App);

    await waitFor(() => getByText(/Audio enhancements are off for "Speakers"/i));
  });

  // The check runs in the background; until it lands the status is "unknown" and
  // the UI must stay quiet rather than flashing a warning at every launch.
  it("shows no banner while the check is still unknown", async () => {
    withLibrary();
    vi.mocked(api.apoStatus).mockResolvedValue({
      installed: true,
      config_path: "C:/config.txt",
      error: null,
      output_state: "unknown",
      output_name: null,
    });
    const { container, queryByText } = render(App);

    await waitFor(() => expect(rows(container).length).toBe(2));
    expect(queryByText(/software EQ is off/i)).toBeNull();
  });
});

describe("App global hotkeys", () => {
  it("switches to the bound preset when a hotkey fires", async () => {
    withLibrary(); // includes "Sennheiser HD600"
    const { container } = render(App);
    await waitFor(() => expect(rows(container).length).toBe(2));

    const id = addHotkey();
    updateHotkey(id, { key: "1", action: "preset", preset: "Sennheiser HD600" });
    listeners["hotkey-pressed"]({ payload: id });

    await waitFor(() => expect(api.applyPreset).toHaveBeenCalledWith("Sennheiser HD600"));
    removeHotkey(id);
  });

  it("keeps a preset hotkey working after the preset is renamed", async () => {
    withLibrary(); // includes "Sennheiser HD600"
    const { container } = render(App);
    await waitFor(() => expect(rows(container).length).toBe(2));

    const id = addHotkey();
    updateHotkey(id, { key: "1", action: "preset", preset: "Sennheiser HD600" });

    // Rename it in place from the list (double-click the name, type, Enter).
    await fireEvent.dblClick(rowFor(container, "Sennheiser HD600").querySelector(".name")!);
    const input = container.querySelector(".rename-input")!;
    await fireEvent.input(input, { target: { value: "Sennheiser HD650" } });
    vi.mocked(api.listPresets).mockResolvedValue(["64 Audio U12t", "Sennheiser HD650"]);
    await fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(api.renamePreset).toHaveBeenCalledWith("Sennheiser HD600", "Sennheiser HD650"),
    );
    await waitFor(() => expect(container.textContent).toContain("Sennheiser HD650"));

    // The binding followed the rename: pressing it applies the preset under its
    // new name instead of silently doing nothing.
    vi.mocked(api.applyPreset).mockClear();
    listeners["hotkey-pressed"]({ payload: id });
    await waitFor(() => expect(api.applyPreset).toHaveBeenCalledWith("Sennheiser HD650"));
    removeHotkey(id);
  });
  it("nudges the tone by the configured step on a tone hotkey", async () => {
    withLibrary();
    setToneStep(0.5);
    const { container } = render(App);
    await waitFor(() => expect(rows(container).length).toBe(2));

    const id = addHotkey();
    updateHotkey(id, { key: "2", action: "tone-up", tone: "bass" });
    vi.mocked(api.setTone).mockClear();
    listeners["hotkey-pressed"]({ payload: id });

    await waitFor(() => expect(api.setTone).toHaveBeenCalled());
    const last = vi.mocked(api.setTone).mock.calls.at(-1)![0];
    expect(last.bass).toBeCloseTo(0.5);
    removeHotkey(id);
  });

  it("resets the tone on a reset-tone hotkey", async () => {
    withLibrary();
    const { container } = render(App);
    await waitFor(() => expect(rows(container).length).toBe(2));

    const id = addHotkey();
    updateHotkey(id, { key: "0", action: "tone-reset" });
    vi.mocked(api.setTone).mockClear();
    listeners["hotkey-pressed"]({ payload: id });

    await waitFor(() => expect(api.setTone).toHaveBeenCalled());
    expect(vi.mocked(api.setTone).mock.calls.at(-1)![0]).toEqual({
      bass: 0,
      mid: 0,
      treble: 0,
      invert: false,
      swap: false,
    });
    removeHotkey(id);
  });

  it("ignores tone hotkeys and disables the tone panel while Hardware Only is engaged", async () => {
    withLibrary();
    vi.mocked(api.hardwareStatus).mockResolvedValue({
      enabled: true,
      active: true,
      reconciled: true,
      device: null,
      version: null,
      error: null,
      max_filters: 8,
      mode: "hardware-only",
    });
    const { container, getByText } = render(App);
    await waitFor(() => expect(rows(container).length).toBe(2));
    // The tone panel says why it's inert (APO stays flat in this mode).
    await waitFor(() => getByText(/Off in Hardware Only mode/));

    const id = addHotkey();
    updateHotkey(id, { key: "3", action: "tone-up", tone: "bass" });
    vi.mocked(api.setTone).mockClear();
    listeners["hotkey-pressed"]({ payload: id });

    // The hotkey flashes why instead of writing a tone that wouldn't apply.
    await waitFor(() => getByText("Tone is off in Hardware Only mode"));
    expect(api.setTone).not.toHaveBeenCalled();
    removeHotkey(id);
  });

  it("switches the default output device on a device hotkey", async () => {
    vi.mocked(api.listAudioDevices).mockResolvedValue([
      { id: "{0.0.0}.{dac}", name: "USB DAC", is_default: false },
    ]);
    withLibrary();
    const { container } = render(App);
    await waitFor(() => expect(rows(container).length).toBe(2));

    const id = addHotkey();
    updateHotkey(id, { key: "D", action: "device", device: "{0.0.0}.{dac}" });
    listeners["hotkey-pressed"]({ payload: id });

    await waitFor(() => expect(api.setDefaultAudioDevice).toHaveBeenCalledWith("{0.0.0}.{dac}"));
    removeHotkey(id);
  });

  it("recovers a stale device on press, persists it, and clears unavailable in the manager", async () => {
    withLibrary();
    const { container, getByRole } = render(App);
    await waitFor(() => expect(rows(container).length).toBe(2));
    const id = addHotkey();
    updateHotkey(id, {
      key: "D",
      action: "device",
      device: "old",
      deviceName: "Speakers (USB DAC)",
    });
    await fireEvent.click(getByRole("button", { name: "Hotkeys" }));
    await waitFor(() =>
      expect(container.textContent).toContain("Speakers (USB DAC) (unavailable)"),
    );
    // Endpoint changes after startup; there is no focus event to refresh it.
    vi.mocked(api.listAudioDevices).mockResolvedValue([
      { id: "new", name: "Speakers (2- USB DAC)", is_default: false },
    ]);
    vi.mocked(api.saveHotkeyBindings).mockClear();
    focus.cb?.({ payload: false });
    vi.mocked(emit).mockClear();
    listeners["hotkey-pressed"]({ payload: id });
    await waitFor(() => expect(getHotkeys().find((h) => h.id === id)?.device).toBe("new"));
    expect(api.setDefaultAudioDevice).toHaveBeenCalledWith("new");
    const saved = vi.mocked(api.saveHotkeyBindings).mock.calls.at(-1)![0];
    expect(JSON.parse(saved)).toContainEqual(
      expect.objectContaining({
        id,
        device: "new",
        deviceName: "Speakers (2- USB DAC)",
      }),
    );
    expect(localStorage.getItem("fastpeq.hotkeys")).toBe(saved);
    await waitFor(() => expect(container.textContent).not.toContain("(unavailable)"));
    expect(emit).toHaveBeenCalledWith(
      "osd:show",
      expect.objectContaining({ detail: "Speakers (2- USB DAC)" }),
    );
    // A restart loads the repaired association from the authoritative file.
    vi.mocked(api.loadHotkeyBindings).mockResolvedValueOnce(saved);
    await initHotkeys();
    expect(getHotkeys().find((h) => h.id === id)?.device).toBe("new");
    vi.mocked(api.saveHotkeyBindings).mockClear();
    listeners["hotkey-pressed"]({ payload: id });
    await waitFor(() => expect(api.setDefaultAudioDevice).toHaveBeenCalledTimes(2));
    expect(api.saveHotkeyBindings).not.toHaveBeenCalled();
    removeHotkey(id);
  });

  it.each(["missing", "ambiguous", "switch failure", "enumeration failure"])(
    "does not rewrite a device binding or show success on %s",
    async (failure) => {
      withLibrary();
      const { container } = render(App);
      await waitFor(() => expect(rows(container).length).toBe(2));
      const id = addHotkey();
      updateHotkey(id, { key: "D", action: "device", device: "old", deviceName: "USB DAC" });
      const candidates = [{ id: "new", name: "USB DAC", is_default: false }];
      if (failure === "ambiguous")
        candidates.push({ id: "other", name: "USB DAC", is_default: true });
      vi.mocked(api.listAudioDevices).mockResolvedValue(failure === "missing" ? [] : candidates);
      if (failure === "switch failure")
        vi.mocked(api.setDefaultAudioDevice).mockRejectedValueOnce("Switch failed");
      if (failure === "enumeration failure")
        vi.mocked(api.listAudioDevices).mockRejectedValueOnce("Enumeration failed");
      vi.mocked(api.saveHotkeyBindings).mockClear();
      focus.cb?.({ payload: false });
      vi.mocked(emit).mockClear();
      listeners["hotkey-pressed"]({ payload: id });
      const message = {
        missing: "is unavailable",
        ambiguous: "Multiple audio outputs match",
        "switch failure": "Switch failed",
        "enumeration failure": "Enumeration failed",
      }[failure]!;
      await waitFor(() => expect(container.textContent).toContain(message));
      expect(getHotkeys().find((h) => h.id === id)?.device).toBe("old");
      expect(api.saveHotkeyBindings).not.toHaveBeenCalled();
      if (failure !== "switch failure") expect(api.setDefaultAudioDevice).not.toHaveBeenCalled();
      expect(emit).not.toHaveBeenCalledWith("osd:show", expect.anything());
      removeHotkey(id);
    },
  );

  it("does not overwrite a device binding edited during the switch", async () => {
    withLibrary();
    const { container } = render(App);
    await waitFor(() => expect(rows(container).length).toBe(2));
    const id = addHotkey();
    updateHotkey(id, { key: "D", action: "device", device: "old", deviceName: "USB DAC" });
    vi.mocked(api.listAudioDevices).mockResolvedValue([
      { id: "new", name: "USB DAC", is_default: false },
    ]);
    let finish!: () => void;
    vi.mocked(api.setDefaultAudioDevice).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    listeners["hotkey-pressed"]({ payload: id });
    await waitFor(() => expect(api.setDefaultAudioDevice).toHaveBeenCalledWith("new"));
    updateHotkey(id, { device: "user-choice", deviceName: "HDMI" });
    vi.mocked(api.saveHotkeyBindings).mockClear();
    finish();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(getHotkeys().find((h) => h.id === id)?.device).toBe("user-choice");
    expect(api.saveHotkeyBindings).not.toHaveBeenCalled();
    removeHotkey(id);
  });

  it("does not switch or resurrect a binding removed during enumeration", async () => {
    withLibrary();
    const { container } = render(App);
    await waitFor(() => expect(rows(container).length).toBe(2));
    const id = addHotkey();
    updateHotkey(id, { key: "D", action: "device", device: "old", deviceName: "USB DAC" });
    let finish!: (devices: api.AudioDevice[]) => void;
    vi.mocked(api.listAudioDevices).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    listeners["hotkey-pressed"]({ payload: id });
    removeHotkey(id);
    vi.mocked(api.saveHotkeyBindings).mockClear();
    finish([{ id: "new", name: "USB DAC", is_default: false }]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(api.setDefaultAudioDevice).not.toHaveBeenCalled();
    expect(api.saveHotkeyBindings).not.toHaveBeenCalled();
    expect(getHotkeys().some((h) => h.id === id)).toBe(false);
  });

  it("emits an OSD payload for a hotkey fired while the window is unfocused", async () => {
    withLibrary();
    const { container } = render(App);
    await waitFor(() => expect(rows(container).length).toBe(2));

    focus.cb?.({ payload: false }); // window lost focus
    vi.mocked(emit).mockClear();
    const id = addHotkey();
    updateHotkey(id, { key: "1", action: "preset", preset: "Sennheiser HD600" });
    listeners["hotkey-pressed"]({ payload: id });

    await waitFor(() =>
      expect(emit).toHaveBeenCalledWith("osd:show", {
        title: "Preset",
        detail: "Sennheiser HD600",
      }),
    );
    removeHotkey(id);
  });

  it("does not emit an OSD payload while the window is focused", async () => {
    withLibrary();
    const { container } = render(App);
    await waitFor(() => expect(rows(container).length).toBe(2));

    focus.cb?.({ payload: true }); // window focused (also the default)
    vi.mocked(emit).mockClear();
    const id = addHotkey();
    updateHotkey(id, { key: "2", action: "tone-up", tone: "bass" });
    listeners["hotkey-pressed"]({ payload: id });

    await waitFor(() => expect(api.setTone).toHaveBeenCalled()); // the action still ran
    expect(emit).not.toHaveBeenCalledWith("osd:show", expect.anything());
    removeHotkey(id);
  });
});

describe("App bypass", () => {
  const bypassBtn = (root: ParentNode) =>
    [...root.querySelectorAll("button")].find((b) => b.textContent!.trim().startsWith("Bypass"))!;

  // Bugs caught: 0, False positives: 0
  it("stops saying Bypassed once a preset is applied", async () => {
    withLibrary();
    vi.mocked(api.bypassed).mockResolvedValue(true);
    const { container } = render(App);
    await waitFor(() => expect(rows(container).length).toBe(2));
    await waitFor(() => expect(bypassBtn(container).textContent).toContain("Bypassed"));

    await fireEvent.click(rowFor(container, "Sennheiser HD600").querySelector(".name")!);
    await waitFor(() => expect(bypassBtn(container).textContent).not.toContain("Bypassed"));
  });

  // Bugs caught: 0, False positives: 0
  it("brings Auto Preamp up to date when bypass ends, but only for the preset it plays", async () => {
    withLibrary();
    setAutoPreamp(true);
    vi.mocked(api.activePreset).mockResolvedValue("Sennheiser HD600");
    try {
      const { container } = render(App);
      await waitFor(() => expect(api.applyLive).toHaveBeenCalled()); // the editor has loaded
      const changed = async (bypassed: boolean, active: string | null) => {
        vi.mocked(api.bypassed).mockResolvedValue(bypassed);
        vi.mocked(api.activePreset).mockResolvedValue(active);
        listeners["fastpeq:changed"]({ payload: undefined });
        await waitFor(() =>
          expect(bypassBtn(container).textContent!.includes("Bypassed")).toBe(bypassed),
        );
      };

      await changed(true, null);
      vi.mocked(api.applyLive).mockClear();
      await changed(false, "Sennheiser HD600");
      expect(api.applyLive).toHaveBeenCalledTimes(1);

      // The editor shows another preset than the one that plays: hands off.
      await changed(true, null);
      vi.mocked(api.applyLive).mockClear();
      await changed(false, "64 Audio U12t");
      expect(api.applyLive).not.toHaveBeenCalled();
    } finally {
      setAutoPreamp(false);
    }
  });

  // Bugs caught: 0, False positives: 0
  it("saves the volume cap once, when its slider is let go", async () => {
    const { container, getByLabelText } = render(App);
    await fireEvent.click(getByLabelText("Settings"));
    const slider = () => container.querySelector<HTMLInputElement>(".cap-row input")!;
    await waitFor(() => expect(slider()).toBeTruthy());
    const before = getToneVolumeCap();
    vi.mocked(api.saveUiState).mockClear();

    for (const value of ["0.3", "0.35", "0.4"])
      await fireEvent.input(slider(), { target: { value } });
    expect(container.querySelector(".cap-val")!.textContent).toBe("40%"); // follows the drag
    expect(api.saveUiState).not.toHaveBeenCalled();

    await fireEvent.change(slider());
    expect(api.saveUiState).toHaveBeenCalledTimes(1);
    expect(getToneVolumeCap()).toBe(0.4);
    setToneVolumeCap(before);
  });

  // Bugs caught: 0, False positives: 0
  it("asks again which bands are offloaded when the output moves to another device", async () => {
    withLibrary();
    vi.mocked(api.activePreset).mockResolvedValue("Sennheiser HD600");
    const device = (id: string) => ({
      enabled: true,
      active: true,
      reconciled: true,
      device: {
        id,
        name: id,
        manufacturer: "",
        model: id,
        max_filters: 8,
        user_pregain: true,
        commit_to_apply: false,
        commit_delay_ms: 0,
      },
      version: null,
      error: null,
      max_filters: 8,
      mode: "first-x" as const,
    });
    vi.mocked(api.hardwareStatus).mockResolvedValue(device("one"));
    render(App);
    await waitFor(() => expect(api.offloadSelection).toHaveBeenCalled());

    // Another device picks other bands from the same EQ.
    vi.mocked(api.offloadSelection).mockClear();
    vi.mocked(api.hardwareStatus).mockResolvedValue(device("two"));
    listeners["fastpeq:changed"]({ payload: undefined });
    await waitFor(() => expect(api.offloadSelection).toHaveBeenCalled());
  });

  // Bugs caught: 0, False positives: 0
  it("keeps the editor's unsaved edits when bypass ends", async () => {
    withLibrary();
    vi.mocked(api.activePreset).mockResolvedValue("Sennheiser HD600");
    vi.mocked(api.getPreset).mockResolvedValue({
      lines: [
        {
          kind: "Filter",
          value: {
            enabled: true,
            kind: "Peak",
            freq: 120,
            gain: 2,
            q: 1.2,
            index: 1,
            channel: { kind: "both" },
          },
        },
      ],
    });
    try {
      const { container } = render(App);
      const gain = () =>
        container.querySelector<HTMLInputElement>(".field.gain input[type='range']")!;
      await waitFor(() => expect(gain()).toBeTruthy());
      await fireEvent.input(gain(), { target: { value: "5" } });

      vi.mocked(api.bypassed).mockResolvedValue(true);
      vi.mocked(api.activePreset).mockResolvedValue(null);
      await fireEvent.click(bypassBtn(container));
      await waitFor(() => expect(bypassBtn(container).textContent).toContain("Bypassed"));

      // The backend brings back what was live, edits included.
      vi.mocked(api.bypassed).mockResolvedValue(false);
      vi.mocked(api.activePreset).mockResolvedValue("Sennheiser HD600");
      await fireEvent.click(bypassBtn(container));
      await waitFor(() =>
        expect(container.querySelector(".toast")!.textContent).toContain("Restored"),
      );
      expect(gain().value).toBe("5");
      expect(container.querySelector<HTMLButtonElement>(".actions .primary")!.disabled).toBe(false);
    } finally {
      vi.mocked(api.getPreset).mockResolvedValue({ lines: [] });
    }
  });
});

describe("App name-conflict guards", () => {
  it("rejects a new preset whose name collides case-insensitively", async () => {
    withLibrary(); // includes "Sennheiser HD600"
    const { container } = render(App);
    await waitFor(() => expect(rows(container).length).toBe(2));

    await fireEvent.click(container.querySelector(".new-btn")!);
    await fireEvent.input(container.querySelector(".create input")!, {
      target: { value: "sennheiser hd600" },
    });
    const fromScratch = [...container.querySelectorAll(".create-actions button")].find((b) =>
      b.textContent!.includes("From scratch"),
    )!;
    await fireEvent.click(fromScratch);

    expect(api.savePreset).not.toHaveBeenCalled();
    await waitFor(() => expect(container.textContent).toContain("already exists"));
  });
});

describe("App scroll-to-active", () => {
  it("centers the active preset in the list on open", async () => {
    const scrollSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollSpy;
    vi.mocked(api.listPresets).mockResolvedValue(["64 Audio U12t", "Sennheiser HD600"]);
    vi.mocked(api.activePreset).mockResolvedValue("Sennheiser HD600");

    const { container } = render(App);
    await waitFor(() => expect(rows(container).length).toBe(2));
    // The active preset is centered (not left at the top of the list).
    await waitFor(() => expect(scrollSpy).toHaveBeenCalledWith({ block: "center" }));
  });

  it("centers the opened preset after pressing Enter in the search box", async () => {
    const scrollSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollSpy;
    vi.mocked(api.listPresets).mockResolvedValue(["64 Audio U12t", "Sennheiser HD600"]);

    const { container } = render(App);
    await waitFor(() => expect(rows(container).length).toBe(2));
    scrollSpy.mockClear(); // ignore any on-open scroll

    const search = container.querySelector(".search")!;
    await fireEvent.input(search, { target: { value: "Senn" } });
    await fireEvent.keyDown(search, { key: "Enter" });

    // Enter opens the top match, clears the query, and scrolls it into view.
    await waitFor(() => expect(api.applyPreset).toHaveBeenCalledWith("Sennheiser HD600"));
    await waitFor(() => expect(scrollSpy).toHaveBeenCalledWith({ block: "center" }));
  });

  it("re-centers the active preset when returning from settings", async () => {
    const scrollSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollSpy;
    vi.mocked(api.listPresets).mockResolvedValue(["64 Audio U12t", "Sennheiser HD600"]);
    vi.mocked(api.activePreset).mockResolvedValue("Sennheiser HD600");

    const { container } = render(App);
    await waitFor(() => expect(rows(container).length).toBe(2));
    scrollSpy.mockClear(); // ignore the on-open scroll

    await fireEvent.click(container.querySelector(".gear")!); // enter settings
    await fireEvent.click(container.querySelector(".gear")!); // exit settings
    await waitFor(() => expect(scrollSpy).toHaveBeenCalledWith({ block: "center" }));
  });
});

describe("startup offload detection", () => {
  it("shows the active preset immediately with a non-blocking hardware-connecting hint", async () => {
    withLibrary();
    // The active preset resolves from its provenance stamp right away, so it shows
    // immediately — even though the HID reconcile that (re)connects the device is
    // still running.
    vi.mocked(api.activePreset).mockResolvedValue("Sennheiser HD600");
    vi.mocked(api.hardwareStatus).mockResolvedValueOnce({
      enabled: true,
      active: false,
      reconciled: false,
      device: null,
      version: null,
      error: null,
      max_filters: 8,
      mode: "first-x",
    });
    // After the reconcile finishes (backend fires fastpeq:changed): device engaged.
    vi.mocked(api.hardwareStatus).mockResolvedValue({
      enabled: true,
      active: true,
      reconciled: true,
      device: null,
      version: null,
      error: null,
      max_filters: 8,
      mode: "first-x",
    });

    const { container, getByText, queryByText } = render(App);
    await waitFor(() => expect(rows(container).length).toBe(2));
    // The active preset is shown right away (its row is highlighted) — not hidden.
    await waitFor(() => expect(container.querySelector(".presets li.active")).toBeTruthy());
    // …alongside a non-blocking hint that the device is still connecting.
    getByText(/Connecting to your hardware/);
    expect(container.querySelector(".spinner")).toBeTruthy();

    // Reconcile done → the hint clears, and the preset stays put.
    listeners["fastpeq:changed"]({ payload: undefined });
    await waitFor(() => expect(queryByText(/Connecting to your hardware/)).toBeNull());
    expect(container.querySelector(".presets li.active")).toBeTruthy();
  });

  it("shows no connecting hint when offload is disabled", async () => {
    withLibrary();
    // Default mock: offload off, reconciled — a plain software-EQ startup.
    const { container, queryByText } = render(App);
    await waitFor(() => expect(rows(container).length).toBe(2));
    expect(queryByText(/Connecting to your hardware/)).toBeNull();
    expect(container.querySelector(".spinner")).toBeNull();
  });
});

describe("App preset preview", () => {
  const openPreview = async (container: ParentNode, name: string) => {
    await fireEvent.contextMenu(rowFor(container, name).querySelector(".name")!);
    await waitFor(() => expect(container.querySelector(".preview")).toBeTruthy());
  };

  it("opens a read-only preview on right-clicking a preset name", async () => {
    withLibrary();
    vi.mocked(api.applyPreset).mockClear(); // call counts persist across tests here
    vi.mocked(api.getPreset).mockResolvedValue({
      lines: [
        {
          kind: "Filter",
          value: {
            enabled: true,
            kind: "Peak",
            freq: 120,
            gain: 4.5,
            q: 1.2,
            index: 1,
            channel: { kind: "both" },
          },
        },
      ],
    });
    const { container } = render(App);
    await waitFor(() => expect(rows(container).length).toBe(2));

    await openPreview(container, "Sennheiser HD600");
    expect(container.querySelector(".preview")!.textContent).toContain("Sennheiser HD600");
    await waitFor(() => expect(container.querySelectorAll(".preview .prow").length).toBe(1));
    // Nothing in the pane is editable, and right-clicking never applied anything.
    expect(container.querySelectorAll(".preview input, .preview select").length).toBe(0);
    expect(api.applyPreset).not.toHaveBeenCalledWith("Sennheiser HD600");

    // Escape closes it again.
    await fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(container.querySelector(".preview")).toBeNull());
  });

  it("applies the preset and closes on Apply", async () => {
    withLibrary();
    vi.mocked(api.applyPreset).mockClear();
    const { container } = render(App);
    await waitFor(() => expect(rows(container).length).toBe(2));

    await openPreview(container, "64 Audio U12t");
    const apply = [...container.querySelectorAll(".preview button")].find(
      (b) => b.textContent!.trim() === "Apply",
    )!;
    await fireEvent.click(apply);

    await waitFor(() => expect(api.applyPreset).toHaveBeenCalledWith("64 Audio U12t"));
    await waitFor(() => expect(container.querySelector(".preview")).toBeNull());
  });

  it("deletes through the same archival path as the row's X, with Undo", async () => {
    withLibrary();
    vi.mocked(api.deletePreset).mockResolvedValue({
      revision: "1783300512345-delete",
      variants: null,
    });
    const { container } = render(App);
    await waitFor(() => expect(rows(container).length).toBe(2));

    await openPreview(container, "Sennheiser HD600");
    const del = [...container.querySelectorAll(".preview button")].find(
      (b) => b.textContent!.trim() === "Delete",
    )!;
    await fireEvent.click(del);

    await waitFor(() => expect(api.deletePreset).toHaveBeenCalledWith("Sennheiser HD600"));
    await waitFor(() => expect(container.querySelector(".preview")).toBeNull());
    await waitFor(() => expect(container.querySelector(".toast")).toBeTruthy());
    expect(container.querySelector(".toast-action")!.textContent).toBe("Undo");
  });
});

describe("App unsaved changes while Settings or Hotkeys takes the editor's place", () => {
  const peak = (gain: number): api.Config => ({
    lines: [
      {
        kind: "Filter",
        value: {
          enabled: true,
          kind: "Peak",
          freq: 120,
          gain,
          q: 1.2,
          slope: null,
          index: 1,
          channel: { kind: "both" },
        },
      },
    ],
  });
  const gain = (c: HTMLElement) =>
    c.querySelector<HTMLInputElement>(".field.gain input[type='range']")!;
  const save = (c: HTMLElement) => c.querySelector<HTMLButtonElement>(".actions .primary")!;
  const page = (c: HTMLElement, button: string) => fireEvent.click(c.querySelector(button)!);
  /** The gain of the band that plays. */
  const live = () => {
    const [config] = vi.mocked(api.applyLive).mock.calls.at(-1)!;
    const band = config.lines.find((l) => l.kind === "Filter");
    return band?.kind === "Filter" ? band.value.gain : null;
  };

  /** The HD600 with its one band turned from 2 to 5 dB. */
  async function edited() {
    withLibrary();
    vi.mocked(api.activePreset).mockResolvedValue("Sennheiser HD600");
    vi.mocked(api.getPreset).mockResolvedValue(peak(2));
    const { container } = render(App);
    await waitFor(() => expect(gain(container)).toBeTruthy());
    await fireEvent.input(gain(container), { target: { value: "4" } });
    await fireEvent.input(gain(container), { target: { value: "5" } });
    return container;
  }
  afterEach(() => {
    vi.mocked(api.getPreset).mockResolvedValue({ lines: [] });
  });

  // Bugs caught: 0, False positives: 0
  it.each([
    ["Settings", [".gear", ".gear"]],
    ["Hotkeys", [".kbd-btn", ".kbd-btn"]],
    ["one after the other", [".gear", ".kbd-btn", ".kbd-btn"]],
  ])("are back afterward, and still what plays (%s)", async (_, visits) => {
    const container = await edited();
    for (const button of visits) {
      await page(container, button);
      expect(live()).toBe(5); // also the last step of a drag, which waits its turn
    }
    await waitFor(() => expect(gain(container)?.value).toBe("5"));
    expect(save(container).disabled).toBe(false);

    // Undo still knows the way back to what is saved.
    await fireEvent.click(container.querySelector("[aria-label='Undo']")!);
    expect(gain(container).value).toBe("2");
  });

  // Bugs caught: 0, False positives: 0
  it("are what plays again when a compare with the saved version was on", async () => {
    const container = await edited();
    await waitFor(() => expect(live()).toBe(5)); // the edit has landed
    await fireEvent.click(container.querySelector(".compare-btn")!);
    expect(live()).toBe(2);
    await page(container, ".gear");
    expect(live()).toBe(5);
    await page(container, ".gear");
    await waitFor(() => expect(gain(container)?.value).toBe("5"));
  });

  // Bugs caught: 0, False positives: 0
  it("wait on while the preset's file can't be read", async () => {
    const container = await edited();
    await page(container, ".gear");
    vi.mocked(api.getPreset).mockRejectedValueOnce("locked");
    await page(container, ".gear");
    await waitFor(() => expect(container.querySelector(".load-failed")).toBeTruthy());
    await page(container, ".kbd-btn");
    await page(container, ".kbd-btn");
    await waitFor(() => expect(gain(container)?.value).toBe("5"));
    expect(save(container).disabled).toBe(false);
  });

  // Bugs caught: 0, False positives: 0
  it("wait on when the editor is left again before its preset was read", async () => {
    const container = await edited();
    setAutoPreamp(true); // makes an editor write what it loaded
    try {
      await page(container, ".gear");
      let read = (_: api.Config) => {};
      vi.mocked(api.getPreset).mockReturnValueOnce(new Promise((done) => (read = done)));
      await page(container, ".gear");
      await page(container, ".kbd-btn");
      vi.mocked(api.applyLive).mockClear();
      read(peak(2));
      await new Promise((r) => setTimeout(r));
      expect(api.applyLive).not.toHaveBeenCalled();

      await page(container, ".kbd-btn");
      await waitFor(() => expect(gain(container)?.value).toBe("5"));
      expect(save(container).disabled).toBe(false);
    } finally {
      setAutoPreamp(false);
    }
  });

  // Bugs caught: 0, False positives: 0
  it("stay with their preset when the presets folder changes", async () => {
    const container = await edited();
    await page(container, ".gear");
    const folder = async (names: string[], saved: number) => {
      vi.mocked(api.listPresets).mockResolvedValue(names);
      vi.mocked(api.activePreset).mockResolvedValue(names[0]);
      vi.mocked(api.getPreset).mockClear().mockResolvedValue(peak(saved));
      vi.mocked(api.getTone).mockClear();
      listeners["fastpeq:changed"]({ payload: null });
      await waitFor(() => expect(api.getTone).toHaveBeenCalled());
      await tick();
    };
    // A folder with a preset of that name: they are unsaved changes to that one.
    await folder(["Sennheiser HD600"], 3);
    await page(container, ".gear");
    await waitFor(() => expect(gain(container)?.value).toBe("5"));
    expect(save(container).disabled).toBe(false);

    // One where it can't be edited here: they wait, and are back with the next.
    await page(container, ".gear");
    await folder(["Sennheiser HD600"], 3);
    const sections = ["Device: Speakers", "Device: Headphones"].map(
      (value) => ({ kind: "Raw", value }) as const,
    );
    vi.mocked(api.getPreset).mockResolvedValueOnce({ lines: [...sections, ...peak(4).lines] });
    await page(container, ".gear");
    await waitFor(() => expect(gain(container)?.value).toBe("4"));
    expect(save(container).disabled).toBe(true);
    await page(container, ".gear");
    await page(container, ".gear");
    await waitFor(() => expect(gain(container)?.value).toBe("5"));

    // One without it, then another with it: nothing is left to put on that one.
    await page(container, ".gear");
    await folder(["64 Audio U12t"], 1);
    await folder(["Sennheiser HD600"], 3);
    await page(container, ".gear");
    await waitFor(() => expect(gain(container)?.value).toBe("3"));
    expect(save(container).disabled).toBe(true);
  });

  // Bugs caught: 0, False positives: 0
  it("are gone once a preset was loaded meanwhile, like without the visit", async () => {
    const container = await edited();
    await page(container, ".gear");
    const id = addHotkey();
    updateHotkey(id, { action: "preset", preset: "Sennheiser HD600" });
    vi.mocked(api.applyPreset).mockClear();
    listeners["hotkey-pressed"]({ payload: id });
    await waitFor(() => expect(api.applyPreset).toHaveBeenCalled());
    removeHotkey(id);
    await page(container, ".gear");
    await waitFor(() => expect(gain(container)?.value).toBe("2"));
    expect(save(container).disabled).toBe(true);
  });
});

describe("App undo-delete", () => {
  it("offers Undo when delete returns a revision, and restores on click", async () => {
    withLibrary();
    vi.mocked(api.deletePreset).mockResolvedValue({
      revision: "1783300512345-delete",
      variants: null,
    });
    const { container } = render(App);
    await waitFor(() => expect(rows(container).length).toBe(2));

    await fireEvent.click(rowFor(container, "Sennheiser HD600").querySelector(".danger.icon")!);
    await waitFor(() => expect(container.querySelector(".toast")).toBeTruthy());
    expect(container.querySelector(".toast")!.textContent).toContain("Deleted");

    const undo = container.querySelector(".toast-action")!;
    expect(undo.textContent).toBe("Undo");
    await fireEvent.click(undo);

    await waitFor(() =>
      expect(api.restoreRevision).toHaveBeenCalledWith("Sennheiser HD600", "1783300512345-delete"),
    );
    // The category captured before the delete is re-applied on undo.
    await waitFor(() =>
      expect(api.setCategory).toHaveBeenCalledWith("Sennheiser HD600", "headphone"),
    );
    await waitFor(() =>
      expect(container.querySelector(".toast")!.textContent).toContain("Restored"),
    );
    // Taking the action consumed the Undo button.
    expect(container.querySelector(".toast-action")).toBeNull();
  });

  it("shows a plain toast (no dead Undo button) when nothing was snapshotted", async () => {
    withLibrary();
    vi.mocked(api.deletePreset).mockResolvedValue({ revision: null, variants: null });
    vi.mocked(api.restoreRevision).mockClear(); // call counts persist across tests here
    const { container } = render(App);
    await waitFor(() => expect(rows(container).length).toBe(2));

    await fireEvent.click(rowFor(container, "64 Audio U12t").querySelector(".danger.icon")!);
    await waitFor(() => expect(container.querySelector(".toast")).toBeTruthy());
    expect(container.querySelector(".toast")!.textContent).toContain("Deleted");
    expect(container.querySelector(".toast-action")).toBeNull();
    expect(api.restoreRevision).not.toHaveBeenCalled();
  });

  // The deleted preset's view state (imported measurement, target, offset) is
  // kept for the Undo and cleaned up when its toast goes away.
  describe("and the deleted preset's view state", () => {
    const measurement = (name: string) => ({ name, points: [{ freq: 1000, spl: 0 }] });

    /** The library, with a measurement on both presets and the HD600 just deleted. */
    async function deleteHd600() {
      withLibrary();
      vi.mocked(api.deletePreset).mockResolvedValue({
        revision: "1783300512345-delete",
        variants: null,
      });
      const { container } = render(App);
      await waitFor(() => expect(rows(container).length).toBe(2));
      setMeasurement("Sennheiser HD600", measurement("deleted"));
      setTargetId("Sennheiser HD600", "deleted-target");
      setMeasurement("64 Audio U12t", measurement("kept"));
      setTargetId("64 Audio U12t", "kept-target");
      setTargetOffset("64 Audio U12t", 2.5);

      vi.mocked(api.listPresets).mockResolvedValue(["64 Audio U12t"]);
      await fireEvent.click(rowFor(container, "Sennheiser HD600").querySelector(".danger.icon")!);
      await waitFor(() => expect(container.querySelector(".toast-action")).toBeTruthy());
      return container;
    }
    afterEach(() => {
      vi.useRealTimers();
      clearPresetView("Sennheiser HD600");
      clearPresetView("64 Audio U12t");
    });

    // Bugs caught: 0, False positives: 0
    it("gives way to the settings of a preset renamed onto the name", async () => {
      const container = await deleteHd600();

      await fireEvent.dblClick(rowFor(container, "64 Audio U12t").querySelector(".name")!);
      const input = container.querySelector(".rename-input")!;
      await fireEvent.input(input, { target: { value: "Sennheiser HD600" } });
      vi.mocked(api.listPresets).mockResolvedValue(["Sennheiser HD600"]);
      await fireEvent.keyDown(input, { key: "Enter" });
      await waitFor(() =>
        expect(container.querySelector(".toast")!.textContent).toContain("Renamed"),
      );

      expect(getMeasurement("Sennheiser HD600")?.name).toBe("kept");
      expect(getTargetId("Sennheiser HD600")).toBe("kept-target");
      expect(getTargetOffset("Sennheiser HD600")).toBe(2.5);
      expect(getMeasurement("64 Audio U12t")).toBeNull();
    });

    // Bugs caught: 0, False positives: 0
    it("is not inherited by a new preset created under the name", async () => {
      const container = await deleteHd600();

      await fireEvent.click(container.querySelector(".new-btn")!);
      await fireEvent.input(container.querySelector(".create input")!, {
        target: { value: "Sennheiser HD600" },
      });
      const fromScratch = [...container.querySelectorAll(".create-actions button")].find((b) =>
        b.textContent!.includes("From scratch"),
      )!;
      withLibrary();
      await fireEvent.click(fromScratch);
      await waitFor(() =>
        expect(container.querySelector(".toast")!.textContent).toContain("Created"),
      );

      expect(getMeasurement("Sennheiser HD600")).toBeNull();
      expect(getTargetId("Sennheiser HD600")).toBe("flat");
      expect(getMeasurement("64 Audio U12t")?.name).toBe("kept");
    });

    // Bugs caught: 0, False positives: 0
    it("comes back with Undo", async () => {
      const container = await deleteHd600();

      withLibrary();
      await fireEvent.click(container.querySelector(".toast-action")!);
      await waitFor(() =>
        expect(container.querySelector(".toast")!.textContent).toContain("Restored"),
      );

      expect(getMeasurement("Sennheiser HD600")?.name).toBe("deleted");
      expect(getTargetId("Sennheiser HD600")).toBe("deleted-target");
    });

    // Bugs caught: 0, False positives: 0
    it("is removed once the Undo toast expires", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const container = await deleteHd600();
      expect(getMeasurement("Sennheiser HD600")?.name).toBe("deleted");

      await vi.advanceTimersByTimeAsync(8000);

      expect(container.querySelector(".toast")).toBeNull();
      expect(getMeasurement("Sennheiser HD600")).toBeNull();
      expect(getMeasurement("64 Audio U12t")?.name).toBe("kept");
    });
  });
});

describe("App sub-presets", () => {
  // HD600 has two pad variants with "Dekoni" selected; the U12t has none.
  function withVariants() {
    withLibrary();
    vi.mocked(api.presetVariants).mockResolvedValue({
      "Sennheiser HD600": { variants: ["Default", "Dekoni"], selected: "Dekoni" },
    });
  }
  // The row's expand caret (only on presets that have variants).
  const toggle = (container: ParentNode, name: string) =>
    rowFor(container, name).querySelector<HTMLButtonElement>(".variant-toggle");
  const variantBtn = (container: ParentNode) =>
    container.querySelector<HTMLButtonElement>(".variant-btn")!;
  async function expand(container: ParentNode, name: string) {
    await fireEvent.click(toggle(container, name)!);
    await waitFor(() => expect(rowFor(container, name).querySelector(".variants")).toBeTruthy());
    return rowFor(container, name).querySelector(".variants")!;
  }
  const variantRow = (list: Element, label: string) =>
    [...list.querySelectorAll(".variant-row")].find(
      (r) => r.querySelector(".variant-item")?.textContent!.trim() === label,
    )!;
  // The variant the preset loads: the marked one in its expanded list.
  const selectedVariant = (container: ParentNode, name: string) =>
    rowFor(container, name).querySelector(".variant-item.sel")?.textContent!.trim();

  beforeEach(() => {
    setSubPresets(true);
    vi.mocked(api.applyPreset).mockClear();
    vi.mocked(api.selectVariant).mockClear();
    vi.mocked(api.createVariant).mockClear();
    vi.mocked(api.deleteVariant).mockReset().mockResolvedValue(null);
    vi.mocked(api.restoreVariant).mockClear();
    vi.mocked(api.renameVariant).mockClear();
  });

  it("names the selected variant in the OSD, as the editor words it", async () => {
    withVariants();
    const { container } = render(App);
    await waitFor(() => expect(toggle(container, "Sennheiser HD600")).toBeTruthy());

    focus.cb?.({ payload: false }); // window lost focus
    vi.mocked(emit).mockClear();
    const id = addHotkey();
    updateHotkey(id, { key: "1", action: "preset", preset: "Sennheiser HD600" });
    listeners["hotkey-pressed"]({ payload: id });
    await waitFor(() =>
      expect(emit).toHaveBeenCalledWith("osd:show", {
        title: "Preset",
        detail: "Sennheiser HD600 · Dekoni pads",
      }),
    );
    removeHotkey(id);
  });

  it("keeps the editor on the picked variant even when applying it fails", async () => {
    withVariants();
    vi.mocked(api.applyPreset).mockRejectedValueOnce("config.txt is read-only");
    const { container } = render(App);
    await waitFor(() => expect(toggle(container, "Sennheiser HD600")).toBeTruthy());
    vi.mocked(api.getPreset).mockClear();

    const list = await expand(container, "Sennheiser HD600");
    await fireEvent.click(variantRow(list, "Default pads").querySelector(".variant-item")!);
    await waitFor(() =>
      expect(container.querySelector(".toast")!.textContent).toContain("read-only"),
    );
    // The file already mirrors Default, so the editor opened on it regardless
    // (a Save must never write the old variant's filters into the new one)...
    expect(api.getPreset).toHaveBeenCalledWith("Sennheiser HD600");
    expect(selectedVariant(container, "Sennheiser HD600")).toBe("Default pads");
    // ...while nothing claims it is playing.
    expect(rowFor(container, "Sennheiser HD600").classList).not.toContain("active");
  });

  it("still offers Undo when the fallback variant fails to apply", async () => {
    withVariants();
    vi.mocked(api.deleteVariant).mockResolvedValue("Dekoni.txt");
    vi.mocked(api.activePreset).mockResolvedValue("Sennheiser HD600"); // it is playing
    const { container } = render(App);
    await waitFor(() => expect(toggle(container, "Sennheiser HD600")).toBeTruthy());

    vi.mocked(api.applyPreset).mockRejectedValueOnce("config.txt is read-only");
    const list = await expand(container, "Sennheiser HD600");
    await fireEvent.click(variantRow(list, "Dekoni pads").querySelector(".danger.icon")!);
    await waitFor(() => expect(container.querySelector(".toast-action")).toBeTruthy());
    const text = container.querySelector(".toast")!.textContent!;
    expect(text).toContain("Deleted “Dekoni pads”");
    expect(text).toContain("could not apply: config.txt is read-only");
  });

  it("shows an expand caret only for presets that have variants, listing them inline", async () => {
    withVariants();
    const { container } = render(App);
    await waitFor(() => expect(rows(container).length).toBe(2));

    await waitFor(() => expect(toggle(container, "Sennheiser HD600")).toBeTruthy());
    expect(toggle(container, "64 Audio U12t")).toBeNull();
    // The name button's own text stays the bare name (the badge/scan contract).
    expect(rowFor(container, "Sennheiser HD600").querySelector(".name")!.textContent!.trim()).toBe(
      "Sennheiser HD600",
    );
    // Collapsed until the caret is clicked.
    expect(container.querySelector(".variants")).toBeNull();
    expect(toggle(container, "Sennheiser HD600")!.getAttribute("aria-expanded")).toBe("false");

    const list = await expand(container, "Sennheiser HD600");
    expect(toggle(container, "Sennheiser HD600")!.getAttribute("aria-expanded")).toBe("true");
    const labels = [...list.querySelectorAll(".variant-item")].map((b) => b.textContent!.trim());
    expect(labels).toEqual(["Default pads", "Dekoni pads"]);
    expect(selectedVariant(container, "Sennheiser HD600")).toBe("Dekoni pads");
    // Every variant carries its own rename and delete buttons.
    for (const label of labels) {
      const actions = [...variantRow(list, label).querySelectorAll(".row-actions button")];
      expect(actions.map((b) => b.getAttribute("title"))).toEqual(["Rename", "Delete"]);
    }
    // The variant rows are not preset rows.
    expect(rows(container).length).toBe(2);

    await fireEvent.click(toggle(container, "Sennheiser HD600")!);
    await waitFor(() => expect(container.querySelector(".variants")).toBeNull());
  });

  it("loads the preset (its selected variant) on a row click and on its hotkey", async () => {
    withVariants();
    const { container } = render(App);
    await waitFor(() => expect(toggle(container, "Sennheiser HD600")).toBeTruthy());

    await fireEvent.click(rowFor(container, "Sennheiser HD600").querySelector(".name")!);
    await waitFor(() => expect(api.applyPreset).toHaveBeenCalledWith("Sennheiser HD600"));

    vi.mocked(api.applyPreset).mockClear();
    const id = addHotkey();
    updateHotkey(id, { key: "1", action: "preset", preset: "Sennheiser HD600" });
    listeners["hotkey-pressed"]({ payload: id });
    await waitFor(() => expect(api.applyPreset).toHaveBeenCalledWith("Sennheiser HD600"));
    removeHotkey(id);
    // Nothing re-selects: the preset file already mirrors the selected variant.
    expect(api.selectVariant).not.toHaveBeenCalled();
  });

  it("picking a variant from the list selects it, then loads the preset", async () => {
    withVariants();
    const { container } = render(App);
    await waitFor(() => expect(toggle(container, "Sennheiser HD600")).toBeTruthy());

    const list = await expand(container, "Sennheiser HD600");
    await fireEvent.click(variantRow(list, "Default pads").querySelector(".variant-item")!);
    await waitFor(() =>
      expect(api.selectVariant).toHaveBeenCalledWith("Sennheiser HD600", "Default"),
    );
    await waitFor(() => expect(api.applyPreset).toHaveBeenCalledWith("Sennheiser HD600"));
    // The order matters: the file must mirror the pick before it is applied.
    expect(vi.mocked(api.selectVariant).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(api.applyPreset).mock.invocationCallOrder[0],
    );
    // The list stays open, marking the new pick.
    await waitFor(() =>
      expect(selectedVariant(container, "Sennheiser HD600")).toBe("Default pads"),
    );
  });

  it("labels the create button by the selected preset's device type", async () => {
    vi.mocked(api.listPresets).mockResolvedValue(["64 Audio U12t", "Genelec", "Sennheiser HD600"]);
    vi.mocked(api.presetCategories).mockResolvedValue({
      "64 Audio U12t": "iem",
      "Sennheiser HD600": "headphone",
    });
    const { container } = render(App);
    await waitFor(() => expect(rows(container).length).toBe(3));

    expect(variantBtn(container).disabled).toBe(true); // nothing selected yet
    await fireEvent.click(rowFor(container, "Sennheiser HD600").querySelector(".name")!);
    await waitFor(() => expect(variantBtn(container).disabled).toBe(false));
    expect(variantBtn(container).textContent!.trim()).toBe("+ New Pads");
    await fireEvent.click(rowFor(container, "64 Audio U12t").querySelector(".name")!);
    await waitFor(() => expect(variantBtn(container).textContent!.trim()).toBe("+ New Tips"));
    await fireEvent.click(rowFor(container, "Genelec").querySelector(".name")!);
    await waitFor(() => expect(variantBtn(container).textContent!.trim()).toBe("+ sub-preset"));
  });

  it("creates a variant of the selected preset and switches to it", async () => {
    withVariants();
    const { container } = render(App);
    await waitFor(() => expect(rows(container).length).toBe(2));
    await fireEvent.click(rowFor(container, "Sennheiser HD600").querySelector(".name")!);
    await waitFor(() => expect(variantBtn(container).disabled).toBe(false));

    await fireEvent.click(variantBtn(container));
    const input = container.querySelector<HTMLInputElement>(".create input")!;
    expect(input.placeholder).toBe("Pad name");
    // One Create button: a variant always copies its parent, no "from scratch".
    const actions = [...container.querySelectorAll(".create-actions button")].map((b) =>
      b.textContent!.trim(),
    );
    expect(actions).toEqual(["Create", "Cancel"]);

    await fireEvent.input(input, { target: { value: "Brainwavz" } });
    vi.mocked(api.presetVariants).mockResolvedValue({
      "Sennheiser HD600": {
        variants: ["Brainwavz", "Default", "Dekoni"],
        selected: "Brainwavz",
      },
    });
    await fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() =>
      expect(api.createVariant).toHaveBeenCalledWith("Sennheiser HD600", "Brainwavz"),
    );
    await waitFor(() => expect(api.applyPreset).toHaveBeenCalledWith("Sennheiser HD600"));
    // The preset's list opens on the new variant, marked as the one it loads.
    await waitFor(() =>
      expect(selectedVariant(container, "Sennheiser HD600")).toBe("Brainwavz pads"),
    );
    expect(container.querySelector(".create")).toBeNull();
    expect(api.savePreset).not.toHaveBeenCalled(); // never "from scratch"
  });

  it("saves unsaved editor edits into the new variant, not into the previous pads", async () => {
    withVariants();
    vi.mocked(api.savePreset).mockClear();
    vi.mocked(api.getPreset).mockResolvedValue({
      lines: [
        {
          kind: "Filter",
          value: {
            enabled: true,
            kind: "Peak",
            freq: 120,
            gain: 2,
            q: 1.2,
            index: 1,
            channel: { kind: "both" },
          },
        },
      ],
    });
    const { container } = render(App);
    await waitFor(() => expect(rows(container).length).toBe(2));
    await fireEvent.click(rowFor(container, "Sennheiser HD600").querySelector(".name")!);
    const gain = await waitFor(() => {
      const el = container.querySelector<HTMLInputElement>(".field.gain input[type='range']");
      expect(el).toBeTruthy();
      return el!;
    });
    await fireEvent.input(gain, { target: { value: "5" } });
    const saveBtn = container.querySelector<HTMLButtonElement>(".actions .primary")!;
    await waitFor(() => expect(saveBtn.disabled).toBe(false)); // the editor is dirty

    await fireEvent.click(variantBtn(container));
    const input = container.querySelector<HTMLInputElement>(".create input")!;
    await fireEvent.input(input, { target: { value: "Brainwavz" } });
    await fireEvent.keyDown(input, { key: "Enter" });

    // Create first (the previous pads keep what was saved), then save the
    // tuning: the preset file mirrors the new variant, so that is where it lands.
    await waitFor(() =>
      expect(api.savePreset).toHaveBeenCalledWith("Sennheiser HD600", expect.anything()),
    );
    const saved = vi.mocked(api.savePreset).mock.calls[0][1];
    expect(saved.lines.some((l) => l.kind === "Filter" && l.value.gain === 5)).toBe(true);
    const first = (fn: { mock: { invocationCallOrder: number[] } }) =>
      fn.mock.invocationCallOrder[0];
    expect(first(vi.mocked(api.createVariant))).toBeLessThan(first(vi.mocked(api.savePreset)));
    await waitFor(() => expect(api.applyPreset).toHaveBeenCalledTimes(2)); // row click, then the roll
    expect(first(vi.mocked(api.savePreset))).toBeLessThan(
      vi.mocked(api.applyPreset).mock.invocationCallOrder[1],
    );
    vi.mocked(api.getPreset).mockResolvedValue({ lines: [] });
  });

  it("shows the created variant and keeps the edits when saving the tuning fails", async () => {
    withVariants();
    vi.mocked(api.savePreset).mockClear().mockRejectedValueOnce("HD600.txt is read-only");
    vi.mocked(api.getPreset).mockResolvedValue({
      lines: [
        {
          kind: "Filter",
          value: {
            enabled: true,
            kind: "Peak",
            freq: 120,
            gain: 2,
            q: 1.2,
            index: 1,
            channel: { kind: "both" },
          },
        },
      ],
    });
    const { container } = render(App);
    await waitFor(() => expect(rows(container).length).toBe(2));
    await fireEvent.click(rowFor(container, "Sennheiser HD600").querySelector(".name")!);
    const gain = await waitFor(() => {
      const el = container.querySelector<HTMLInputElement>(".field.gain input[type='range']");
      expect(el).toBeTruthy();
      return el!;
    });
    await fireEvent.input(gain, { target: { value: "5" } });
    const saveBtn = container.querySelector<HTMLButtonElement>(".actions .primary")!;
    await waitFor(() => expect(saveBtn.disabled).toBe(false)); // the editor is dirty

    vi.mocked(api.presetVariants).mockResolvedValue({
      "Sennheiser HD600": {
        variants: ["Brainwavz", "Default", "Dekoni"],
        selected: "Brainwavz",
      },
    });
    await fireEvent.click(variantBtn(container));
    const input = container.querySelector<HTMLInputElement>(".create input")!;
    await fireEvent.input(input, { target: { value: "Brainwavz" } });
    await fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() =>
      expect(container.querySelector(".toast")!.textContent).toContain("could not save the tuning"),
    );
    // The variant was created and selected, so the panel says so...
    await waitFor(() =>
      expect(selectedVariant(container, "Sennheiser HD600")).toBe("Brainwavz pads"),
    );
    // ...the editor keeps the unsaved edits (its Save now writes them into it)...
    expect(saveBtn.disabled).toBe(false);
    // ...and nothing was applied on top of the failure.
    expect(api.applyPreset).toHaveBeenCalledTimes(1); // the row click only
    vi.mocked(api.getPreset).mockResolvedValue({ lines: [] });
  });

  it("rejects a variant name that is taken — including the Default a first roll seeds", async () => {
    withLibrary(); // no variants anywhere yet
    const { container } = render(App);
    await waitFor(() => expect(rows(container).length).toBe(2));
    await fireEvent.click(rowFor(container, "64 Audio U12t").querySelector(".name")!);
    await waitFor(() => expect(variantBtn(container).disabled).toBe(false));
    expect(variantBtn(container).textContent!.trim()).toBe("+ New Tips");

    await fireEvent.click(variantBtn(container));
    const input = container.querySelector<HTMLInputElement>(".create input")!;
    expect(input.placeholder).toBe("Tip name");
    await fireEvent.input(input, { target: { value: "default" } });
    await fireEvent.click(
      [...container.querySelectorAll(".create-actions button")].find(
        (b) => b.textContent!.trim() === "Create",
      )!,
    );

    await waitFor(() => expect(container.textContent).toContain("already exists"));
    expect(api.createVariant).not.toHaveBeenCalled();
  });

  it("hides the caret and the create button when sub-presets are switched off", async () => {
    withVariants();
    setSubPresets(false);
    const { container } = render(App);
    await waitFor(() => expect(rows(container).length).toBe(2));

    expect(toggle(container, "Sennheiser HD600")).toBeNull();
    expect(container.querySelector(".variant-btn")).toBeNull();
    expect(container.querySelector(".new-btn")).toBeTruthy();
    // The preset still loads — whatever variant its file mirrors.
    await fireEvent.click(rowFor(container, "Sennheiser HD600").querySelector(".name")!);
    await waitFor(() => expect(api.applyPreset).toHaveBeenCalledWith("Sennheiser HD600"));
  });

  it("deletes a variant from the list, with Undo re-selecting it", async () => {
    withVariants();
    vi.mocked(api.deleteVariant).mockResolvedValue("Dekoni.txt");
    const { container } = render(App);
    await waitFor(() => expect(toggle(container, "Sennheiser HD600")).toBeTruthy());

    const list = await expand(container, "Sennheiser HD600");
    await fireEvent.click(variantRow(list, "Dekoni pads").querySelector(".danger.icon")!);
    await waitFor(() =>
      expect(api.deleteVariant).toHaveBeenCalledWith("Sennheiser HD600", "Dekoni"),
    );
    await waitFor(() => expect(container.querySelector(".toast")).toBeTruthy());
    expect(container.querySelector(".toast")!.textContent).toContain("Deleted “Dekoni pads”");

    await fireEvent.click(container.querySelector(".toast-action")!);
    await waitFor(() =>
      expect(api.restoreVariant).toHaveBeenCalledWith("Sennheiser HD600", "Dekoni", "Dekoni.txt"),
    );
    // It was the selected variant, so the undo re-selects it.
    await waitFor(() =>
      expect(api.selectVariant).toHaveBeenCalledWith("Sennheiser HD600", "Dekoni"),
    );
    await waitFor(() =>
      expect(container.querySelector(".toast")!.textContent).toContain("Restored"),
    );
  });

  it("renames a variant inline from the list", async () => {
    withVariants();
    const { container } = render(App);
    await waitFor(() => expect(toggle(container, "Sennheiser HD600")).toBeTruthy());

    const list = await expand(container, "Sennheiser HD600");
    await fireEvent.click(variantRow(list, "Dekoni pads").querySelector('[title="Rename"]')!);
    const input = container.querySelector<HTMLInputElement>(".variant-rename")!;
    expect(input.value).toBe("Dekoni");
    await fireEvent.input(input, { target: { value: "Dekoni Elite" } });
    await fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() =>
      expect(api.renameVariant).toHaveBeenCalledWith("Sennheiser HD600", "Dekoni", "Dekoni Elite"),
    );
  });

  it("offers no variant to pick while an operation is still running", async () => {
    // A pick landing mid-create would re-point the preset file before the
    // create saves the tuning, sending it into the wrong pads.
    withVariants();
    let finish!: () => void;
    vi.mocked(api.selectVariant).mockImplementationOnce(
      () => new Promise<void>((resolve) => (finish = resolve)),
    );
    const { container } = render(App);
    await waitFor(() => expect(toggle(container, "Sennheiser HD600")).toBeTruthy());

    const list = await expand(container, "Sennheiser HD600");
    await fireEvent.click(variantRow(list, "Default pads").querySelector(".variant-item")!);
    const items = () => [...list.querySelectorAll<HTMLButtonElement>(".variant-item")];
    await waitFor(() => expect(items().every((b) => b.disabled)).toBe(true));
    await fireEvent.click(variantRow(list, "Dekoni pads").querySelector(".variant-item")!);
    expect(api.selectVariant).toHaveBeenCalledTimes(1);

    finish();
    await waitFor(() => expect(items().every((b) => !b.disabled)).toBe(true));
  });

  it("keeps a preset's variant list open across a rename and a Settings round trip", async () => {
    withVariants();
    const { container } = render(App);
    await waitFor(() => expect(toggle(container, "Sennheiser HD600")).toBeTruthy());
    await expand(container, "Sennheiser HD600");

    await fireEvent.dblClick(rowFor(container, "Sennheiser HD600").querySelector(".name")!);
    const input = container.querySelector(".rename-input")!;
    await fireEvent.input(input, { target: { value: "Sennheiser HD650" } });
    vi.mocked(api.listPresets).mockResolvedValue(["64 Audio U12t", "Sennheiser HD650"]);
    vi.mocked(api.presetVariants).mockResolvedValue({
      "Sennheiser HD650": { variants: ["Default", "Dekoni"], selected: "Dekoni" },
    });
    await fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(rowFor(container, "Sennheiser HD650")).toBeTruthy());
    expect(rowFor(container, "Sennheiser HD650").querySelector(".variants")).toBeTruthy();

    // Settings replaces the preset list; coming back rebuilds it, still open.
    const gear = container.querySelector<HTMLButtonElement>("button.gear")!;
    await fireEvent.click(gear);
    await waitFor(() => expect(rows(container).length).toBe(0));
    await fireEvent.click(gear);
    await waitFor(() => expect(rows(container).length).toBe(2));
    expect(rowFor(container, "Sennheiser HD650").querySelector(".variants")).toBeTruthy();
  });

  it("undoing a preset delete brings its variants back and re-selects", async () => {
    withVariants();
    vi.mocked(api.deletePreset).mockResolvedValue({
      revision: "1783300512345-delete",
      variants: { archive: ".variants-1783300512345", selected: "Dekoni" },
    });
    vi.mocked(api.restoreVariants).mockClear();
    const { container } = render(App);
    await waitFor(() => expect(rows(container).length).toBe(2));

    await fireEvent.click(rowFor(container, "Sennheiser HD600").querySelector(".danger.icon")!);
    await waitFor(() => expect(container.querySelector(".toast-action")).toBeTruthy());
    await fireEvent.click(container.querySelector(".toast-action")!);

    await waitFor(() =>
      expect(api.restoreRevision).toHaveBeenCalledWith("Sennheiser HD600", "1783300512345-delete"),
    );
    await waitFor(() =>
      expect(api.restoreVariants).toHaveBeenCalledWith(
        "Sennheiser HD600",
        ".variants-1783300512345",
      ),
    );
    await waitFor(() =>
      expect(api.selectVariant).toHaveBeenCalledWith("Sennheiser HD600", "Dekoni"),
    );
    await waitFor(() =>
      expect(container.querySelector(".toast")!.textContent).toContain("Restored"),
    );
  });
});
