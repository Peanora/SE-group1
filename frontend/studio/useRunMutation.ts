import { useCallback, useState } from 'react';

export function useRunMutation(onToast: (msg: string) => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const runMutation = useCallback(async <T,>(
    task: () => Promise<T>,
    options: { successToast?: string; fallbackError?: string; rethrow?: boolean } = {},
  ): Promise<T | undefined> => {
    setBusy(true);
    setError('');
    try {
      const result = await task();
      if (options.successToast) onToast(options.successToast);
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : (options.fallbackError || '操作失败');
      setError(msg);
      if (options.rethrow) throw err;
      return undefined;
    } finally {
      setBusy(false);
    }
  }, [onToast]);

  return { busy, setBusy, error, setError, runMutation };
}
