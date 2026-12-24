// @vitest-environment happy-dom
// What plays and what the window says about it, through whole sequences of clicks.
//
// The window is the real App. The backend is a small model of the rules in
// src-tauri/src/state.rs: commands run one after the other, the live EQ carries the
// name of its preset, and a bypass keeps both aside.
import { describe, it, expect, vi, beforeEach, afterEach } from "vite-plus/test";
import { render, fireEvent, cleanup } from "@testing-library/svelte";
import type { LiveOptions } from "./lib/api";
import type { Config } from "./lib/types";
import { setAutoPreamp } from "./lib/prefs.svelte";
import App from "./App.svelte";

const { be } = vi.hoisted(() => {
  type Live = { config: Config; preset: string | null };
  const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value));
  const be = {
    folders: {} as Record<string, Record<string, Config>>,
    folder: "one",
    revision: { lines: [] } as Config,
    deleted: {} as Record<string, Config>,
    live: { config: { lines: [] }, preset: null } as Live,
    /** What comes back when the bypass ends; `null` = not bypassed. */
    restore: null as Live | null,
    queue: Promise.resolve() as Promise<unknown>,
    /** Commands that take a while, and hold up those after them. */
    slow: {} as Record<string, Promise<void> | undefined>,
    /** What another program holds: the preset files, or `config.txt`. */
    locked: null as "presets" | "config" | null,
    changed: () => {},

    get files() {
      return this.folders[this.folder];
    },
    run<T>(command: string, body: () => T): Promise<T> {
      const result = this.queue.then(async () => {
        await this.slow[command];
        return copy({ value: body() }).value;
      });
      this.queue = result.catch(() => {});
      return result;
    },
    /** The EQ the user is on, bypassed or not. */
    get current(): Live {
      return this.restore ?? this.live;
    },
    apply(name: string) {
      this.live = { config: copy(this.files[name]), preset: name };
      this.restore = null;
    },
    applyLive(config: Config, preset: string, reassert: boolean) {
      if (reassert) {
        if (this.current.preset === preset) this.current.config = config;
        return;
      }
      const wasBypassed = this.restore !== null;
      this.live = { config, preset };
      this.restore = null;
      if (wasBypassed) queueMicrotask(this.changed);
    },
    toggleBypass() {
      if (this.restore) {
        this.live = this.restore;
        this.restore = null;
      } else {
        this.restore = this.live;
        const lines = this.live.config.lines.filter((l) => l.kind === "Preamp");
        this.live = { config: { lines }, preset: null };
      }
    },
    rename(from: string, to: string) {
      this.files[to] = this.files[from];
      delete this.files[from];
      if (this.current.preset === from) this.current.preset = to;
      else if (this.current.preset === to) this.current.preset = null;
    },
    setFolder(folder: string) {
      const name = this.current.preset;
      const before = name && this.files[name];
      this.folder = folder;
      const after = name && this.files[name];
      if (after && JSON.stringify(after) !== JSON.stringify(before)) this.current.preset = null;
    },
  };
  return { be };
});

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn((event: string, cb: (e: { payload: unknown }) => void) => {
    if (event === "fastpeq:changed") be.changed = () => cb({ payload: null });
    return Promise.resolve(() => {});
  }),
  emit: vi.fn(() => Promise.resolve()),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    isFocused: () => Promise.resolve(true),
    onFocusChanged: () => Promise.resolve(() => {}),
  }),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: () => Promise.resolve("two") }));
