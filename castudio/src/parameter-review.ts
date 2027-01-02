/** A value edited in this workbench. The snapshot never crosses the iframe. */
export interface ParameterEdits {
  dirty: boolean;
  working: boolean;
  review?: { snapshot: object; details: string; apply(): Promise<boolean> };
}

export type LocalPublication = { partId: string; from: (string | null)[]; to: string };

/** Only receipts witnessed on this page form a continuous chain. An intervening external edit breaks it. */
export function recordPublication(previous: LocalPublication | undefined, partId: string, base: string | null, to: string): LocalPublication {
  const chain = previous?.partId === partId && previous.to === base ? previous.from : [];
  return { partId, from: [...chain, base], to };
}

export type ParameterContext = {
  publication?: LocalPublication;
  pick?: { identity: object; details: string; quote(): void };
  project: string;
  name: string;
  epoch: number;
  slider: ParameterEdits;
  table: ParameterEdits;
  blocked: boolean;
  settled(): Promise<boolean>;
};

/** Each send owns one port. Never save a different selection or a later draft. */
export function reviewParameters(port: MessagePort, current: () => ParameterContext, checkPick = false) {
  const finish = (state: 'clean' | 'applied' | 'blocked') => {
    const publication = state !== 'blocked' && current().publication;
    port.postMessage(publication ? { state, publication } : { state });
    port.close();
  };
  const initial = current();
  const { project, epoch } = initial;
  const unchanged = (live: ParameterContext) => live.project === project && live.epoch === epoch;
  // Share only a short label before consent. A quote goes into the draft for review.
  const pick = checkPick && initial.pick;
  if (pick) {
    port.onmessage = ({ data }) => {
      port.onmessage = null;
      const live = current();
      if (data === 'cancel') return port.close();
      if (!unchanged(live) || live.pick?.identity !== pick.identity) return finish('blocked');
      if (data === 'omit') return reviewParameters(port, current);
      port.close();
      if (data === 'quote') live.pick.quote();
    };
    port.postMessage({ state: 'pick', details: pick.details });
    return;
  }
  const clean = (live: ParameterContext) => !live.slider.dirty && !live.table.dirty
    && !live.slider.working && !live.table.working;
  const settle = async (state: 'clean' | 'applied') => {
    const live = current();
    if (!unchanged(live) || !clean(live) || !await live.settled()) return finish('blocked');
    const latest = current();
    finish(unchanged(latest) && clean(latest) ? state : 'blocked');
  };
  if (clean(initial)) {
    void settle('clean').catch(() => finish('blocked'));
    return;
  }
  const kind = initial.slider.dirty ? 'slider' : 'table';
  const eligible = (live: ParameterContext) => !live.blocked && unchanged(live)
    && !live.slider.working && !live.table.working && live[kind].dirty
    && !(live.slider.dirty && live.table.dirty) ? live[kind].review : undefined;
  const edit = eligible(initial);
  if (!edit) return finish('blocked');
  port.onmessage = async ({ data }) => {
    port.onmessage = null;
    if (data !== 'apply') { port.close(); return; }
    try {
      const latest = eligible(current());
      if (!latest || latest.snapshot !== edit.snapshot || latest.details !== edit.details || !await latest.apply())
        return finish('blocked');
      await settle('applied');
    } catch { finish('blocked'); }
  };
  port.postMessage({ state: 'dirty', kind, details: [initial.name, edit.details].filter(Boolean).join('\n') });
}
