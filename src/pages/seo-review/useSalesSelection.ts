import { useEffect, useState } from "react";

import { restoreSelection, storeSelection } from "./draft-selection";

export function useSalesSelection(scope: string, runId?: string) {
  const [selection, setSelection] = useState(new Set<string>());
  const [manual, setManual] = useState(new Map<string, boolean>());
  const key = "ffp:sales-selection:" + scope + ":";
  function restore(id: string) {
    setSelection(new Set(restoreSelection(key + id)));
    const choices = new Map<string, boolean>();
    for (const value of restoreSelection(key + id + ":manual")) choices.set(value.slice(1), value.startsWith("+"));
    setManual(choices);
  }
  useEffect(() => {
    if (!runId) return;
    storeSelection(key + runId, [...selection]);
    storeSelection(key + runId + ":manual", [...manual].map(([gid, checked]) => (checked ? "+" : "-") + gid));
  }, [runId, key, selection, manual]);
  function change(ids: string[]) {
    const next = new Set(ids);
    const overrides = new Map(manual);
    for (const gid of next) if (!selection.has(gid)) overrides.set(gid, true);
    for (const gid of selection) if (!next.has(gid)) overrides.set(gid, false);
    setManual(overrides);
    setSelection(next);
  }
  return { selection, setSelection, manual, setManual, restore, change };
}
