import type { Stance } from './renderer';

export type ViewMemory = {
  /** Parts already shown in this workbench. Switching back should not replay growth. */
  parts: Map<string, Stance>;
  /** A persisted camera from a previous workbench, before any model has been drawn. */
  restored?: { part: string; file?: string; stance: Stance };
};

// A rebuild changes the run directory. Unrelated imports with the same
// basename must not inherit the saved close-up of a different model.
export function viewFile(path?: string) {
  return path?.replace(/^(builds|parametric\/exports)\/[^/]+\//, '$1/*/') ?? '';
}

export function viewSlot(part: string, file?: string) {
  return file ? JSON.stringify([part, viewFile(file)]) : part;
}

export function initialView(memory: { store: ViewMemory; part: string; file?: string } | undefined, alreadyShown: boolean) {
  if (!memory || alreadyShown) return { grow: false, stance: undefined };
  const { store, part, file } = memory;
  const visited = store.parts.get(viewSlot(part, file));
  return {
    grow: !visited,
    stance: visited ?? (store.restored?.part === part && (!store.restored.file || viewFile(store.restored.file) === viewFile(file)) ? store.restored.stance : undefined),
  };
}
