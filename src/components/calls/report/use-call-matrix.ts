'use client';

import { useCallback, useEffect, useState } from 'react';

import type { CallMatrix } from '@/lib/pbx/call-matrix';
import { latestGate } from '@/lib/pbx/call-matrix-params';

export type MatrixError = 'forbidden' | 'migration' | 'failed';
export interface MatrixState {
  /** The question `matrix`, `at` and `error` belong to. */
  query: string | null;
  matrix: CallMatrix | null;
  /** When `matrix` landed (ms). */
  at: number;
  error: MatrixError | null;
  loading: boolean;
}
const IDLE: MatrixState = {
  query: null,
  matrix: null,
  at: 0,
  error: null,
  loading: false,
};

const problem = (status: number): MatrixError =>
  status === 403 ? 'forbidden' : status === 503 ? 'migration' : 'failed';

/**
 * Loads the matrix, one question after another: only the newest one's
 * answer is kept. The figures shown stay up while the same question is
 * asked again, and when that fails; a 403 takes them down.
 */
export function createMatrixLoader(
  onState: (update: (s: MatrixState) => MatrixState) => void,
  get: (url: string) => Promise<Response> = (url) =>
    fetch(url, { cache: 'no-store' })
) {
  const gate = latestGate();
  let busy = false;
  return {
    busy: () => busy,
    async load(query: string) {
      const isLatest = gate.start();
      busy = true;
      onState((s) => ({ ...s, loading: true }));
      let matrix: CallMatrix | null = null;
      let error: MatrixError | null = null;
      try {
        const res = await get(`/api/pbx/calls/matrix?${query}`);
        if (res.ok) matrix = (await res.json()) as CallMatrix;
        else error = problem(res.status);
      } catch {
        error = 'failed';
      }
      if (!isLatest()) return;
      busy = false;
      onState((s) =>
        matrix
          ? { query, matrix, at: Date.now(), error: null, loading: false }
          : s.query === query && s.matrix && error !== 'forbidden'
            ? { ...s, error, loading: false }
            : { ...IDLE, query, error }
      );
    },
    /** Whatever is under way no longer counts. */
    stop() {
      gate.start();
      busy = false;
    },
  };
}

const REFRESH_MS = 60_000;

/** The matrix of a query; a running period is refreshed every minute. */
export function useCallMatrix(query: string | null) {
  const [state, setState] = useState<MatrixState>(IDLE);
  const [loader] = useState(() => createMatrixLoader(setState));
  useEffect(() => {
    if (query) void loader.load(query);
    return () => loader.stop();
  }, [query, loader]);

  const running = state.query === query && !!state.matrix?.range.running;
  const { at } = state;
  useEffect(() => {
    if (!query || !running) return;
    const tick = () => {
      if (
        document.visibilityState === 'visible' &&
        !loader.busy() &&
        Date.now() - at >= REFRESH_MS
      )
        void loader.load(query);
    };
    const timer = setInterval(tick, REFRESH_MS);
    document.addEventListener('visibilitychange', tick);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [query, running, at, loader]);

  const refresh = useCallback(() => {
    if (query) void loader.load(query);
  }, [query, loader]);
  return { ...state, refresh };
}
