export class HttpRequestError extends Error {
  status: number;
  payload: unknown;

  constructor(message: string, status: number, payload?: unknown) {
    super(message);
    this.name = 'HttpRequestError';
    this.status = status;
    this.payload = payload;
  }
}

export interface JsonRequestOptions extends Omit<RequestInit, 'body'> {
  body?: unknown;
  timeoutMs?: number;
  fallbackError?: string;
}

function extractErrorMessage(data: unknown, status: number, fallback?: string): string {
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const rec = data as Record<string, unknown>;
    if (typeof rec.error === 'string' && rec.error.trim()) return rec.error.trim();
    if (rec.error && typeof rec.error === 'object') {
      const nested = (rec.error as Record<string, unknown>).message;
      if (typeof nested === 'string' && nested.trim()) return nested.trim();
    }
    if (typeof rec.message === 'string' && rec.message.trim()) return rec.message.trim();
  }
  return fallback || `请求失败 (${status})`;
}

export async function requestJson<T>(url: string, options: JsonRequestOptions = {}): Promise<T> {
  const { body, timeoutMs, fallbackError, headers, signal, ...rest } = options;
  const effectiveSignal = signal ?? (timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined);
  const serializedBody = body === undefined
    ? undefined
    : typeof body === 'string'
      ? body
      : JSON.stringify(body);
  const resolvedHeaders: Record<string, string> = {
    ...(serializedBody !== undefined ? { 'Content-Type': 'application/json' } : {}),
    ...((headers as Record<string, string> | undefined) || {}),
  };

  let response: Response;
  try {
    response = await fetch(url, {
      credentials: 'same-origin',
      ...rest,
      headers: resolvedHeaders,
      ...(serializedBody !== undefined ? { body: serializedBody } : {}),
      ...(effectiveSignal ? { signal: effectiveSignal } : {}),
    });
  } catch (err) {
    throw new HttpRequestError(
      err instanceof Error && err.name === 'TimeoutError'
        ? '请求超时，请检查本地服务响应。'
        : '无法连接本机工作台服务，请检查服务是否运行。',
      0,
    );
  }

  const data = await response.json().catch(() => null);
  if (!response.ok) {
    throw new HttpRequestError(extractErrorMessage(data, response.status, fallbackError), response.status, data);
  }
  return (data ?? {}) as T;
}
