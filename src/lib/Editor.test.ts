// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from "vite-plus/test";
import { tick } from "svelte";
import { render, fireEvent, cleanup, waitFor } from "@testing-library/svelte";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import type { Config } from "./types";
import * as api from "./api";
import { setAutoPreamp } from "./prefs.svelte";
import { addTarget, removeTarget } from "./targets.svelte";
import {
  getTargetId,
  setTargetId,
  getMeasurement,
  setMeasurement,
  getCompensate,
  setCompensate,
  getShowMeasRef,
  getTargetOffset,
} from "./preset-view.svelte";
import { longDate } from "./time";
import Editor from "./Editor.svelte";

// The IPC calls the Editor (and the stores it persists through — prefs,
// preset-view, targets) touches; an explicit mock is clearer than auto-mock
// and resolves the mutations to void by default.
vi.mock("./api", () => ({
  getPreset: vi.fn(),
  applyLive: vi.fn(() => Promise.resolve()),
  savePreset: vi.fn(() => Promise.resolve()),
  readTextFile: vi.fn(() => Promise.resolve("")),
  offloadSelection: vi.fn(() => Promise.resolve([])),
  loadUiState: vi.fn(() => Promise.resolve(null)),
  saveUiState: vi.fn(() => Promise.resolve()),
  presetHistory: vi.fn(() => Promise.resolve([])),
  getRevision: vi.fn(),
  setRevisionTag: vi.fn(() => Promise.resolve()),
  deleteRevision: vi.fn(() => Promise.resolve()),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));

const FLAT_TONE = { bass: 0, mid: 0, treble: 0, invert: false, swap: false };

function cfg(preamp: number, peaks: Array<[number, number, number]>): Config {
  const lines: Config["lines"] = [];
  if (preamp !== 0) {
    lines.push({ kind: "Preamp", value: { gain: preamp, channel: { kind: "both" } } });
  }
  peaks.forEach(([freq, gain, q], i) =>
    lines.push({
      kind: "Filter",
      value: {
        enabled: true,
        kind: "Peak",
        freq,
        gain,
        q,
        index: i + 1,
        channel: { kind: "both" },
      },
    }),
  );
  return { lines };
}

function renderEditor(config: Config, props: Record<string, unknown> = {}) {
  vi.mocked(api.getPreset).mockResolvedValue(config);
  return render(Editor, {
    props: {
      name: "Test",
      tone: FLAT_TONE,
      bypassed: false,
      reloadToken: 0,
      onApplied: vi.fn(),
      ...props,
    },
  });
}

const bandCount = (root: ParentNode) => root.querySelectorAll(".band").length;

afterEach(cleanup);

describe("Editor", () => {
  it("loads a preset's filters as bands", async () => {
    const { container } = renderEditor(
      cfg(-10, [
        [100, 3, 1],
        [1000, -2, 2],
      ]),
    );
    await waitFor(() => expect(bandCount(container)).toBe(2));
  });

  it("adds a band", async () => {
    const { container } = renderEditor(cfg(-10, [[100, 0, 1]]));
    await waitFor(() => expect(bandCount(container)).toBe(1));
    await fireEvent.click(container.querySelector(".band-actions .add")!);
    expect(bandCount(container)).toBe(2);
  });

  it("filters the full L+R list with the APO/HW-only buttons in a hybrid offload mode", async () => {
    vi.mocked(api.offloadSelection).mockResolvedValue([0]); // only the first band
    const { container } = renderEditor(
      cfg(0, [
        [100, 3, 1],
        [1000, 3, 1],
      ]),
      {
        offloadActive: true,
      },
    );
    // The tabs stay the plain channel lists; the full L+R list shows both bands
    // with their engine statuses once the backend selection lands.
    await waitFor(() => expect(bandCount(container)).toBe(2));
    await waitFor(() => expect(container.querySelector(".status.hw")).toBeTruthy());
    const tabLabels = [...container.querySelectorAll(".view-seg button")].map((b) =>
      b.textContent!.trim(),
    );
    expect(tabLabels).toEqual(["L+R · 2", "L", "R"]);
    const statuses = () =>
      [...container.querySelectorAll(".band .status")].map((s) => s.textContent!.trim());
    expect(statuses()).toEqual(["HW", "APO"]);

    // "HW only" narrows the list to the offloaded band; clicking it again
    // restores the full list; "APO only" shows the software remainder.
    const engineBtns = () => [
      ...container.querySelectorAll<HTMLButtonElement>(".engine-seg button"),
    ];
    expect(engineBtns().map((b) => b.textContent!.trim())).toEqual(["APO only", "HW only"]);
    await fireEvent.click(engineBtns()[1]);
    expect(statuses()).toEqual(["HW"]);
    expect(engineBtns()[1].classList.contains("sel")).toBe(true);
    await fireEvent.click(engineBtns()[1]);
    expect(statuses()).toEqual(["HW", "APO"]);
    await fireEvent.click(engineBtns()[0]);
    expect(statuses()).toEqual(["APO"]);
  });

  it("mutes enabled bands that don't fit the device in Hardware Only mode", async () => {
    vi.mocked(api.offloadSelection).mockResolvedValue([0]); // only the first band fits
    const { container } = renderEditor(
      cfg(0, [
        [100, 3, 1],
        [1000, 3, 1],
      ]),
      {
        offloadActive: true,
        hardwareOnly: true,
        forceAutoPreamp: true,
      },
    );
    // Hardware Only keeps binary ON/OFF statuses and offers no engine filter —
    // there is only one engine.
    await waitFor(() => expect(bandCount(container)).toBe(2));
    // Wait for the debounced backend selection to land (until then every band
    // transiently reads as muted, since nothing is on the device yet).
    await waitFor(() =>
      expect(container.querySelectorAll(".band")[0].classList.contains("muted")).toBe(false),
    );

    // The fitting band runs on the device; the other is enabled but silent —
    // APO stays flat, so it runs nowhere and reads as muted (hollow ON).
    const bandRows = container.querySelectorAll(".band");
    expect(bandRows[0].querySelector(".status")!.textContent!.trim()).toBe("ON");
    expect(bandRows[0].querySelector(".status.silent")).toBeNull();
    expect(bandRows[1].querySelector(".status")!.textContent!.trim()).toBe("ON");
    expect(bandRows[1].querySelector(".status.silent")).toBeTruthy();
    expect(bandRows[1].classList.contains("muted")).toBe(true);
    expect(container.querySelector(".engine-seg")).toBeNull();
  });

  it("pins the APO preamp to 0 in Hardware Only mode", async () => {
    vi.mocked(api.offloadSelection).mockResolvedValue([0]);
    // The preset carries a -6 dB preamp, but the APO stage doesn't exist in this
    // mode — only the device pregain (covering the +6 boost) attenuates.
    const { container } = renderEditor(cfg(-6, [[1000, 6, 1]]), {
      offloadActive: true,
      hardwareOnly: true,
      forceAutoPreamp: true,
    });
    await waitFor(() => expect(bandCount(container)).toBe(1));
    // Selection landed once the band stops reading as (transiently) muted.
    await waitFor(() =>
      expect(container.querySelector(".band")!.classList.contains("muted")).toBe(false),
    );

    const vals = [...container.querySelectorAll<HTMLInputElement>(".pval input")].map(
      (e) => e.value,
    );
    expect(parseFloat(vals[0])).toBe(0); // APO — flat
    expect(parseFloat(vals[1])).toBeLessThan(0); // Device — carries the headroom
  });

  it("shows plain ON/OFF statuses and no engine filter when offload is inactive", async () => {
    vi.mocked(api.offloadSelection).mockResolvedValue([0]);
    const { container } = renderEditor(cfg(0, [[100, 3, 1]]), { offloadActive: false });
    await waitFor(() => expect(bandCount(container)).toBe(1));
    // Offload is off, so the effect short-circuits and no band is marked.
    expect(container.querySelector(".status.hw")).toBeNull();
    expect(container.querySelector(".band .status")!.textContent!.trim()).toBe("ON");
    expect(container.querySelector(".engine-seg")).toBeNull();
    const tabLabels = [...container.querySelectorAll(".view-seg button")].map((b) =>
      b.textContent!.trim(),
    );
    expect(tabLabels).toEqual(["L+R · 1", "L", "R"]);
  });

  it("splits the preamp into APO + Device sliders when offload is active", async () => {
    const { container } = renderEditor(cfg(0, [[1000, 6, 1]]), { offloadActive: true });
    await waitFor(() => expect(bandCount(container)).toBe(1));
    const labels = [...container.querySelectorAll(".plabel")].map((e) => e.textContent?.trim());
    expect(labels).toContain("APO");
    expect(labels).toContain("Device");
    expect(container.querySelectorAll(".preamp").length).toBe(2);
  });

  it("hides the Device slider when the device's pregain isn't user-adjustable", async () => {
    const { container } = renderEditor(cfg(0, [[1000, 6, 1]]), {
      offloadActive: true,
      hwUserPregain: false,
    });
    await waitFor(() => expect(bandCount(container)).toBe(1));
    const labels = [...container.querySelectorAll(".plabel")].map((e) => e.textContent?.trim());
    expect(labels).toEqual(["APO"]); // the device headrooms itself — no Device row
    expect(container.querySelectorAll(".preamp").length).toBe(1);
  });

  it("shows a single preamp slider when offload is off", async () => {
    const { container } = renderEditor(cfg(-6, [[1000, 6, 1]]), { offloadActive: false });
    await waitFor(() => expect(bandCount(container)).toBe(1));
    const labels = [...container.querySelectorAll(".plabel")].map((e) => e.textContent?.trim());
    expect(labels).toEqual(["Preamp"]);
  });

  it("forces Auto Preamp on and locks the toggle in Min. APO preamp offload mode", async () => {
    // A +8 dB boost with no preset preamp would clip without auto preamp.
    const { container } = renderEditor(cfg(0, [[1000, 8, 1]]), { forceAutoPreamp: true });
    await waitFor(() => expect(bandCount(container)).toBe(1));

    // The manual preamp slider is driven by auto, so it's disabled...
    const slider = container.querySelector(".preamp input[type='range']") as HTMLInputElement;
    expect(slider.disabled).toBe(true);
    // ...and auto pulled the preamp negative to clear the +8 dB boost.
    expect(Number(slider.value)).toBeLessThan(0);

    // The Auto toggle reads on and is locked (disabled).
    const autoSwitch = [...container.querySelectorAll(".switch")].find((s) =>
      s.textContent?.includes("Auto"),
    );
    const autoInput = autoSwitch?.querySelector("input") as HTMLInputElement;
    expect(autoInput.checked).toBe(true);
    expect(autoInput.disabled).toBe(true);

    // No clip warning, since auto preamp prevents clipping.
    expect(container.querySelector(".clip")).toBeNull();
  });

  it("removes a band", async () => {
    const { container } = renderEditor(
      cfg(-10, [
        [100, 0, 1],
        [1000, 0, 2],
      ]),
    );
    await waitFor(() => expect(bandCount(container)).toBe(2));
    await fireEvent.click(container.querySelector(".band .remove")!);
    expect(bandCount(container)).toBe(1);
  });

  it("removes all gain filters sitting at 0 dB", async () => {
    const { container } = renderEditor(
      cfg(-10, [
        [100, 3, 1],
        [1000, 0, 1],
        [5000, 0, 2],
      ]),
    );
    await waitFor(() => expect(bandCount(container)).toBe(3));
    await fireEvent.click(container.querySelector(".clear-flat")!);
    expect(bandCount(container)).toBe(1); // only the +3 dB band survives
  });

  it("disables the Remove 0 dB button when nothing is flat", async () => {
    const { container } = renderEditor(cfg(-10, [[100, 3, 1]]));
    await waitFor(() => expect(bandCount(container)).toBe(1));
    expect(container.querySelector<HTMLButtonElement>(".clear-flat")!.disabled).toBe(true);
  });

  it("shows the live indicator when not bypassed", async () => {
    const { container } = renderEditor(cfg(-10, [[100, 0, 1]]));
    await waitFor(() => expect(container.querySelector(".live")).toBeTruthy());
    expect(container.querySelector(".live")!.textContent).toContain("live");
    expect(container.querySelector(".live.bypassed")).toBeNull();
  });

  it("shows the bypassed indicator when the prop is set", async () => {
    const { container } = renderEditor(cfg(-10, [[100, 0, 1]]), { bypassed: true });
    await waitFor(() => expect(container.querySelector(".live.bypassed")).toBeTruthy());
    expect(container.querySelector(".live")!.textContent).toContain("bypassed");
  });

  // Everything the editor does still "succeeds" when APO can't reach the active
  // output — the indicator is the only thing that tells the user it's inaudible.
  it.each([
    ["not-installed", "APO not installed"],
    ["not-on-output", "APO not active"],
    ["enhancements-off", "enhancements off"],
  ])("shows a red indicator when APO is %s", async (apoState, label) => {
    const { container } = renderEditor(cfg(-10, [[100, 0, 1]]), {
      apoState,
      apoOutput: "Odyssey G80SD",
    });
    await waitFor(() => expect(container.querySelector(".live.apo-off")).toBeTruthy());
    expect(container.querySelector(".live")!.textContent).toContain(label);
  });

  it("names the output in the APO indicator's tooltip", async () => {
    const { container } = renderEditor(cfg(-10, [[100, 0, 1]]), {
      apoState: "not-on-output",
      apoOutput: "Odyssey G80SD",
    });
    await waitFor(() => expect(container.querySelector(".live.apo-off")).toBeTruthy());
    expect(container.querySelector(".live")!.getAttribute("title")).toContain("Odyssey G80SD");
  });

  // The check runs in the background, so "unknown" is the state at every launch.
  it("stays live while the APO check is unknown", async () => {
    const { container } = renderEditor(cfg(-10, [[100, 0, 1]]), { apoState: "unknown" });
    await waitFor(() => expect(container.querySelector(".live")).toBeTruthy());
    expect(container.querySelector(".live")!.textContent).toContain("live");
    expect(container.querySelector(".live.apo-off")).toBeNull();
  });

  // A broken APO outranks bypass/compare (they're moot when nothing is audible)
  // but not an error from the action the user just took.
  it("keeps the APO state ahead of bypass", async () => {
    const { container } = renderEditor(cfg(-10, [[100, 0, 1]]), {
      apoState: "not-on-output",
      bypassed: true,
    });
    await waitFor(() => expect(container.querySelector(".live.apo-off")).toBeTruthy());
    expect(container.querySelector(".live.bypassed")).toBeNull();
  });

  it("flags clipping when the summed boost tops 0 dB", async () => {
    const { container } = renderEditor(cfg(0, [[1000, 10, 1]]));
    await waitFor(() => expect(bandCount(container)).toBe(1));
    expect(container.querySelector(".clip")).toBeTruthy();
  });

  it("does not flag clipping when the preamp keeps it under 0 dB", async () => {
    const { container } = renderEditor(cfg(-10, [[1000, 6, 1]]));
    await waitFor(() => expect(bandCount(container)).toBe(1));
    expect(container.querySelector(".clip")).toBeNull();
  });

  it("pushes a gain edit to the live config", async () => {
    const { container } = renderEditor(cfg(-10, [[1000, 0, 1]]));
    await waitFor(() => expect(bandCount(container)).toBe(1));
    vi.mocked(api.applyLive).mockClear(); // load itself doesn't apply; isolate the edit

    const gain = container.querySelector<HTMLInputElement>(".field.gain input[type='range']")!;
    await fireEvent.input(gain, { target: { value: "5" } });

    await waitFor(() => expect(api.applyLive).toHaveBeenCalled());
    const calls = vi.mocked(api.applyLive).mock.calls;
    const applied = calls[calls.length - 1][0] as Config;
    expect(applied.lines.some((l) => l.kind === "Filter" && l.value.gain === 5)).toBe(true);
  });

  // Bugs caught: 0, False positives: 0
  it("shows a preset with several Device sections, but never writes it", async () => {
    // Rebuilt, both bands would land under the last Device line.
    const [bass, treble] = cfg(0, [
      [100, 6, 1],
      [8000, 6, 1],
    ]).lines;
    vi.mocked(api.applyLive).mockClear();
    vi.mocked(api.savePreset).mockClear();
    setAutoPreamp(true); // re-applies the live config on load
    try {
      const { container } = renderEditor({
        lines: [
          { kind: "Raw", value: "Device: Speakers" },
          bass,
          { kind: "Raw", value: "Device: Headphones" },
          treble,
        ],
      });
      await waitFor(() => expect(bandCount(container)).toBe(2));
      expect(container.querySelector(".panel .err")!.textContent).toContain("read-only");
      for (const control of [".preamp", ".pside", ".band"])
        expect(container.querySelector(control)!.closest("[inert]"), control).toBeTruthy();
      for (const button of container.querySelectorAll<HTMLButtonElement>(".band-actions > button"))
        expect(button.disabled, button.textContent!).toBe(true);
      // The file is applied as it is, so its missing preamp must show as clipping.
      expect(container.querySelector(".clip")).toBeTruthy();
      // Looking at the other channels and scrolling the list still work.
      for (const control of [".view-seg button", ".bands"])
        expect(container.querySelector(control)!.closest("[inert]"), control).toBeNull();

      const gain = container.querySelector<HTMLInputElement>(".field.gain input[type='range']")!;
      await fireEvent.input(gain, { target: { value: "3" } });
      await fireEvent.click(container.querySelector(".band-actions .add")!);
      await new Promise((r) => setTimeout(r, 120)); // past the live-apply throttle

      expect(api.applyLive).not.toHaveBeenCalled();
      expect(container.querySelector<HTMLButtonElement>("button.primary")!.disabled).toBe(true);
      expect(api.savePreset).not.toHaveBeenCalled();
    } finally {
      setAutoPreamp(false);
    }
  });

  describe("when the preset's file can't be read", () => {
    const REV = { id: "1783300000000-save", savedAtMs: 1783300000000, op: "save", tag: null };
    const add = (root: ParentNode) => root.querySelector<HTMLButtonElement>(".band-actions .add")!;
    const saveBtn = (root: ParentNode) => root.querySelector<HTMLButtonElement>("button.primary")!;

    /** An editor whose preset just failed to load, and will load next time. */
    async function renderUnreadable() {
      vi.mocked(api.applyLive).mockClear();
      vi.mocked(api.savePreset).mockClear();
      vi.mocked(api.getPreset).mockRejectedValueOnce("not valid UTF-8");
      const view = renderEditor(cfg(0, [[100, 3, 1]]));
      await waitFor(() =>
        expect(view.container.querySelector(".panel .err")?.textContent).toContain(
          "not valid UTF-8",
        ),
      );
      return view;
    }

    // Bugs caught: 0, False positives: 0
    it("allows no edit and no Save until it loads", async () => {
      setAutoPreamp(true); // makes the editor write by itself
      try {
        const { container, component, getByText } = await renderUnreadable();
        expect(add(container).disabled).toBe(true);
        expect(container.querySelector(".preamp")!.closest("[inert]")).toBeTruthy();
        await fireEvent.click(add(container));
        const preamp = container.querySelector<HTMLInputElement>(".preamp input[type='range']")!;
        await fireEvent.input(preamp, { target: { value: "-3" } });
        component.reassertLive(); // as when a bypass ends
        await new Promise((r) => setTimeout(r, 120)); // past the live-apply throttle

        expect(bandCount(container)).toBe(0);
        expect(saveBtn(container).disabled).toBe(true);
        expect(api.applyLive).not.toHaveBeenCalled();
        expect(container.querySelector(".panel .err")).toBeTruthy();

        let read!: (config: Config) => void;
        vi.mocked(api.getPreset).mockReturnValueOnce(new Promise((done) => (read = done)));
        await fireEvent.click(getByText("Try again"));
        expect(add(container).disabled).toBe(true); // it takes a moment
        read(cfg(0, [[100, 3, 1]]));
        await waitFor(() => expect(bandCount(container)).toBe(1));
        expect(container.querySelector(".panel .err")).toBeNull();
        expect(add(container).disabled).toBe(false);
      } finally {
        setAutoPreamp(false);
      }
    });

    // Bugs caught: 0, False positives: 0
    it("can still restore a version from History, and undo never goes back past it", async () => {
      vi.mocked(api.presetHistory).mockResolvedValue([REV as api.Revision]);
      vi.mocked(api.getRevision).mockResolvedValue(cfg(0, [[500, 6, 1]]));
      const { container } = await renderUnreadable();

      await fireEvent.click(container.querySelector(".hist-btn")!);
      await waitFor(() => expect(document.querySelector(".hist-menu .hist-restore")).toBeTruthy());
      await fireEvent.click(document.querySelector(".hist-menu .hist-restore")!);
      await waitFor(() => expect(bandCount(container)).toBe(1));
      expect(container.querySelector(".panel .err")).toBeNull();
      await fireEvent.keyDown(window, { key: "z", ctrlKey: true });
      expect(bandCount(container)).toBe(1);

      await fireEvent.click(saveBtn(container));
      await waitFor(() => expect(api.savePreset).toHaveBeenCalled());
      const saved = vi.mocked(api.savePreset).mock.calls[0][1];
      expect(saved.lines.filter((l) => l.kind === "Filter").length).toBe(1);
    });
  });

  // Bugs caught: 0, False positives: 0
  it("drops an edit still waiting to go live when another preset loads", async () => {
    const { container, rerender } = renderEditor(cfg(-10, [[1000, 0, 1]]));
    await waitFor(() => expect(bandCount(container)).toBe(1));
    vi.mocked(api.applyLive).mockClear();
    const gain = container.querySelector<HTMLInputElement>(".field.gain input[type='range']")!;
    vi.useFakeTimers();
    try {
      await fireEvent.input(gain, { target: { value: "5" } }); // goes live at once
      await fireEvent.input(gain, { target: { value: "6" } }); // waits for the throttle
      expect(api.applyLive).toHaveBeenCalledTimes(1);

      await rerender({ name: "Another" });
      vi.advanceTimersByTime(1000);
      expect(api.applyLive).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a slope shelf's slope, with no Q beside it, when an edit goes live", async () => {
    const shelf: Config = {
      lines: [
        {
          kind: "Filter",
          value: {
            enabled: true,
            kind: "LowShelfQ",
            freq: 100,
            gain: 6,
            q: null,
            slope: 12,
            index: 1,
            channel: { kind: "both" },
          },
        },
      ],
    };
    const { container } = renderEditor(shelf);
    await waitFor(() => expect(bandCount(container)).toBe(1));
    vi.mocked(api.applyLive).mockClear();

    const gain = container.querySelector<HTMLInputElement>(".field.gain input[type='range']")!;
    await fireEvent.input(gain, { target: { value: "4" } });

    await waitFor(() => expect(api.applyLive).toHaveBeenCalled());
    const applied = vi.mocked(api.applyLive).mock.calls.at(-1)![0] as Config;
    // A Q alongside the slope would make the backend keep the line as raw text.
    expect(applied.lines.find((l) => l.kind === "Filter")?.value).toMatchObject({
      kind: "LowShelfQ",
      gain: 4,
      q: null,
      slope: 12,
    });
  });

  it("keeps the Q a fixed shelf came with, and gives a Q-less one none", async () => {
    const shelf = (
      kind: "LowShelf" | "LowShelfQ",
      freq: number,
      q: number | null,
      index: number,
    ) => ({
      kind: "Filter" as const,
      value: { enabled: true, kind, freq, gain: 6, q, index, channel: { kind: "both" as const } },
    });
    // An LS with a Q is APO's corner-frequency shelf; dropping the Q would
    // change the sound. A plain LS must stay plain, and a Q-less LSC gets the
    // Q Equalizer APO already runs it at (S = 0.9 at +6 dB).
    const { container } = renderEditor({
      lines: [
        shelf("LowShelf", 100, 0.7, 1),
        shelf("LowShelf", 200, null, 2),
        shelf("LowShelfQ", 300, null, 3),
      ],
    });
    await waitFor(() => expect(bandCount(container)).toBe(3));
    vi.mocked(api.applyLive).mockClear();

    const gain = container.querySelector<HTMLInputElement>(".field.gain input[type='range']")!;
    await fireEvent.input(gain, { target: { value: "4" } });

    await waitFor(() => expect(api.applyLive).toHaveBeenCalled());
    const applied = vi.mocked(api.applyLive).mock.calls.at(-1)![0] as Config;
    const filters = applied.lines.flatMap((l) => (l.kind === "Filter" ? [l.value] : []));
    expect(filters.map((f) => [f.kind, f.q])).toEqual([
      ["LowShelf", 0.7],
      ["LowShelf", null],
      ["LowShelfQ", expect.closeTo(0.668809, 6)],
    ]);
  });

  it("drops a band's Q when its type changes to one without", async () => {
    const { container } = renderEditor(cfg(0, [[1000, 3, 2]]));
    await waitFor(() => expect(bandCount(container)).toBe(1));
    vi.mocked(api.applyLive).mockClear();

    await fireEvent.click(container.querySelector(".ts-btn")!);
    const lowShelf = [...document.querySelectorAll<HTMLElement>(".ts-item")].find(
      (b) => b.textContent!.includes("Low shelf") && !b.textContent!.includes("(Q)"),
    );
    await fireEvent.click(lowShelf!);

    await waitFor(() => expect(api.applyLive).toHaveBeenCalled());
    const applied = vi.mocked(api.applyLive).mock.calls.at(-1)![0] as Config;
    // Keeping the peak's Q would turn the new LS into a corner-frequency shelf.
    expect(applied.lines.find((l) => l.kind === "Filter")?.value).toMatchObject({
      kind: "LowShelf",
      q: null,
    });
    expect(container.querySelector(".field.q")).toBeNull();
  });

  // A number box that doesn't hold a number reads as "" — cleared to retype, or
  // a lone "-" / "." on the way to a value, which the browser reports as "" too.
  const numberBox = (root: ParentNode, field: string) =>
    root.querySelector<HTMLInputElement>(`.field.${field} input[type='number']`)!;
  const saveLabel = (root: ParentNode) =>
    root.querySelector(".actions .primary")!.textContent!.trim();
  /** Focus a box and type into it, one input event per value, as a browser would. */
  async function typeInto(root: ParentNode, field: string, ...values: string[]) {
    await fireEvent.focus(numberBox(root, field));
    for (const value of values) {
      await fireEvent.input(numberBox(root, field), { target: { value } });
    }
  }
  const appliedFilter = () =>
    (vi.mocked(api.applyLive).mock.calls.at(-1)![0] as Config).lines.find(
      (l) => l.kind === "Filter",
    )?.value;

  it("keeps a peak's Q field while its box is cleared to retype", async () => {
    const { container } = renderEditor(cfg(0, [[1000, 3, 2]]));
    await waitFor(() => expect(bandCount(container)).toBe(1));
    vi.mocked(api.applyLive).mockClear();

    // Clearing the Q used to null it, un-rendering the Q field mid-edit — the
    // peak then looked like a Q-less shelf and went live without a Q.
    await typeInto(container, "q", "");
    expect(container.querySelector(".field.q")).not.toBeNull();
    expect(numberBox(container, "q").value).toBe("");

    // An apply from elsewhere while the box is blank still sends the last Q.
    const slider = container.querySelector<HTMLInputElement>(".field.gain input[type='range']")!;
    await fireEvent.input(slider, { target: { value: "4" } });
    await waitFor(() => expect(api.applyLive).toHaveBeenCalled());
    expect(appliedFilter()).toMatchObject({ gain: 4, q: 2 });

    vi.mocked(api.applyLive).mockClear();
    await typeInto(container, "q", "1.5");
    await fireEvent.change(numberBox(container, "q"));
    await waitFor(() => expect(api.applyLive).toHaveBeenCalled());
    expect(appliedFilter()).toMatchObject({ q: 1.5 });
  });

  it("keeps a slope shelf's slope box while it is cleared", async () => {
    const { container } = renderEditor({
      lines: [
        {
          kind: "Filter",
          value: {
            enabled: true,
            kind: "LowShelfQ",
            freq: 100,
            gain: 6,
            q: null,
            slope: 12,
            index: 1,
            channel: { kind: "both" },
          },
        },
      ],
    });
    await waitFor(() => expect(bandCount(container)).toBe(1));

    // A null slope used to flip the row from its slope box to a Q box.
    await typeInto(container, "slope", "");
    expect(container.querySelectorAll(".field.q")).toHaveLength(1);
    expect(container.querySelector(".field.slope")).not.toBeNull();

    await fireEvent.change(numberBox(container, "slope"));
    expect(numberBox(container, "slope").value).toBe("12");
    expect(saveLabel(container)).toBe("Saved");
  });

  it("holds the gain while its box is half-typed", async () => {
    const { container } = renderEditor(cfg(0, [[1000, 3, 2]]));
    await waitFor(() => expect(bandCount(container)).toBe(1));
    vi.mocked(api.applyLive).mockClear();
    const slider = container.querySelector<HTMLInputElement>(".field.gain input[type='range']")!;

    // The "-" of "-4": the slider stays put rather than snapping to 0.
    await typeInto(container, "gain", "");
    expect(slider.value).toBe("3");

    await fireEvent.input(numberBox(container, "gain"), { target: { value: "-4" } });
    expect(slider.value).toBe("-4");
    await fireEvent.change(numberBox(container, "gain"));
    await waitFor(() => expect(api.applyLive).toHaveBeenCalled());
    const applied = vi.mocked(api.applyLive).mock.calls.at(-1)![0] as Config;
    expect(applied.lines.find((l) => l.kind === "Filter")?.value).toMatchObject({ gain: -4 });
  });

  it("puts a box left blank back to the band's value without counting an edit", async () => {
    const { container } = renderEditor(cfg(0, [[1000, 3, 2]]));
    await waitFor(() => expect(bandCount(container)).toBe(1));

    for (const field of ["freq", "gain", "q"]) {
      await typeInto(container, field, "");
      await fireEvent.change(numberBox(container, field));
    }
    expect(
      [...container.querySelectorAll<HTMLInputElement>(".band input[type='number']")].map(
        (i) => i.value,
      ),
    ).toEqual(["1000", "3", "2"]);
    expect(saveLabel(container)).toBe("Saved");
  });

  it("still commits a number typed before the box was cleared", async () => {
    const { container } = renderEditor(cfg(0, [[1000, 3, 2]]));
    await waitFor(() => expect(bandCount(container)).toBe(1));
    vi.mocked(api.applyLive).mockClear();

    // The band moved to 5 as it was typed; clearing the box after doesn't undo
    // that, so committing the blank box still sends 5.
    await typeInto(container, "gain", "5", "");
    await fireEvent.change(numberBox(container, "gain"));
    expect(numberBox(container, "gain").value).toBe("5");
    expect(saveLabel(container)).toBe("Save");
    await waitFor(() => expect(api.applyLive).toHaveBeenCalled());
    expect(appliedFilter()).toMatchObject({ gain: 5 });
  });

  it("counts no edit when typing returns a box to its value before it is left blank", async () => {
    // 18 dB is past the default 12 dB limit: an edit of it would pull it in.
    const { container } = renderEditor(cfg(0, [[1000, 18, 2]]));
    await waitFor(() => expect(bandCount(container)).toBe(1));

    // Typed away and back, then left: the value is what it was on focus, so the
    // browser fires no change at all.
    await typeInto(container, "gain", "5", "18");
    await fireEvent.blur(numberBox(container, "gain"));
    // A later edit that clears the box and leaves it changes nothing...
    await typeInto(container, "gain", "");
    await fireEvent.change(numberBox(container, "gain"));
    // ...nor does one that types away and back, then clears it.
    await typeInto(container, "gain", "5", "18", "");
    await fireEvent.change(numberBox(container, "gain"));

    expect(numberBox(container, "gain").value).toBe("18");
    expect(saveLabel(container)).toBe("Saved");
  });

  it("opens the balance popover and dismisses it on an outside click", async () => {
    const { container } = renderEditor(cfg(-10, [[1000, 0, 1]]));
    await waitFor(() => expect(bandCount(container)).toBe(1));
    expect(container.querySelector(".bal-pop")).toBeNull();

    await fireEvent.click(container.querySelector(".chan")!);
    expect(container.querySelector(".bal-pop")).toBeTruthy();
    // Centered by default, so the reset control is disabled.
    expect(container.querySelector<HTMLButtonElement>(".bal-center")!.disabled).toBe(true);

    document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    await tick();
    expect(container.querySelector(".bal-pop")).toBeNull();
  });

  it("imports a REW measurement: disabled switch beforehand, then shows, persists, and enables it", async () => {
    vi.mocked(openDialog).mockResolvedValue("C:/curves/harman.txt");
    vi.mocked(api.readTextFile).mockResolvedValue("20 -3\n500 0\n1000 0.5\n10000 -2");

    const { container } = renderEditor(cfg(-10, [[1000, 0, 1]]), { name: "ImportMeas" });
    await waitFor(() => expect(bandCount(container)).toBe(1));
    await fireEvent.click(container.querySelector(".expand-btn")!);

    // With no measurement yet, the reference switch is disabled and off.
    const before = container.querySelector<HTMLInputElement>(
      ".meas-group .switch input[type='checkbox']",
    )!;
    expect(before.disabled).toBe(true);
    expect(before.checked).toBe(false);

    const importBtn = await waitFor(() => {
      const b = [...container.querySelectorAll("button")].find((x) =>
        x.textContent!.includes("Import REW"),
      );
      if (!b) throw new Error("import button not rendered yet");
      return b;
    });
    await fireEvent.click(importBtn);

    // After import: the name shows, it's persisted per preset, and the switch auto-enables.
    await waitFor(() =>
      expect(container.querySelector(".meas-name")?.textContent).toContain("harman.txt"),
    );
    expect(getMeasurement("ImportMeas")?.name).toBe("harman.txt");
    await waitFor(() => {
      const sw = container.querySelector<HTMLInputElement>(
        ".meas-group .switch input[type='checkbox']",
      )!;
      expect(sw.disabled).toBe(false);
      expect(sw.checked).toBe(true);
    });
    expect(getShowMeasRef("ImportMeas")).toBe(true);
  });

  it("auto-loads a saved measurement for the preset", async () => {
    setMeasurement("AutoLoad", {
      name: "saved.txt",
      points: [
        { freq: 100, spl: 2 },
        { freq: 1000, spl: 0 },
      ],
    });
    const { container } = renderEditor(cfg(-10, [[1000, 0, 1]]), { name: "AutoLoad" });
    await waitFor(() => expect(bandCount(container)).toBe(1));
    // The small graph shows the measurement reference with no import action.
    expect(container.querySelector(".graph-wrap .resp.reference")).toBeTruthy();
    // The expanded meas-tools reflect the saved name.
    await fireEvent.click(container.querySelector(".expand-btn")!);
    await waitFor(() =>
      expect(container.querySelector(".meas-name")?.textContent).toContain("saved.txt"),
    );
  });

  it("wraps the expanded graph in the fixed-aspect container", async () => {
    const { container } = renderEditor(cfg(-10, [[1000, 0, 1]]));
    await waitFor(() => expect(bandCount(container)).toBe(1));
    await fireEvent.click(container.querySelector(".expand-btn")!);
    await waitFor(() => expect(container.querySelector(".graph-fit")).toBeTruthy());
    expect(container.querySelector(".graph-fit .ce-wrap")).toBeTruthy();
  });

  it("offers the target dropdown and persists the selection per preset", async () => {
    const id = addTarget("Harman", [
      { freq: 100, spl: 1 },
      { freq: 1000, spl: 0 },
    ]);
    const { container } = renderEditor(cfg(-10, [[1000, 0, 1]]), { name: "TgtPreset" });
    await waitFor(() => expect(bandCount(container)).toBe(1));
    await fireEvent.click(container.querySelector(".expand-btn")!);

    const trigger = await waitFor(() => {
      const b = container.querySelector<HTMLButtonElement>(".target-select .sm-btn");
      if (!b) throw new Error("target dropdown not rendered");
      return b;
    });
    await fireEvent.click(trigger);

    const items = await waitFor(() => {
      const list = [...container.querySelectorAll<HTMLButtonElement>(".sm-menu .sm-item")];
      if (!list.length) throw new Error("target menu not open");
      return list;
    });
    expect(items.map((i) => i.textContent!.trim())).toContain("Flat");

    await fireEvent.click(items.find((i) => i.textContent!.trim() === "Harman")!);
    expect(getTargetId("TgtPreset")).toBe(id);
    removeTarget(id);
  });

  it("toggles compensate per preset (with a non-flat target)", async () => {
    const id = addTarget("Tc", [
      { freq: 100, spl: 1 },
      { freq: 1000, spl: 0 },
    ]);
    setTargetId("CompPreset", id);
    const { container } = renderEditor(cfg(-10, [[1000, 0, 1]]), { name: "CompPreset" });
    await waitFor(() => expect(bandCount(container)).toBe(1));
    await fireEvent.click(container.querySelector(".expand-btn")!);

    const toggle = await waitFor(() => {
      const label = [...container.querySelectorAll(".switch")].find((l) =>
        l.textContent!.includes("Compensate"),
      );
      const t = label?.querySelector<HTMLInputElement>("input[type='checkbox']");
      if (!t) throw new Error("compensate toggle not rendered");
      return t;
    });
    expect(toggle.disabled).toBe(false); // enabled with a non-flat target shown
    expect(getCompensate("CompPreset")).toBe(false);
    toggle.checked = true;
    await fireEvent.change(toggle);
    expect(getCompensate("CompPreset")).toBe(true);
    removeTarget(id);
  });

  it("disables the compensate switch on a flat target", async () => {
    const { container } = renderEditor(cfg(-10, [[1000, 0, 1]]), { name: "FlatComp" });
    await waitFor(() => expect(bandCount(container)).toBe(1));
    await fireEvent.click(container.querySelector(".expand-btn")!);
    const toggle = await waitFor(() => {
      const label = [...container.querySelectorAll(".switch")].find((l) =>
        l.textContent!.includes("Compensate"),
      );
      const t = label?.querySelector<HTMLInputElement>("input[type='checkbox']");
      if (!t) throw new Error("compensate switch not rendered");
      return t;
    });
    expect(toggle.disabled).toBe(true); // nothing to compensate against
    // The target trace controls are hidden for the Flat target.
    expect(container.querySelector(".target-adjust")).toBeNull();
  });

  it("aligns the target offset to the response at the align frequency", async () => {
    const id = addTarget("Tm", [
      { freq: 100, spl: 2 },
      { freq: 1000, spl: 6 },
    ]);
    setTargetId("AlignPreset", id);
    const { container } = renderEditor(cfg(-10, [[1000, 0, 1]]), { name: "AlignPreset" });
    await waitFor(() => expect(bandCount(container)).toBe(1));
    await fireEvent.click(container.querySelector(".expand-btn")!);

    const alignBtn = await waitFor(() => {
      const b = [...container.querySelectorAll(".target-adjust button")].find((x) =>
        x.textContent!.includes("Align"),
      );
      if (!b) throw new Error("align button not rendered");
      return b;
    });
    // Default align freq 1 kHz, target=6 there, flat 0 dB bands → offset -6.
    expect(getTargetOffset("AlignPreset")).toBe(0);
    await fireEvent.click(alignBtn);
    expect(getTargetOffset("AlignPreset")).toBeCloseTo(-6, 1);
    removeTarget(id);
  });

  it("toggles the measurement reference per preset", async () => {
    setMeasurement("RefPreset", {
      name: "m.txt",
      points: [
        { freq: 100, spl: 1 },
        { freq: 1000, spl: 0 },
      ],
    });
    const { container } = renderEditor(cfg(-10, [[1000, 0, 1]]), { name: "RefPreset" });
    await waitFor(() => expect(bandCount(container)).toBe(1));
    await fireEvent.click(container.querySelector(".expand-btn")!);

    const toggle = await waitFor(() => {
      const t = container.querySelector<HTMLInputElement>(
        ".meas-group .switch input[type='checkbox']",
      );
      if (!t) throw new Error("measurement-reference toggle not rendered");
      return t;
    });
    expect(toggle.disabled).toBe(false); // enabled because a measurement exists
    expect(getShowMeasRef("RefPreset")).toBe(true);
    toggle.checked = false;
    await fireEvent.change(toggle);
    expect(getShowMeasRef("RefPreset")).toBe(false);
  });

  it("forces the target switch on and disabled while compensating", async () => {
    const id = addTarget("Tf", [
      { freq: 100, spl: 1 },
      { freq: 1000, spl: 0 },
    ]);
    setTargetId("CompTgt", id);
    setCompensate("CompTgt", true);
    const { container } = renderEditor(cfg(-10, [[1000, 0, 1]]), { name: "CompTgt" });
    await waitFor(() => expect(bandCount(container)).toBe(1));
    await fireEvent.click(container.querySelector(".expand-btn")!);

    const sw = await waitFor(() => {
      const t = container.querySelector<HTMLInputElement>(
        ".target-group .switch input[type='checkbox']",
      );
      if (!t) throw new Error("target switch not rendered");
      return t;
    });
    expect(sw.disabled).toBe(true);
    expect(sw.checked).toBe(true);
    removeTarget(id);
  });

  it("undoes and redoes a band edit", async () => {
    const { container } = renderEditor(cfg(-10, [[1000, 0, 1]]));
    await waitFor(() => expect(bandCount(container)).toBe(1));

    await fireEvent.click(container.querySelector(".band-actions .add")!);
    expect(bandCount(container)).toBe(2);

    // The edit records into history once the coalesce window passes, enabling undo.
    const undoBtn = container.querySelector<HTMLButtonElement>(".undo-btn")!;
    await waitFor(() => expect(undoBtn.disabled).toBe(false), { timeout: 1500 });
    await fireEvent.click(undoBtn);
    expect(bandCount(container)).toBe(1);

    const redoBtn = container.querySelector<HTMLButtonElement>(".redo-btn")!;
    expect(redoBtn.disabled).toBe(false);
    await fireEvent.click(redoBtn);
    expect(bandCount(container)).toBe(2);
  });

  it("undoes with Ctrl+Z immediately, without waiting for the coalesce window", async () => {
    const { container } = renderEditor(cfg(-10, [[1000, 0, 1]]));
    await waitFor(() => expect(bandCount(container)).toBe(1));

    await fireEvent.click(container.querySelector(".band-actions .add")!);
    expect(bandCount(container)).toBe(2);

    // No wait: Ctrl+Z flushes the pending edit and undoes it right away.
    await fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(bandCount(container)).toBe(1);
    // Ctrl+Y redoes.
    await fireEvent.keyDown(window, { key: "y", ctrlKey: true });
    expect(bandCount(container)).toBe(2);
  });

  it("auto-preamp drops the preamp to stop clipping", async () => {
    const { container } = renderEditor(cfg(0, [[1000, 10, 1]])); // +10 dB at preamp 0 → clips
    await waitFor(() => expect(bandCount(container)).toBe(1));
    expect(container.querySelector(".clip")).toBeTruthy();

    const auto = [...container.querySelectorAll(".switch")].find((l) =>
      l.textContent!.includes("Auto"),
    )!;
    const cb = auto.querySelector<HTMLInputElement>("input[type='checkbox']")!;
    cb.checked = true;
    await fireEvent.change(cb);

    // Preamp pulled to ~-10 dB, the clip warning clears, and the slider locks.
    await waitFor(() => expect(container.querySelector(".clip")).toBeNull());
    expect(container.querySelector<HTMLInputElement>(".pval input")!.value).toContain("-10");
    expect(container.querySelector<HTMLInputElement>(".preamp input[type='range']")!.disabled).toBe(
      true,
    );
  });

  it("applies a preamp typed into the dB textbox", async () => {
    setAutoPreamp(false); // the textbox is editable only with Auto off
    const { container } = renderEditor(cfg(-10, [[1000, 0, 1]]));
    await waitFor(() => expect(bandCount(container)).toBe(1));
    vi.mocked(api.applyLive).mockClear();

    const box = container.querySelector<HTMLInputElement>(".pval input")!;
    expect(box.disabled).toBe(false);
    await fireEvent.change(box, { target: { value: "-12.5" } });

    await waitFor(() => expect(api.applyLive).toHaveBeenCalled());
    const applied = vi.mocked(api.applyLive).mock.calls.at(-1)![0] as Config;
    const preamp = applied.lines.find(
      (l) => l.kind === "Preamp" && l.value.channel.kind === "both",
    );
    expect((preamp!.value as { gain: number }).gain).toBe(-12.5);
  });

  it("auto-preamp accounts for the global tone overlay", async () => {
    // Flat bands, but a +6 dB bass tone overlay → auto-preamp must still pull down.
    const { container } = renderEditor(cfg(0, [[1000, 0, 1]]), {
      tone: { bass: 6, mid: 0, treble: 0, invert: false, swap: false },
    });
    await waitFor(() => expect(bandCount(container)).toBe(1));

    const auto = [...container.querySelectorAll(".switch")].find((l) =>
      l.textContent!.includes("Auto"),
    )!;
    const cb = auto.querySelector<HTMLInputElement>("input[type='checkbox']")!;
    cb.checked = true;
    await fireEvent.change(cb);

    // Bands-only would leave preamp at 0; counting the tone pulls it negative.
    await waitFor(() =>
      expect(
        parseFloat(container.querySelector<HTMLInputElement>(".pval input")!.value),
      ).toBeLessThan(0),
    );
  });

  it("re-applies the auto preamp to config.txt when the global tone overlay changes", async () => {
    // Auto on with flat tone → preamp sits at 0; a louder tone arriving from the
    // global controls (a prop change, not an editor edit) must push a fresh config
    // so config.txt's preamp tracks it instead of going stale until the next edit.
    setAutoPreamp(false); // start from a known state, then toggle on
    const props = { name: "Test", bypassed: false, reloadToken: 0, onApplied: vi.fn() };
    const { container, rerender } = renderEditor(cfg(0, [[1000, 0, 1]]), {
      ...props,
      tone: FLAT_TONE,
    });
    await waitFor(() => expect(bandCount(container)).toBe(1));

    const auto = [...container.querySelectorAll(".switch")].find((l) =>
      l.textContent!.includes("Auto"),
    )!;
    const cb = auto.querySelector<HTMLInputElement>("input[type='checkbox']")!;
    cb.checked = true;
    await fireEvent.change(cb);
    await waitFor(() => expect(api.applyLive).toHaveBeenCalled());
    vi.mocked(api.applyLive).mockClear();

    await rerender({ ...props, tone: { bass: 8, mid: 0, treble: 0, invert: false, swap: false } });

    await waitFor(() => expect(api.applyLive).toHaveBeenCalled());
    const lastCfg = vi.mocked(api.applyLive).mock.calls.at(-1)![0] as Config;
    const preamp = lastCfg.lines.find(
      (l) => l.kind === "Preamp" && l.value.channel.kind === "both",
    );
    expect(preamp).toBeTruthy();
    expect((preamp!.value as { gain: number }).gain).toBeLessThan(0);
  });

  // The backend falls back to this preamp when the device goes away.
  describe("the preamp an edit needs without the device", () => {
    const masterOf = (config: Config) =>
      config.lines.find((l) => l.kind === "Preamp" && l.value.channel.kind === "both")?.value as
        | { gain: number }
        | undefined;
    /** The last live write as the backend gets it. */
    const lastArgs = () => {
      const [config, , options] = vi.mocked(api.applyLive).mock.calls.at(-1)!;
      return JSON.parse(JSON.stringify({ config, device: options?.device })) as {
        config: Config;
        device: api.DeviceStage | null;
      };
    };
    /** The last live write's two shares of the preamp, and the one for software alone. */
    const lastWrite = () => {
      const { config, device } = lastArgs();
      return { software: masterOf(config)?.gain, ...device! };
    };
    const write = async (act: () => Promise<unknown>) => {
      vi.mocked(api.applyLive).mockClear();
      await act();
      await waitFor(() => expect(api.applyLive).toHaveBeenCalled());
      return lastWrite();
    };
    /** An editor whose first band runs on the device. */
    async function offloading(preset: Config, props = {}) {
      setAutoPreamp(false); // the persisted switch can leak between tests
      vi.mocked(api.offloadSelection).mockResolvedValue([0]);
      const { container } = renderEditor(preset, { offloadActive: true, ...props });
      await waitFor(() => expect(container.querySelector(".status.hw")).toBeTruthy());
      const slide = (selector: string, value: string) => () =>
        fireEvent.input(container.querySelector(`${selector} input[type='range']`)!, {
          target: { value },
        });
      return { container, slide };
    }
    const twoBands = cfg(-6, [
      [100, 4, 1],
      [8000, 3, 1],
    ]);

    // Bugs caught: 0, False positives: 0
    it("is the preset's own, or with Auto Preamp the one for all bands", async () => {
      const { slide } = await offloading(twoBands);
      const manual = await write(slide(".field.gain", "4.5"));
      expect(manual.pregain).toBeLessThan(0);
      expect(manual.software).toBeGreaterThan(-6);
      expect(manual.totalPreamp).toBe(-6);

      setAutoPreamp(true);
      try {
        const auto = await write(slide(".field.gain", "5"));
        expect(auto.software).toBe(-3); // the 8 kHz band is all it runs
        expect(auto.totalPreamp).toBe(-5);
      } finally {
        setAutoPreamp(false);
      }
    });

    // Bugs caught: 0, False positives: 0
    it("is the preset's own when only the device's mode forces Auto Preamp", async () => {
      const { slide } = await offloading(twoBands, { forceAutoPreamp: true });
      const forced = await write(slide(".field.gain", "4.5"));
      expect(forced.software).toBe(-3);
      expect(forced.totalPreamp).toBe(-6);
    });

    // The device needs 10 dB of headroom that the preset's 0 dB doesn't give.
    // Bugs caught: 0, False positives: 0
    it("never rises above the two sliders when the Device one is turned up", async () => {
      const { slide } = await offloading(cfg(0, [[1000, 10, 1]]));
      const louder = await write(slide(".preamp.device", "-2"));
      expect(louder).toEqual({ software: 0, pregain: -2, totalPreamp: -2 });
    });

    // Comparing matches the loudness of both sides, on a preamp of its own.
    // Bugs caught: 0, False positives: 0
    it.each([
      ["Esc", () => fireEvent.keyDown(window, { key: "Escape" })],
      ["Save", null],
    ])("is the preset's own again once %s ends a compare", async (_, esc) => {
      const { container, slide } = await offloading(cfg(0, [[1000, 2, 1]]));
      await write(slide(".field.gain", "6"));
      const compare = () => fireEvent.click(container.querySelector(".compare-btn")!);
      await write(compare);
      if (!esc) {
        await write(compare); // back on the edit, still matched
        expect(lastWrite().totalPreamp).toBeLessThan(0);
      }
      await new Promise((r) => setTimeout(r, 80)); // past the live-write throttle
      await write(esc ?? (() => fireEvent.click(container.querySelector(".primary")!)));
      await waitFor(() => expect(lastWrite().totalPreamp).toBe(0));
    });

    // Otherwise the backend would have to add one, ahead of the device line.
    // Bugs caught: 0, False positives: 0
    it("has a line to go to, even when software's share is none", async () => {
      const preset = cfg(0, [[1000, 6, 1]]);
      preset.lines = preset.lines.filter((l) => l.kind !== "Preamp");
      preset.lines.unshift({ kind: "Raw", value: "Device: Headphones" });
      const { slide } = await offloading(preset);
      await write(slide(".field.gain", "5"));
      expect(lastArgs().config.lines.slice(0, 2)).toEqual([
        { kind: "Raw", value: "Device: Headphones" },
        { kind: "Preamp", value: { gain: 0, channel: { kind: "both" } } },
      ]);
    });
  });

  // Bugs caught: 0, False positives: 0
  it("divides the preamp again for another device that takes the same bands", async () => {
    vi.mocked(api.offloadSelection).mockResolvedValue([0]);
    const { container, rerender } = renderEditor(cfg(-6, [[100, 6, 1]]), {
      offloadActive: true,
      offloadDevice: "one",
    });
    await waitFor(() => expect(container.querySelector(".status.hw")).toBeTruthy());
    await rerender({ offloadDevice: "two" }); // also loads the preset again
    vi.mocked(api.applyLive).mockClear();
    vi.mocked(api.offloadSelection).mockClear();
    await waitFor(() => expect(api.offloadSelection).toHaveBeenCalled());
    await waitFor(() => expect(api.applyLive).toHaveBeenCalled());
    expect(vi.mocked(api.applyLive).mock.calls[0][2]?.device).toEqual({
      pregain: -6,
      totalPreamp: -6,
    });
  });

  // Bugs caught: 0, False positives: 0
  it("marks its own re-applies, so that they never end a bypass like an edit does", async () => {
    setAutoPreamp(true);
    vi.mocked(api.applyLive).mockClear();
    try {
      const { container, rerender } = renderEditor(cfg(0, [[1000, 6, 1]]), { bypassed: true });
      await waitFor(() => expect(bandCount(container)).toBe(1));
      await rerender({ tone: { ...FLAT_TONE, bass: 6 } });
      await waitFor(() => expect(api.applyLive).toHaveBeenCalledTimes(2)); // load, tone
      const marks = () => vi.mocked(api.applyLive).mock.calls.map((c) => !!c[2]?.reassert);
      expect(marks()).toEqual([true, true]);

      const gain = container.querySelector<HTMLInputElement>(".field.gain input[type='range']")!;
      await fireEvent.input(gain, { target: { value: "3" } });
      await waitFor(() => expect(marks()).toEqual([true, true, false]));
    } finally {
      setAutoPreamp(false);
    }
  });

  it("does not re-apply on tone changes while Auto Preamp is off", async () => {
    setAutoPreamp(false); // the persisted switch can leak between tests
    const props = { name: "Test", bypassed: false, reloadToken: 0, onApplied: vi.fn() };
    const { container, rerender } = renderEditor(cfg(-10, [[1000, 0, 1]]), {
      ...props,
      tone: FLAT_TONE,
    });
    await waitFor(() => expect(bandCount(container)).toBe(1));
    vi.mocked(api.applyLive).mockClear();

    await rerender({ ...props, tone: { bass: 8, mid: 0, treble: 0, invert: false, swap: false } });
    await tick();

    // Manual preamp is static; the backend re-lays tone itself, so the editor stays out of it.
    expect(api.applyLive).not.toHaveBeenCalled();
  });

  it("A/B compares the working edit against the saved version", async () => {
    const { container } = renderEditor(cfg(-10, [[1000, 0, 1]]));
    await waitFor(() => expect(bandCount(container)).toBe(1));

    const compareBtn = container.querySelector<HTMLButtonElement>(".compare-btn")!;
    expect(compareBtn.disabled).toBe(true); // nothing unsaved to compare yet

    await fireEvent.click(container.querySelector(".band-actions .add")!);
    await waitFor(() => expect(compareBtn.disabled).toBe(false));

    // Compare → hear the saved version (1 band), editing locked.
    vi.mocked(api.applyLive).mockClear();
    await fireEvent.click(compareBtn);
    await waitFor(() => expect(api.applyLive).toHaveBeenCalled());
    const onB = vi.mocked(api.applyLive).mock.calls.at(-1)![0] as Config;
    expect(onB.lines.filter((l) => l.kind === "Filter").length).toBe(1);
    expect(container.querySelector(".comparing")).toBeTruthy();
    expect(container.querySelector<HTMLButtonElement>(".undo-btn")!.disabled).toBe(true);
    expect(container.querySelector(".live")!.textContent).toContain("saved");

    // Toggle off → the working edit (2 bands) is restored live.
    vi.mocked(api.applyLive).mockClear();
    await fireEvent.click(compareBtn);
    await waitFor(() => expect(api.applyLive).toHaveBeenCalled());
    const onA = vi.mocked(api.applyLive).mock.calls.at(-1)![0] as Config;
    expect(onA.lines.filter((l) => l.kind === "Filter").length).toBe(2);
    expect(container.querySelector(".comparing")).toBeNull();
  });

  // Bugs caught: 0, False positives: 0
  it("plays the saved version even when Compare follows an edit at once", async () => {
    const { container } = renderEditor(cfg(-10, [[1000, 2, 1]]));
    await waitFor(() => expect(bandCount(container)).toBe(1));
    const gain = container.querySelector<HTMLInputElement>(".field.gain input[type='range']")!;
    const compare = container.querySelector(".compare-btn")!;
    const played = () =>
      vi
        .mocked(api.applyLive)
        .mock.calls.at(-1)![0]
        .lines.flatMap((l) => (l.kind === "Filter" ? [l.value.gain] : []));
    vi.useFakeTimers();
    try {
      await fireEvent.input(gain, { target: { value: "4" } });
      await fireEvent.input(gain, { target: { value: "5" } }); // still to be written
      await fireEvent.click(compare);
      await vi.advanceTimersByTimeAsync(1000);
      expect(played()).toEqual([2]);
      // The edit that never got to play is not lost.
      await fireEvent.click(compare);
      await vi.advanceTimersByTimeAsync(1000);
      expect(played()).toEqual([5]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Editor loudness-matched compare", () => {
  it("volume-matches the sides, shows the offset, and lets the switch opt out", async () => {
    // Saved: a +6 dB peak at 3 kHz. The edit deletes it, so the working side
    // (flat) is audibly LOUDER than the saved side on its anti-clip preamp.
    const { container } = renderEditor(cfg(0, [[3000, 6, 1]]));
    await waitFor(() => expect(bandCount(container)).toBe(1));
    await fireEvent.click(container.querySelector(".band .remove")!);
    const compareBtn = container.querySelector<HTMLButtonElement>(".compare-btn")!;
    await waitFor(() => expect(compareBtn.disabled).toBe(false));

    // Enter compare: the saved side auditions on an injected anti-clip preamp
    // (the file had none), and the session arms — red Auto switch, offset label.
    vi.mocked(api.applyLive).mockClear();
    await fireEvent.click(compareBtn);
    await waitFor(() => expect(api.applyLive).toHaveBeenCalled());
    const onB = vi.mocked(api.applyLive).mock.calls.at(-1)![0] as Config;
    const bPre = onB.lines.find((l) => l.kind === "Preamp" && l.value.channel.kind === "both");
    expect(bPre && bPre.kind === "Preamp" && bPre.value.gain).toBeLessThan(0);
    // The saved side is the quieter one — no extra offset on it.
    expect(container.querySelector(".pside .sw-label")!.textContent).toBe("Auto (−0.0 dB)");

    // Flip back to the edit: it is the louder side, so it carries the extra
    // attenuation — a negative master preamp even though the edit's is 0.
    vi.mocked(api.applyLive).mockClear();
    await fireEvent.click(compareBtn);
    await waitFor(() => expect(api.applyLive).toHaveBeenCalled());
    const onA = vi.mocked(api.applyLive).mock.calls.at(-1)![0] as Config;
    const aPre = onA.lines.find((l) => l.kind === "Preamp" && l.value.channel.kind === "both");
    expect(aPre && aPre.kind === "Preamp" && aPre.value.gain).toBeLessThan(0);
    const label = container.querySelector(".pside .sw-label")!.textContent!;
    expect(label).toMatch(/^Auto \(−\d+\.\d dB\)$/);
    expect(label).not.toBe("Auto (−0.0 dB)"); // a real offset on the loud side

    // The switch opts out: raw preamps (the edit's true 0 dB — no preamp
    // line), plain "Auto" label again.
    vi.mocked(api.applyLive).mockClear();
    await fireEvent.click(container.querySelector(".pside .switch input")!);
    await waitFor(() => expect(api.applyLive).toHaveBeenCalled());
    const raw = vi.mocked(api.applyLive).mock.calls.at(-1)![0] as Config;
    expect(raw.lines.some((l) => l.kind === "Preamp" && l.value.channel.kind === "both")).toBe(
      false,
    );
    expect(container.querySelector(".pside .sw-label")!.textContent).toBe("Auto");
  });

  it("identical-sounding sides match with a zero offset", async () => {
    // The edit only adds a 0 dB band — audibly identical, so matching applies
    // the same anti-clip preamp to both sides and no extra offset.
    const { container } = renderEditor(cfg(-10, [[3000, 6, 1]]));
    await waitFor(() => expect(bandCount(container)).toBe(1));
    await fireEvent.click(container.querySelector(".band-actions .add")!);
    const compareBtn = container.querySelector<HTMLButtonElement>(".compare-btn")!;
    await waitFor(() => expect(compareBtn.disabled).toBe(false));

    await fireEvent.click(compareBtn);
    await waitFor(() =>
      expect(container.querySelector(".pside .sw-label")!.textContent).toBe("Auto (−0.0 dB)"),
    );
    // Esc exits AND disarms the session: the label returns to plain Auto.
    await fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() =>
      expect(container.querySelector(".pside .sw-label")!.textContent).toBe("Auto"),
    );
  });
});

describe("Editor history browser", () => {
  const REV = {
    id: "1783300000000-save",
    savedAtMs: Date.now() - 2 * 60_000,
    op: "save" as const,
    tag: null,
  };

  it("lists revisions as informational rows (no audition-on-click)", async () => {
    vi.mocked(api.presetHistory).mockResolvedValue([REV]);
    vi.mocked(api.getRevision).mockClear();
    const { container } = renderEditor(cfg(0, [[3000, 6, 1]]));
    await waitFor(() => expect(bandCount(container)).toBe(1));

    await fireEvent.click(container.querySelector(".hist-btn")!);
    await waitFor(() => expect(document.querySelector(".hist-menu .hist-item")).toBeTruthy());
    const item = document.querySelector(".hist-menu .hist-item")!;
    expect(item.textContent).toContain("v1"); // one revision -> the oldest is v1
    expect(item.textContent).toContain(longDate(REV.savedAtMs)); // creation date

    // Rows don't audition: clicking one fetches nothing, plays nothing, and
    // the editor stays live and unlocked (Restore is the way to hear it).
    vi.mocked(api.applyLive).mockClear();
    await fireEvent.click(item);
    expect(api.applyLive).not.toHaveBeenCalled();
    expect(api.getRevision).not.toHaveBeenCalled();
    expect(container.querySelector(".live")!.textContent).toContain("live");
    expect(container.querySelector(".comparing")).toBeNull();
  });

  // Bugs caught: 0, False positives: 0
  it("refuses to restore a version with several sections, and keeps the edit", async () => {
    vi.mocked(api.presetHistory).mockResolvedValue([REV]);
    vi.mocked(api.getRevision).mockResolvedValue({
      lines: [
        { kind: "Raw", value: "Device: Speakers" },
        ...cfg(0, [[100, 6, 1]]).lines,
        { kind: "Raw", value: "Device: Headphones" },
        ...cfg(0, [[8000, 6, 1]]).lines,
      ],
    });
    const { container } = renderEditor(cfg(0, [[3000, 6, 1]]));
    await waitFor(() => expect(bandCount(container)).toBe(1));
    const gain = container.querySelector<HTMLInputElement>(".field.gain input[type='range']")!;
    await fireEvent.input(gain, { target: { value: "3" } });

    await fireEvent.click(container.querySelector(".hist-btn")!);
    await waitFor(() => expect(document.querySelector(".hist-menu .hist-restore")).toBeTruthy());
    await fireEvent.click(document.querySelector(".hist-menu .hist-restore")!);
    await waitFor(() => expect(container.querySelector(".panel .err")).toBeTruthy());

    // Save still means the edit on screen, not the version's merged bands.
    expect(bandCount(container)).toBe(1);
    vi.mocked(api.savePreset).mockClear();
    await fireEvent.click(container.querySelector(".primary")!);
    await waitFor(() => expect(api.savePreset).toHaveBeenCalled());
    const saved = vi.mocked(api.savePreset).mock.calls[0][1];
    expect(saved.lines.filter((l) => l.kind === "Raw")).toEqual([]);
  });

  it("Restore loads the revision as an unsaved edit; only Save persists it", async () => {
    vi.mocked(api.presetHistory).mockResolvedValue([REV]);
    vi.mocked(api.getRevision).mockResolvedValue(cfg(0, [[500, 6, 1]]));
    vi.mocked(api.savePreset).mockClear();
    const { container } = renderEditor(cfg(0, [[3000, 6, 1]]));
    await waitFor(() => expect(bandCount(container)).toBe(1));

    await fireEvent.click(container.querySelector(".hist-btn")!);
    await waitFor(() => expect(document.querySelector(".hist-menu .hist-restore")).toBeTruthy());
    vi.mocked(api.applyLive).mockClear();
    await fireEvent.click(document.querySelector(".hist-menu .hist-restore")!);

    // Nothing was written: no backend restore, no save — the revision landed
    // in the editor as a dirty live edit instead.
    await waitFor(() => expect(api.applyLive).toHaveBeenCalled());
    expect(api.savePreset).not.toHaveBeenCalled();
    const live = vi.mocked(api.applyLive).mock.calls.at(-1)![0] as Config;
    const filt = live.lines.find((l) => l.kind === "Filter");
    expect(filt && filt.kind === "Filter" && filt.value.freq).toBe(500);
    expect(document.querySelector(".hist-menu .hist-item")).toBeNull(); // menu closed
    const saveBtn = container.querySelector<HTMLButtonElement>(".primary")!;
    expect(saveBtn.textContent).toContain("Save"); // dirty
    expect(saveBtn.disabled).toBe(false);

    // Only the Save click persists it.
    await fireEvent.click(saveBtn);
    await waitFor(() => expect(api.savePreset).toHaveBeenCalled());
    const saved = vi.mocked(api.savePreset).mock.calls.at(-1)![1] as Config;
    const savedFilt = saved.lines.find((l) => l.kind === "Filter");
    expect(savedFilt && savedFilt.kind === "Filter" && savedFilt.value.freq).toBe(500);
  });

  it("hides a deleted revision while refreshing the version count", async () => {
    vi.mocked(api.presetHistory).mockResolvedValueOnce([REV]).mockResolvedValueOnce([]);
    const onSaved = vi.fn();
    const { container } = renderEditor(cfg(0, [[3000, 6, 1]]), { onSaved });
    await waitFor(() => expect(bandCount(container)).toBe(1));

    await fireEvent.click(container.querySelector(".hist-btn")!);
    await waitFor(() => expect(document.querySelector(".hist-menu .hist-delete")).toBeTruthy());
    await fireEvent.click(document.querySelector(".hist-menu .hist-delete")!);

    await waitFor(() => expect(api.deleteRevision).toHaveBeenCalledWith("Test", REV.id));
    await waitFor(() => expect(document.querySelector(".hist-menu .hist-empty")).toBeTruthy());
    expect(onSaved).toHaveBeenCalledOnce();
  });
});

describe("Editor version tags", () => {
  const REV = {
    id: "1783300000000-save",
    savedAtMs: Date.now() - 60_000,
    op: "save" as const,
    tag: null as string | null,
  };
  const TAG_LINE = { kind: "Raw" as const, value: "# fastpeq:tag=Warm" };
  const hasTag = (c: Config) =>
    c.lines.some((l) => l.kind === "Raw" && l.value.startsWith("# fastpeq:tag="));

  it("shows a tag after vX and edits it via the pencil", async () => {
    vi.mocked(api.presetHistory).mockResolvedValue([{ ...REV, tag: "Warm" }]);
    const { container } = renderEditor(cfg(0, [[3000, 6, 1]]));
    await waitFor(() => expect(bandCount(container)).toBe(1));
    await fireEvent.click(container.querySelector(".hist-btn")!);
    await waitFor(() => expect(document.querySelector(".hist-menu .hist-item")).toBeTruthy());

    const item = document.querySelector(".hist-menu .hist-item")!;
    expect(item.querySelector(".hist-ver")!.textContent).toBe("v1");
    expect(item.querySelector(".hist-tag")!.textContent).toBe("Warm");

    await fireEvent.click(document.querySelector(".hist-tag-btn")!);
    const input = document.querySelector<HTMLInputElement>(".hist-tag-input")!;
    expect(input.value).toBe("Warm");
    await fireEvent.input(input, { target: { value: "V-shaped" } });
    vi.mocked(api.presetHistory).mockResolvedValue([{ ...REV, tag: "V-shaped" }]);
    await fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() =>
      expect(api.setRevisionTag).toHaveBeenCalledWith("Test", REV.id, "V-shaped"),
    );
    await waitFor(() =>
      expect(document.querySelector(".hist-menu .hist-tag")!.textContent).toBe("V-shaped"),
    );
  });

  it("restore carries the tag into the live config; a changed save moves it back", async () => {
    vi.mocked(api.presetHistory).mockResolvedValue([{ ...REV, tag: "Warm" }]);
    vi.mocked(api.getRevision).mockResolvedValue({
      lines: [TAG_LINE, ...cfg(0, [[500, 6, 1]]).lines],
    });
    const { container } = renderEditor(cfg(0, [[3000, 6, 1]]));
    await waitFor(() => expect(bandCount(container)).toBe(1));
    await fireEvent.click(container.querySelector(".hist-btn")!);
    await waitFor(() => expect(document.querySelector(".hist-menu .hist-restore")).toBeTruthy());

    // Restore: the tag rides into the live config with its content.
    vi.mocked(api.applyLive).mockClear();
    await fireEvent.click(document.querySelector(".hist-menu .hist-restore")!);
    await waitFor(() => expect(api.applyLive).toHaveBeenCalled());
    expect(hasTag(vi.mocked(api.applyLive).mock.calls.at(-1)![0] as Config)).toBe(true);

    // Saving the restored version unchanged keeps the tag with it (in the file).
    vi.mocked(api.savePreset).mockClear();
    await fireEvent.click(container.querySelector<HTMLButtonElement>(".primary")!);
    await waitFor(() => expect(api.savePreset).toHaveBeenCalled());
    expect(hasTag(vi.mocked(api.savePreset).mock.calls.at(-1)![1] as Config)).toBe(true);

    // A further change: the save excludes the tag (it stays on the displaced
    // snapshot) and the live config is scrubbed right after.
    await fireEvent.click(container.querySelector(".band .remove")!);
    vi.mocked(api.savePreset).mockClear();
    vi.mocked(api.applyLive).mockClear();
    await fireEvent.click(container.querySelector<HTMLButtonElement>(".primary")!);
    await waitFor(() => expect(api.savePreset).toHaveBeenCalled());
    expect(hasTag(vi.mocked(api.savePreset).mock.calls.at(-1)![1] as Config)).toBe(false);
    await waitFor(() => {
      const applies = vi.mocked(api.applyLive).mock.calls;
      expect(applies.length).toBeGreaterThan(0);
      expect(hasTag(applies.at(-1)![0] as Config)).toBe(false); // scrubbed
    });
  });
});

describe("Editor header subtitle", () => {
  it("shows the selected sub-preset after the name, muted, and nothing otherwise", async () => {
    const { container, unmount } = renderEditor(cfg(0, [[100, 3, 1]]), { subtitle: "Dekoni pads" });
    await waitFor(() => expect(bandCount(container)).toBe(1));
    const h2 = container.querySelector(".panel-head h2")!;
    expect(h2.textContent!.replace(/\s+/g, " ").trim()).toBe("Test · Dekoni pads");
    expect(h2.querySelector(".subtitle")).toBeTruthy();
    expect(h2.getAttribute("title")).toBe("Test · Dekoni pads");
    unmount();

    const plain = renderEditor(cfg(0, [[100, 3, 1]]));
    await waitFor(() => expect(bandCount(plain.container)).toBe(1));
    const bare = plain.container.querySelector(".panel-head h2")!;
    expect(bare.textContent!.trim()).toBe("Test");
    expect(bare.querySelector(".subtitle")).toBeNull();
  });
});