vi.mock("./lib/api", () => {
  const offload = {
    enabled: false,
    active: false,
    reconciled: true,
    device: null,
    version: null,
    error: null,
    max_filters: null,
    mode: "apo-only",
  };
  const command =
    <A extends unknown[], T>(name: string, body: (...args: A) => T) =>
    (...args: A) =>
      be.run(name, () => body(...args));
  return {
    apoStatus: command("apoStatus", () => ({
      installed: true,
      config_path: "C:/config.txt",
      error: null,
      output_state: "active",
      output_name: "Headphones",
    })),
    presetsDir: command("presetsDir", () => be.folder),
    listPresets: command("listPresets", () => Object.keys(be.files).sort()),
    presetCategories: command("presetCategories", () => ({})),
    presetVersions: command("presetVersions", () => ({ A: 1 })),
    presetVariants: command("presetVariants", () => ({})),
    activePreset: command("activePreset", () =>
      be.live.preset && be.files[be.live.preset] ? be.live.preset : null,
    ),
    bypassed: command("bypassed", () => be.restore !== null),
    getTone: command("getTone", () => ({
      bass: 0,
      mid: 0,
      treble: 0,
      invert: false,
      swap: false,
    })),
    getPreset: command("getPreset", (name: string) => {
      if (be.locked === "presets") throw new Error("locked");
      return be.files[name];
    }),
    captureCurrent: command("captureCurrent", (name: string) => {
      be.files[name] = JSON.parse(JSON.stringify(be.live.config));
      if (be.locked !== "config") be.live.preset = name;
    }),
    applyPreset: command("applyPreset", (name: string) => be.apply(name)),
    applyLive: (config: Config, preset: string, options: LiveOptions = {}) => {
      const sent = JSON.parse(JSON.stringify(config));
      return be.run("applyLive", () => be.applyLive(sent, preset, !!options.reassert));
    },
    toggleBypass: command("toggleBypass", () => be.toggleBypass()),
    savePreset: command("savePreset", (name: string, config: Config) => {
      be.files[name] = JSON.parse(JSON.stringify(config));
    }),
    renamePreset: command("renamePreset", (from: string, to: string) => be.rename(from, to)),
    deletePreset: command("deletePreset", (name: string) => {
      be.deleted[name] = be.files[name];
      delete be.files[name];
      return { file: name, revision: null, variants: null };
    }),
    restorePreset: command("restorePreset", (name: string) => {
      be.files[name] = be.deleted[name];
    }),
    presetHistory: command("presetHistory", () => [
      { id: "r1", savedAtMs: 1, op: "save", tag: null },
    ]),
    getRevision: command("getRevision", () => be.revision),
    setPresetsDir: command("setPresetsDir", (folder: string) => be.setFolder(folder)),
    hardwareStatus: command("hardwareStatus", () => offload),
    refreshHardware: () => Promise.resolve(offload),
    listAudioDevices: () => Promise.resolve([]),
    listHardwareDevices: () => Promise.resolve([]),
    offloadSelection: () => Promise.resolve([]),
    autostartEnabled: () => Promise.resolve(false),
    setHotkeys: () => Promise.resolve([]),
    loadHotkeyBindings: () => Promise.resolve(null),
    saveHotkeyBindings: () => Promise.resolve(),
    loadUiState: () => Promise.resolve(null),
    saveUiState: () => Promise.resolve(),
  };
});

