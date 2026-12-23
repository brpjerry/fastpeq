// User-configurable global hotkeys. Each binding is a modifier (Ctrl+Alt or
// Ctrl+Shift) plus a single key, mapped to an action. The list is ordered (the
// Hotkeys page lets the user reorder it). The backend just registers the
// accelerators and emits an event on press; App.svelte dispatches the action,
// so all the semantics live here on the frontend.
//
// Persistence: the source of truth is `hotkeys.json` in the app data dir,
// written atomically by the backend. Bindings used to live only in WebView
// localStorage — a browser profile shared by the installed app and any debug
// build run directly, which an unclean shutdown can silently discard; a user's
// bindings were really lost that way once. localStorage is now only read as a
// one-time migration source and kept updated as a secondary backup copy.

import * as api from "./api";
import { loadJson, saveJson } from "./storage";

export type HotkeyMod = "ctrl-alt" | "ctrl-shift";
// "device" switches the default Windows audio output (backed by the
// list_audio_devices / set_default_audio_device commands).
export type HotkeyAction = "preset" | "bypass" | "tone-up" | "tone-down" | "tone-reset" | "device";
export type ToneControl = "bass" | "mid" | "treble";

export interface Hotkey {
  id: string;
  mod: HotkeyMod;
  key: string; // a single A–Z / 0–9, normalized uppercase
  action: HotkeyAction;
  preset?: string; // principal for "preset"
  tone?: ToneControl; // principal for "tone-up" / "tone-down"
  device?: string; // principal for "device": the audio endpoint id
  deviceName?: string; // cached label + recovery key if Windows recreates the endpoint id
}

const KEY = "fastpeq.hotkeys";

function freshId(): string {
  return `h${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

let hotkeys = $state<Hotkey[]>([]);

/** The bindings as a `Hotkey[]`, or `null` when the document is unusable. */
function parseBindings(json: string): Hotkey[] | null {
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? (parsed as Hotkey[]) : null;
  } catch {
    return null;
  }
}

/**
 * Load the bindings from the backend's `hotkeys.json` (App calls this once on
 * mount; the store starts empty until it resolves). When no file exists yet,
 * migrate the pre-file localStorage list — or, on a true first run (neither
 * source has ever stored anything), seed a single Ctrl+Alt+B → Bypass binding.
 * Once a list has been written (even emptied), it's respected: a deleted
 * default stays deleted.
 *
 * An *unreadable* file is deliberately NOT overwritten with a seed — the data
 * may be recoverable by hand, and the old localStorage store was once wiped by
 * exactly that seed-over-what-you-can't-read behavior. The list just starts
 * empty and the file is only rewritten when the user next edits a binding.
 * When the backend can't get at the file at all (locked by another program),
 * the localStorage copy stands in for it, again without writing anything.
 */
export async function initHotkeys(): Promise<void> {
  let stored: string | null = null;
  let failed = false;
  try {
    stored = await api.loadHotkeyBindings();
  } catch {
    failed = true;
  }
  if (stored !== null) {
    hotkeys = parseBindings(stored) ?? [];
    return;
  }
  const legacy = loadJson<Hotkey[] | null>(KEY, null);
  hotkeys = legacy ?? [{ id: freshId(), mod: "ctrl-alt", key: "B", action: "bypass" }];
  if (!failed) persist();
}

/** Write the list to hotkeys.json (source of truth) + localStorage (backup). */
function persist(): void {
  saveJson(KEY, hotkeys);
  // A failed file write isn't surfaced here — the localStorage copy above still
  // holds the list, and the next edit retries.
  api.saveHotkeyBindings(JSON.stringify(hotkeys)).catch(() => {});
}

export function getHotkeys(): Hotkey[] {
  return hotkeys;
}

/** Append a blank binding (user fills in the key + principal); returns its id. */
export function addHotkey(): string {
  const h: Hotkey = { id: freshId(), mod: "ctrl-alt", key: "", action: "preset" };
  hotkeys = [...hotkeys, h];
  persist();
  return h.id;
}

export function updateHotkey(id: string, patch: Partial<Hotkey>): void {
  hotkeys = hotkeys.map((h) => (h.id === id ? { ...h, ...patch } : h));
  persist();
}

/**
 * Follow a preset rename. Bindings hold their preset by name, so without this a
 * rename leaves the binding pointing at a name that no longer exists and it
 * silently stops working (App's dispatch drops a hotkey whose preset isn't in
 * the list). Matches on the stored name alone, not on `action === "preset"`:
 * the field lingers on a binding switched to another action, and rewriting it
 * keeps a switch back correct. No match means no write, so an unrelated rename
 * doesn't rewrite hotkeys.json.
 */
export function renameHotkeyPreset(from: string, to: string): void {
  if (from === to || !hotkeys.some((h) => h.preset === from)) return;
  hotkeys = hotkeys.map((h) => (h.preset === from ? { ...h, preset: to } : h));
  persist();
}

export function removeHotkey(id: string): void {
  hotkeys = hotkeys.filter((h) => h.id !== id);
  persist();
}

/** Reorder: move the entry at `from` to index `to`. No-op for out-of-range. */
export function moveHotkey(from: number, to: number): void {
  if (from === to || from < 0 || to < 0 || from >= hotkeys.length || to >= hotkeys.length) return;
  const next = [...hotkeys];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  hotkeys = next;
  persist();
}

/** A valid hotkey key is exactly one uppercase letter or digit. */
export function validKey(key: string): boolean {
  return /^[A-Z0-9]$/.test(key);
}

const MOD_PREFIX: Record<HotkeyMod, string> = {
  "ctrl-alt": "Ctrl+Alt+",
  "ctrl-shift": "Ctrl+Shift+",
};

/** The Tauri accelerator string for a binding, or null if its key is invalid. */
export function accelerator(h: Hotkey): string | null {
  return validKey(h.key) ? MOD_PREFIX[h.mod] + h.key : null;
}

/**
 * `{id, accelerator}` for every binding with a valid, unique combo — what gets
 * handed to the backend to register. Duplicate combos keep the first occurrence.
 */
export function accelerators(): { id: string; accelerator: string }[] {
  const seen = new Set<string>();
  const out: { id: string; accelerator: string }[] = [];
  for (const h of hotkeys) {
    const acc = accelerator(h);
    if (!acc || seen.has(acc)) continue;
    seen.add(acc);
    out.push({ id: h.id, accelerator: acc });
  }
  return out;
}

/**
 * Ids of bindings whose combo is already claimed by an *earlier* binding —
 * exactly the ones `accelerators()` drops. These never reach the backend (so
 * they're never in the failed-registration list either), and silently do
 * nothing; the Hotkeys page flags them so the dead row is visible. Invalid keys
 * are ignored here (the key input flags those on its own).
 */
export function duplicateIds(): Set<string> {
  const seen = new Set<string>();
  const dups = new Set<string>();
  for (const h of hotkeys) {
    const acc = accelerator(h);
    if (!acc) continue;
    if (seen.has(acc)) dups.add(h.id);
    else seen.add(acc);
  }
  return dups;
}
