// @ts-check
import {
  SSE_EVENT_TYPES,
  SSE_HEARTBEAT_MS,
  createSsePayload,
} from '../core/contracts.mjs';

function formatSseFrame({ id = null, event, data }) {
  const lines = [];
  if (id !== undefined && id !== null) lines.push(`id: ${id}`);
  if (event) lines.push(`event: ${event}`);
  lines.push(`data: ${JSON.stringify(data)}`);
  return `${lines.join('\n')}\n\n`;
}

function parseReplayFrom(request, sinceSeq) {
  const lastEventHeader = request?.headers?.['last-event-id'];
  const parsedHeaderSeq = lastEventHeader !== undefined ? Number.parseInt(String(lastEventHeader), 10) : NaN;
  if (Number.isFinite(parsedHeaderSeq)) return parsedHeaderSeq;
  if (sinceSeq === 'latest') return null;
  const parsedQuerySeq = sinceSeq !== null && sinceSeq !== undefined ? Number.parseInt(String(sinceSeq), 10) : NaN;
  return Number.isFinite(parsedQuerySeq) ? parsedQuerySeq : 0;
}

function replayMissedEvents({ store, projectId, runId, replayFrom, writeFrame }) {
  if (!store || typeof store.queryAuditEvents !== 'function') return;
  try {
    const missed = store.queryAuditEvents({
      projectId,
      runId,
      sinceSeq: Math.max(0, replayFrom),
      limit: 500,
    });
    for (const item of missed) {
      const payload = createSsePayload({
        seq: item.seq,
        projectId: item.projectId,
        runId: item.runId,
        nodeId: item.nodeId,
        eventType: item.eventType,
        data: item.payload,
        timestamp: item.createdAt,
      });
      if (!writeFrame(formatSseFrame({ id: item.seq, event: item.eventType, data: payload }))) break;
    }
  } catch {
    // Ignore replay failures if store is shutting down
  }
}

function startHeartbeat({ projectId, runId, heartbeatMs, writeFrame }) {
  const timer = setInterval(() => {
    const payload = createSsePayload({
      seq: 0,
      projectId,
      runId,
      eventType: SSE_EVENT_TYPES.HEARTBEAT,
      data: { alive: true },
    });
    writeFrame(formatSseFrame({ event: SSE_EVENT_TYPES.HEARTBEAT, data: payload }));
  }, Math.max(250, Number(heartbeatMs) || SSE_HEARTBEAT_MS));
  if (typeof timer.unref === 'function') timer.unref();
  return timer;
}

/**
 * Real-time SSE Event Broker (Contract A.3).
 * Persists events via `store.appendAuditEvent` and streams them live to all
 * subscribers of `runId`, with `Last-Event-ID` catch-up replay and heartbeats.
 */
export function createSseBroker({ store = null, heartbeatMs = SSE_HEARTBEAT_MS } = {}) {
  const clientsByRun = new Map();
  let fallbackSeq = 0;

  function addClient(runId, client) {
    let set = clientsByRun.get(runId);
    if (!set) {
      set = new Set();
      clientsByRun.set(runId, set);
    }
    set.add(client);
  }

  function removeClient(runId, client) {
    clearInterval(client.heartbeat);
    const set = clientsByRun.get(runId);
    if (!set) return;
    set.delete(client);
    if (set.size === 0) clientsByRun.delete(runId);
  }

  function safeWrite(client, runId, text) {
    if (client.closed || client.response.writableEnded || client.response.destroyed) {
      removeClient(runId, client);
      return false;
    }
    try {
      client.response.write(text);
      return true;
    } catch {
      client.closed = true;
      removeClient(runId, client);
      return false;
    }
  }

  function subscribe({ request, response, projectId, runId, sinceSeq = null }) {
    if (typeof request?.setTimeout === 'function') request.setTimeout(0);
    if (typeof response?.setTimeout === 'function') response.setTimeout(0);

    response.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    const replayFrom = parseReplayFrom(request, sinceSeq);
    const client = { response, closed: false, heartbeat: null };
    const writeFrame = text => safeWrite(client, runId, text);
    addClient(runId, client);

    // Send initial comment / ready heartbeat so proxies flush headers immediately.
    writeFrame(`: connected run=${runId}\n\n`);
    if (replayFrom !== null) {
      replayMissedEvents({ store, projectId, runId, replayFrom, writeFrame });
    }
    client.heartbeat = startHeartbeat({ projectId, runId, heartbeatMs, writeFrame });

    const cleanup = () => {
      client.closed = true;
      removeClient(runId, client);
    };
    request?.once?.('close', cleanup);
    response.once?.('close', cleanup);
    response.once?.('error', cleanup);
    return cleanup;
  }

  function publish({
    projectId,
    runId,
    nodeId = null,
    eventType = SSE_EVENT_TYPES.NODE_LOG,
    data = {},
    actor = 'engine',
  }) {
    let record;
    if (store && typeof store.appendAuditEvent === 'function') {
      try {
        record = store.appendAuditEvent({
          projectId,
          runId,
          nodeId,
          eventType,
          actor,
          payload: data,
        });
      } catch {
        record = null;
      }
    }
    const seq = record?.seq ?? ++fallbackSeq;
    const timestamp = record?.createdAt ?? new Date().toISOString();
    const payload = createSsePayload({
      seq,
      projectId,
      runId,
      nodeId,
      eventType,
      data,
      timestamp,
    });
    const frame = formatSseFrame({ id: seq, event: eventType, data: payload });
    const set = clientsByRun.get(runId);
    if (set && set.size > 0) {
      for (const client of [...set]) {
        safeWrite(client, runId, frame);
      }
    }
    return payload;
  }

  function activeSubscribers(runId) {
    if (runId) return clientsByRun.get(runId)?.size ?? 0;
    let total = 0;
    for (const set of clientsByRun.values()) total += set.size;
    return total;
  }

  function close() {
    for (const [runId, set] of [...clientsByRun.entries()]) {
      for (const client of [...set]) {
        client.closed = true;
        clearInterval(client.heartbeat);
        try {
          if (!client.response.writableEnded && !client.response.destroyed) {
            client.response.end();
          }
        } catch {
          // ignore close errors
        }
      }
      clientsByRun.delete(runId);
    }
  }

  return {
    subscribe,
    publish,
    activeSubscribers,
    close,
  };
}
