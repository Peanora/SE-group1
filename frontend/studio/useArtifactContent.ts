import { useEffect, useState } from 'react';
import { studioApi } from './api';
import type { RunArtifact } from './types';

export function useArtifactContent(
  projectId: string | undefined,
  runId: string | undefined,
  artifact: RunArtifact | null | undefined,
  enabled = true,
): { content: string; loading: boolean; error: string } {
  const inlineContent = typeof artifact?.content === 'string' ? artifact.content : null;
  const name = artifact?.name ?? '';
  const sha = artifact?.sha256 ?? artifact?.blobRef ?? '';
  const [state, setState] = useState<{ key: string; content: string; loading: boolean; error: string }>({
    key: '',
    content: '',
    loading: false,
    error: '',
  });
  const reqKey = projectId && runId && name ? `${projectId}:${runId}:${name}:${sha}` : '';

  useEffect(() => {
    if (!enabled || inlineContent !== null || !reqKey || !projectId || !runId || !name) return;
    const controller = new AbortController();
    setState({ key: reqKey, content: '', loading: true, error: '' });
    studioApi
      .getArtifactText(projectId, runId, name, sha, controller.signal)
      .then(text => {
        if (!controller.signal.aborted) setState({ key: reqKey, content: text, loading: false, error: '' });
      })
      .catch(err => {
        if (!controller.signal.aborted) {
          setState({
            key: reqKey,
            content: '',
            loading: false,
            error: err instanceof Error ? err.message : '读取产物正文失败',
          });
        }
      });
    return () => controller.abort();
  }, [enabled, inlineContent, reqKey, projectId, runId, name, sha]);

  if (inlineContent !== null) return { content: inlineContent, loading: false, error: '' };
  if (!enabled || !reqKey) return { content: '', loading: false, error: '' };
  if (state.key !== reqKey) return { content: '', loading: true, error: '' };
  return { content: state.content, loading: state.loading, error: state.error };
}
