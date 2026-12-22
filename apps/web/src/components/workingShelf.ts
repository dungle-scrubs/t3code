import { useSyncExternalStore } from "react";

// Publish the sidebar's final placement, including groups, manual moves and exit grace.
let sections: ReadonlyMap<string, string> = new Map();
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function publishWorkingShelf(next: ReadonlyMap<string, string>) {
  sections = next;
  for (const listener of listeners) listener();
}

export function useOnWorkingShelf(key: string | null) {
  return useSyncExternalStore(subscribe, () => key !== null && sections.get(key) === "working");
}
