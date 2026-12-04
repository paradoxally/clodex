// src/state-saved.ts — one callback run after clodex saves state a patched Claude Code reads.
//
// The writers (config.ts, registry/io.ts, registry/models-dev.ts) sit below the patcher in the
// import graph, so they cannot call it; an entry point registers the refresh here instead.

type StateSavedListener = () => void;

let listener: StateSavedListener | undefined;
let running = false;

export function onClodexStateSaved(next: StateSavedListener | undefined): void {
  listener = next;
}

/**
 * Never throws: the save that triggered it has already succeeded. Re-entry is ignored, because the
 * listener reads the registry, and reading it can migrate and save it.
 */
export function notifyClodexStateSaved(): void {
  if (!listener || running) return;
  running = true;
  try {
    listener();
  } catch {
    // The listener reports its own failures.
  } finally {
    running = false;
  }
}