const cfg = (gain: number, preamp: number): Config => ({
  lines: [
    { kind: "Preamp", value: { gain: preamp, channel: { kind: "both" } } },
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

let window: HTMLElement;
const find = <T extends Element>(selector: string) => window.querySelector<T>(selector)!;
const slider = () => find<HTMLInputElement>(".field.gain input[type='range']");
const plays = () => {
  const { lines } = be.live.config;
  return {
    gain: lines.flatMap((l) => (l.kind === "Filter" ? [l.value.gain] : []))[0],
    preamp: lines.flatMap((l) => (l.kind === "Preamp" ? [l.value.gain] : []))[0] ?? 0,
  };
};
const shows = () => ({
  gain: Number(slider().value),
  preamp: Number(find<HTMLInputElement>(".preamp input[type='number']").value),
});
const chip = () => find(".live").textContent!.trim();
const shown = () => find(".live").closest(".panel-head")!.querySelector("h2")!.textContent!.trim();

/** Let everything finish, throttled writes included. */
const settle = async () => {
  await vi.advanceTimersByTimeAsync(200);
  await be.queue;
  await vi.advanceTimersByTimeAsync(200);
};
const start = (element: Element) => fireEvent.click(element);
const click = async (element: Element) => {
  await start(element);
  await settle();
};
const row = (name: string) =>
  [...window.querySelectorAll("li")].find((li) =>
    li.querySelector(".name")?.textContent!.startsWith(name),
  )!;
const button = (text: string) =>
  [...window.querySelectorAll("button")].find((b) => b.textContent!.trim().startsWith(text))!;
const edit = async (gain: number) => {
  await fireEvent.input(slider(), { target: { value: String(gain) } });
  await settle();
};
/** Have `command` take until the returned function is called. */
function slow(command: string) {
  let done = () => {};
  be.slow[command] = new Promise((r) => (done = r));
  return done;
}

/** The app with these presets, the first of which plays. */
async function open(files: Record<string, Config>) {
  be.folders = { one: files };
  be.folder = "one";
  be.slow = {};
  be.locked = null;
  be.apply(Object.keys(files)[0]);
  window = render(App).container;
  await settle();
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  setAutoPreamp(false);
  vi.useRealTimers();
});

// Auto Preamp has the editor write on its own, whenever it has loaded a preset.
describe.each([false, true])("with Auto Preamp %s", (auto) => {
  beforeEach(() => setAutoPreamp(auto));

  // Bugs caught: 0, False positives: 0
  it.each(["the window", "the tray"])(
    "a bypass ended from %s brings back the edit after a compare and a visit to Settings",
    async (from) => {
      await open({ A: cfg(2, -8) });
      await edit(5);
      await click(find(".compare-btn"));
      await click(button("Bypass"));
      expect(chip()).toBe("● bypassed");
      await click(find(".gear"));
      if (from === "the tray") {
        be.toggleBypass();
        be.changed();
        await settle();
        await click(find(".gear"));
      } else {
        await click(find(".gear"));
        await click(button("Bypass"));
      }
      expect(plays().gain).toBe(5);
      expect(plays()).toEqual(shows());
      expect(chip()).toBe("● live");
    },
  );

  // Bugs caught: 0, False positives: 0
  it("a save during a bypass leaves no matched preamp behind", async () => {
    await open({ A: cfg(2, -8) });
    await edit(5);
    await click(find(".compare-btn"));
    await click(find(".compare-btn"));
    await click(button("Bypass"));
    await click(find(".actions .primary"));
    await click(button("Bypass"));
    expect(plays().gain).toBe(5);
    expect(plays()).toEqual(shows());
  });

  // Bugs caught: 0, False positives: 0
  it.each([false, true])("a rename keeps unsaved changes (bypassed: %s)", async (bypassed) => {
    await open({ A: cfg(2, -8) });
    await edit(5);
    if (bypassed) await click(button("Bypass"));
    await click(row("A").querySelector("[title='Rename']")!);
    const input = find<HTMLInputElement>(".rename-input");
    await fireEvent.input(input, { target: { value: "Z" } });
    await fireEvent.keyDown(input, { key: "Enter" });
    await settle();
    if (bypassed) await click(button("Bypass"));

    expect(shown()).toBe("Z");
    expect(shows().gain).toBe(5);
    expect(plays()).toEqual(shows());
    expect(chip()).toBe("● live");
    // They are changes to Z now, and can still be saved or undone.
    await click(find(".actions .primary"));
    expect(Object.keys(be.files)).toEqual(["Z"]);
    expect(be.files.Z.lines).toHaveLength(2);
    await click(find("[aria-label='Undo']"));
    expect(shows().gain).toBe(2);
    expect(plays()).toEqual(shows());
  });

  // Bugs caught: 0, False positives: 0
  it("undoing a delete changes nothing while another preset plays", async () => {
    await open({ A: cfg(2, -8), B: cfg(-3, -1) });
    await edit(5);
    const before = plays();
    await click(row("B").querySelector("[title='Delete']")!);
    await click(find(".toast-action"));
    expect(row("B")).toBeTruthy();
    expect(plays()).toEqual(before);
    expect(shown()).toBe("A");
    expect(shows()).toEqual(before);
    expect(chip()).toBe("● live");
  });

  // Bugs caught: 0, False positives: 0
  it("undoing the delete of the preset that plays brings its unsaved changes back", async () => {
    await open({ A: cfg(2, -8), B: cfg(-3, -1) });
    await edit(5);
    const before = plays();
    await click(row("A").querySelector("[title='Delete']")!);
    expect(plays()).toEqual(before);
    await click(find(".toast-action"));
    expect(plays()).toEqual(before);
    expect(shown()).toBe("A");
    expect(shows()).toEqual(before);
    expect(chip()).toBe("● live");
  });

  // Bugs caught: 0, False positives: 0
  it("undoing a delete does not start the preset once another was chosen", async () => {
    await open({ A: cfg(2, -8), B: cfg(-3, -1) });
    await click(row("A").querySelector("[title='Delete']")!);
    await click(row("B").querySelector(".name")!);
    const before = plays();
    await click(find(".toast-action"));
    expect(plays()).toEqual(before);
    expect(shown()).toBe("A");
    expect(shows().gain).toBe(2);
    expect(chip()).toBe("○ not playing");
    // An edit is what makes it play.
    await edit(4);
    expect(plays().gain).toBe(4);
    expect(plays()).toEqual(shows());
    expect(chip()).toBe("● live");
  });

  // Bugs caught: 0, False positives: 0
  it("undoing a delete from Settings keeps the changes to another preset", async () => {
    await open({ A: cfg(2, -8), B: cfg(-3, -1) });
    await click(row("A").querySelector("[title='Delete']")!);
    await click(row("B").querySelector(".name")!);
    await edit(4);
    const before = plays();
    await click(find(".gear"));
    await click(find(".toast-action"));
    await click(find(".gear"));
    expect(row("A")).toBeTruthy();
    expect(shown()).toBe("B");
    expect(shows()).toEqual(before);
    expect(plays()).toEqual(before);
  });

  // Bugs caught: 0, False positives: 0
  it("a folder with another preset of the same name leaves the sound alone", async () => {
    await open({ A: cfg(2, -8) });
    be.folders.two = { A: cfg(-6, -1) };
    await edit(5);
    const before = plays();
    await click(find(".gear"));
    await click(button("Change folder"));
    await click(find(".gear"));
    expect(plays()).toEqual(before);
    expect(shows().gain).toBe(-6);
    expect(chip()).toBe("○ not playing");
    expect(find("li.active")).toBeNull();

    await click(row("A").querySelector(".name")!);
    expect(plays().gain).toBe(-6);
    expect(plays()).toEqual(shows());
    expect(chip()).toBe("● live");
  });

  // Bugs caught: 0, False positives: 0
  it.each([false, true])("a folder with the same preset (bypassed: %s)", async (bypassed) => {
    await open({ A: cfg(2, -8) });
    await edit(3);
    await click(find(".actions .primary"));
    be.folders.two = { ...be.files };
    await edit(5);
    if (bypassed) await click(button("Bypass"));
    await click(find(".gear"));
    await click(button("Change folder"));
    await click(find(".gear"));
    if (bypassed) await click(button("Bypass"));
    expect(shows().gain).toBe(5);
    expect(plays()).toEqual(shows());
    expect(chip()).toBe("● live");
  });

  // Bugs caught: 0, False positives: 0
  it.each([2, -6])("a new folder that can't be read at first (gain there: %s)", async (gain) => {
    await open({ A: cfg(2, -8) });
    be.folders.two = { A: cfg(gain, -8) };
    await edit(5);
    await click(find(".gear"));
    be.locked = "presets";
    await click(button("Change folder"));
    await click(find(".gear"));
    expect(chip()).toBe("● error");
    be.locked = null;
    await click(button("Try again"));
    // The unsaved changes were made to the preset with a gain of 2.
    expect(shows().gain).toBe(gain === 2 ? 5 : gain);
    expect(plays().gain).toBe(5);
  });

  // Bugs caught: 0, False positives: 0
  it.each([null, "config"] as const)(
    "saving what plays as a preset (locked: %s)",
    async (locked) => {
      await open({ A: cfg(2, -8) });
      await edit(5);
      be.locked = locked;
      await click(button("+ New preset"));
      const input = find<HTMLInputElement>(".create input");
      await fireEvent.input(input, { target: { value: "B" } });
      await click(button("Save current"));
      expect(shown()).toBe("B");
      expect(shows().gain).toBe(5);
      expect(plays().gain).toBe(5);
      expect(chip()).toBe(locked ? "○ not playing" : "● live");
    },
  );

  // Bugs caught: 0, False positives: 0
  it("an old version that is slow to load does not play over the next preset", async () => {
    await open({ A: cfg(2, -8), B: cfg(-3, -1) });
    be.revision = cfg(9, 0);
    await click(find(".hist-btn"));
    const done = slow("getRevision");
    await start(document.querySelector(".hist-restore")!);
    await start(row("B").querySelector(".name")!);
    done();
    await settle();
    expect(shown()).toBe("B");
    expect(plays().gain).toBe(-3);
    expect(plays()).toEqual(shows());
    expect(find<HTMLButtonElement>(".actions .primary").disabled).toBe(true);
  });

  // Bugs caught: 0, False positives: 0
  it("an edit still on its way does not play over the next preset", async () => {
    await open({ A: cfg(2, -8), B: cfg(-3, -1) });
    const done = slow("applyPreset");
    for (const value of ["4", "5"]) await fireEvent.input(slider(), { target: { value } });
    await start(row("B").querySelector(".name")!);
    await vi.advanceTimersByTimeAsync(100); // the throttle is over by now
    done();
    await settle();
    expect(shown()).toBe("B");
    expect(plays().gain).toBe(-3);
    expect(plays()).toEqual(shows());
  });
});
