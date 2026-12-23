import type { EditorBand } from "./eq";

export type Snapshot = {
  key: string;
  bands: EditorBand[];
  totalPreamp: number;
  balance: number;
};

/** A history to continue elsewhere (see `take` and `resume`). */
export type SavedHistory = { entries: Snapshot[]; index: number };

export function createHistory(onRestore: (s: Snapshot) => void, isComparing: () => boolean) {
  let history = $state<Snapshot[]>([]);
  let histIndex = $state(-1);
  const HIST_MAX = 100;

  return {
    get canUndo() {
      return histIndex > 0;
    },
    get canRedo() {
      return histIndex < history.length - 1;
    },
    reset(snap: Snapshot) {
      history = [snap];
      histIndex = 0;
    },
    /** The whole history, whose current entry is `currentSnap`. */
    take(currentSnap: Snapshot): SavedHistory {
      this.flush(currentSnap);
      return { entries: $state.snapshot(history) as Snapshot[], index: histIndex };
    },
    /** Continue a taken history. Returns the entry it was at. */
    resume(saved: SavedHistory): Snapshot {
      history = saved.entries;
      histIndex = saved.index;
      return history[histIndex];
    },
    flush(snap: Snapshot) {
      if (history[histIndex]?.key === snap.key) return;
      history = [...history.slice(0, histIndex + 1), snap];
      if (history.length > HIST_MAX) history = history.slice(history.length - HIST_MAX);
      histIndex = history.length - 1;
    },
    undo(currentSnap: Snapshot) {
      if (isComparing()) return;
      this.flush(currentSnap);
      if (histIndex <= 0) return;
      onRestore(history[--histIndex]);
    },
    redo(currentSnap: Snapshot) {
      if (isComparing()) return;
      this.flush(currentSnap);
      if (histIndex >= history.length - 1) return;
      onRestore(history[++histIndex]);
    },
  };
}
