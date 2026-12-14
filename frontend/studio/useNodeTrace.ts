import { useEffect, useState } from 'react';
import { studioApi } from './api';
import type { NodeTrace } from './types';

export interface NodeTraceLoadState {
  trace: NodeTrace | null;
  loading: boolean;
  error: string | null;
}

/**
 * Resolve a NodeTrace synchronously when already hydrated, or fetch its full
 * details on demand via `GET /api/projects/:id/runs/:runId/nodes/:nodeId` when
 * the run payload was fetched with `?compactTraces=1`.
 */
export function useNodeTrace(
  projectId: string | undefined,
  runId: string | undefined,
  nodeId: string | undefined,
  baseTrace: NodeTrace | null | undefined,
  versionKey = '',
  enabled = true,
): NodeTraceLoadState {
  const needsFetch = Boolean(enabled && projectId && runId && nodeId && baseTrace?.traceCompacted);
  const [loaded, setLoaded] = useState<{ key: string; trace: NodeTrace } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fetchKey = needsFetch ? `${projectId}:${runId}:${nodeId}:${versionKey}` : '';

  useEffect(() => {
    if (!needsFetch || !projectId || !runId || !nodeId) return;
    if (loaded?.key === fetchKey) return;
    const ac = new AbortController();
    let active = true;
    studioApi.getNodeTrace(projectId, runId, nodeId, versionKey, ac.signal)
      .then(trace => {
        if (!active) return;
        setLoaded({ key: fetchKey, trace });
        setError(null);
      })
      .catch(err => {
        if (!active || ac.signal.aborted) return;
        setError(err instanceof Error ? err.message : '加载节点详情失败');
      });
    return () => {
      active = false;
      ac.abort();
    };
  }, [needsFetch, projectId, runId, nodeId, versionKey, fetchKey, loaded?.key]);

  if (!needsFetch) {
    return { trace: baseTrace ?? null, loading: false, error: null };
  }
  if (loaded?.key === fetchKey) {
    return { trace: { ...baseTrace, ...loaded.trace, traceCompacted: false }, loading: false, error: null };
  }
  return { trace: baseTrace ?? null, loading: !error, error };
}
