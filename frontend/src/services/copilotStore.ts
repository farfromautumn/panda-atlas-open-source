import { useSyncExternalStore } from 'react';
import { CopilotWorkbenchSync, ResearchReviewCard, WorkbenchRoute } from '../types/verification';

export interface CopilotContextState {
  route: WorkbenchRoute | null;
  runId: string | null;
  conflictId: string | null;
  conflictLabel: string | null;
  pandaId: string | null;
  pandaLabel: string | null;
  openSignal: number;
  pendingPrompt: string | null;
}

export interface ConflictContextInput {
  conflictId: string;
  conflictLabel: string;
  pandaId: string | null;
  runId: string | null;
}

type RecheckListener = (card: ResearchReviewCard) => void;
type FillRationaleListener = (conflictId: string, rationale: string) => void;
type WorkbenchSyncListener = (sync: CopilotWorkbenchSync) => void;

let state: CopilotContextState = {
  route: null,
  runId: null,
  conflictId: null,
  conflictLabel: null,
  pandaId: null,
  pandaLabel: null,
  openSignal: 0,
  pendingPrompt: null,
};

const listeners = new Set<() => void>();
const recheckListeners = new Set<RecheckListener>();
const fillRationaleListeners = new Set<FillRationaleListener>();
const workbenchSyncListeners = new Set<WorkbenchSyncListener>();

function notify() {
  listeners.forEach((listener) => listener());
}

export const copilotStore = {
  getSnapshot(): CopilotContextState {
    return state;
  },

  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },

  setRoute(route: WorkbenchRoute): void {
    const keepPanda = route === 'archive';
    const keepConflict = route === 'review';
    const next: CopilotContextState = {
      route,
      pandaId: keepPanda ? state.pandaId : null,
      pandaLabel: keepPanda ? state.pandaLabel : null,
      conflictId: keepConflict ? state.conflictId : null,
      conflictLabel: keepConflict ? state.conflictLabel : null,
      runId: keepConflict ? state.runId : null,
      openSignal: state.openSignal,
      pendingPrompt: state.pendingPrompt,
    };
    if (
      next.route === state.route &&
      next.pandaId === state.pandaId &&
      next.pandaLabel === state.pandaLabel &&
      next.conflictId === state.conflictId &&
      next.conflictLabel === state.conflictLabel &&
      next.runId === state.runId
    ) {
      return;
    }
    state = next;
    notify();
  },

  setPandaContext(pandaId: string | null, pandaLabel: string | null): void {
    if (state.pandaId === pandaId && state.pandaLabel === pandaLabel) return;
    state = { ...state, pandaId, pandaLabel };
    notify();
  },

  setConflictContext(input: ConflictContextInput | null): void {
    const next: CopilotContextState = input
      ? {
          ...state,
          conflictId: input.conflictId,
          conflictLabel: input.conflictLabel,
          pandaId: input.pandaId,
          runId: input.runId,
        }
      : { ...state, conflictId: null, conflictLabel: null, runId: null };
    if (
      next.conflictId === state.conflictId &&
      next.conflictLabel === state.conflictLabel &&
      next.pandaId === state.pandaId &&
      next.runId === state.runId
    ) {
      return;
    }
    state = next;
    notify();
  },

  notifyConflictRechecked(card: ResearchReviewCard): void {
    recheckListeners.forEach((listener) => listener(card));
  },

  subscribeConflictRechecked(listener: RecheckListener): () => void {
    recheckListeners.add(listener);
    return () => recheckListeners.delete(listener);
  },

  requestFillRationale(conflictId: string, rationale: string): void {
    fillRationaleListeners.forEach((listener) => listener(conflictId, rationale));
  },

  subscribeFillRationale(listener: FillRationaleListener): () => void {
    fillRationaleListeners.add(listener);
    return () => fillRationaleListeners.delete(listener);
  },

  requestOpen(prompt?: string): void {
    state = { ...state, openSignal: state.openSignal + 1, pendingPrompt: prompt ?? null };
    notify();
  },

  clearOpenPrompt(): void {
    if (state.pendingPrompt === null) return;
    state = { ...state, pendingPrompt: null };
    notify();
  },

  notifyWorkbenchSync(sync: CopilotWorkbenchSync): void {
    workbenchSyncListeners.forEach((listener) => listener(sync));
  },

  subscribeWorkbenchSync(listener: WorkbenchSyncListener): () => void {
    workbenchSyncListeners.add(listener);
    return () => workbenchSyncListeners.delete(listener);
  },
};

export function useCopilotContext(): CopilotContextState {
  return useSyncExternalStore(
    copilotStore.subscribe,
    copilotStore.getSnapshot,
    copilotStore.getSnapshot,
  );
}