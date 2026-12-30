import { useCallback, useEffect, useRef, useState } from 'react';
import type { ConsoleState } from '../../server/console-state.ts';
import { onUnauthorized, request } from './api.ts';
import type { ConsoleApp } from './model.ts';

// The state the console shows: what /api/state answers, or before the first answer the empty state, which has no version (nothing reads it).
export type BridgeState = Omit<ConsoleState, 'version' | 'apps'> & {
  apps: ConsoleApp[];
};

const emptyState: BridgeState = {
  host: '',
  release: null,
  update: null,
  registration: null,
  permissionGrant: null,
  ownerLoginFlow: null,
  machines: [],
  apps: [],
  projects: [],
  agentConfigs: [],
  bindings: [],
  topics: [],
  asks: [],
  skills: [],
  schedules: [],
  logs: [],
};

// Polls /api/state every 4s, and every 1.2s while fastPoll is set. Background ticks skip while a request is already in
// flight, whereas an explicit refresh() (for example right after a save or create) always issues a fresh request and
// discards any earlier in-flight response so stale polls never overwrite newer edits.
// online: null until the first result, then whether the last refresh succeeded.
// authed: null until known; false after any 401.
export function useBridge({ fastPoll = false }: { fastPoll?: boolean } = {}) {
  const [state, setState] = useState(emptyState);
  const [online, setOnline] = useState<boolean | null>(null);
  const [authed, setAuthed] = useState<boolean | null>(null);
  const inFlight = useRef(0);
  const seq = useRef(0);
  const minAccept = useRef(0);
  const latestApplied = useRef(0);

  const load = useCallback(async (force: boolean) => {
    if (!force && inFlight.current > 0) return;
    const ticket = (seq.current += 1);
    if (force) minAccept.current = ticket;
    inFlight.current += 1;
    try {
      const next = await request<ConsoleState>('/state');
      if (ticket >= minAccept.current && ticket >= latestApplied.current) {
        latestApplied.current = ticket;
        setState(next);
        setAuthed(true);
        setOnline(true);
      }
    } catch {
      if (ticket >= minAccept.current && ticket >= latestApplied.current) {
        setOnline(false);
      }
    } finally {
      inFlight.current -= 1;
    }
  }, []);

  const refresh = useCallback(() => load(true), [load]);
  const poll = useCallback(() => load(false), [load]);

  useEffect(() => onUnauthorized(() => setAuthed(false)), []);

  useEffect(() => {
    void poll();
    const timer = setInterval(() => void poll(), 4000);
    return () => clearInterval(timer);
  }, [poll]);

  const activeAuthFlow =
    state.permissionGrant?.status === 'starting' ||
    state.permissionGrant?.status === 'pending' ||
    state.ownerLoginFlow?.status === 'starting' ||
    state.ownerLoginFlow?.status === 'pending';

  useEffect(() => {
    if (!fastPoll && !activeAuthFlow) return undefined;
    const timer = setInterval(() => void poll(), 1200);
    return () => clearInterval(timer);
  }, [fastPoll, activeAuthFlow, poll]);

  return { state, online, authed, refresh };
}
