import { test, before, after } from 'node:test';
import assert from 'node:assert';
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// Use a temporary DB and a random secret for tests
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-test-'));
process.env.DB_PATH = path.join(tmpDir, 'test.db');
process.env.WEBHOOK_SECRET = 'test-secret-' + crypto.randomBytes(8).toString('hex');
process.env.PORT = '0'; // ephemeral port

const { server } = await import('../src/server.mjs');

const SECRET = process.env.WEBHOOK_SECRET;

function request(method, route, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: server.address().port, method, path: route, headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') });
        });
      }
    );
    req.on('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}

function sign(body) {
  return 'sha256=' + crypto.createHmac('sha256', SECRET).update(body).digest('hex');
}

function tsHeader(offsetSeconds = 0) {
  return String(Math.floor(Date.now() / 1000) + offsetSeconds);
}

function webhookHeaders(body, { offset = 0, sig = null, ts = null } = {}) {
  const raw = Buffer.isBuffer(body) ? body : Buffer.from(body);
  return {
    'content-type': 'application/json',
    'x-hub-signature-256': sig === null ? sign(raw) : sig,
    'x-timestamp': ts === null ? tsHeader(offset) : ts,
  };
}

before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
});

after(() => {
  server.close();
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch (e) {
    // Windows may hold a lock on the SQLite file briefly; ignore cleanup errors.
  }
});

// ---------------------------------------------------------------------------
test('GET /healthz returns 200 and does not leak secret', async () => {
  const res = await request('GET', '/healthz');
  assert.strictEqual(res.status, 200);
  assert.ok(!res.body.includes(SECRET));
  assert.ok(!res.body.includes('sha256='));
});

test('GET /tools lists tools', async () => {
  const res = await request('GET', '/tools');
  assert.strictEqual(res.status, 200);
  const data = JSON.parse(res.body);
  assert.ok(Array.isArray(data.tools));
  assert.ok(data.tools.some((t) => t.name === 'ticket.query' && t.write === false));
  assert.ok(data.tools.some((t) => t.name === 'ticket.close' && t.write === true));
});

// ---------------------------------------------------------------------------
// REQ-001: raw-byte HMAC signature verification
// ---------------------------------------------------------------------------
test('REQ-001: correctly signed webhook returns 200 and processes event', async () => {
  const body = JSON.stringify({ deliveryId: 'd-raw-1', eventType: 'issue', ticketId: 'T-1001' });
  const res = await request('POST', '/webhook/events', {
    headers: webhookHeaders(body),
    body,
  });
  assert.strictEqual(res.status, 200);
  const data = JSON.parse(res.body);
  assert.strictEqual(data.status, 'processed');
});

test('REQ-001: signature mismatch returns 401 without leaking expected signature', async () => {
  const body = JSON.stringify({ deliveryId: 'd-raw-2', eventType: 'issue' });
  const res = await request('POST', '/webhook/events', {
    headers: webhookHeaders(body, { sig: 'sha256=' + '0'.repeat(64) }),
    body,
  });
  assert.strictEqual(res.status, 401);
  assert.ok(!res.body.includes('sha256='));
  assert.ok(!res.body.includes(SECRET));
});

test('REQ-001: missing signature header returns 401', async () => {
  const body = JSON.stringify({ deliveryId: 'd-raw-3', eventType: 'issue' });
  const headers = webhookHeaders(body);
  delete headers['x-hub-signature-256'];
  const res = await request('POST', '/webhook/events', { headers, body });
  assert.strictEqual(res.status, 401);
});

test('REQ-001: raw bytes matter (re-serialized body fails signature)', async () => {
  // Same semantic JSON but different byte sequence (whitespace/key order)
  const original = '{"deliveryId":"d-raw-4","eventType":"issue"}';
  const reserialized = JSON.stringify({ eventType: 'issue', deliveryId: 'd-raw-4' });
  assert.notStrictEqual(original, reserialized);
  // Sign the original bytes, but send reserialized bytes
  const sig = sign(Buffer.from(original));
  const res = await request('POST', '/webhook/events', {
    headers: webhookHeaders(reserialized, { sig }),
    body: reserialized,
  });
  assert.strictEqual(res.status, 401);
});

// ---------------------------------------------------------------------------
// REQ-002: timestamp anti-replay
// ---------------------------------------------------------------------------
test('REQ-002: timestamp beyond 300s window returns 401', async () => {
  const body = JSON.stringify({ deliveryId: 'd-ts-1', eventType: 'issue' });
  const res = await request('POST', '/webhook/events', {
    headers: webhookHeaders(body, { offset: 301 }),
    body,
  });
  assert.strictEqual(res.status, 401);
});

test('REQ-002: missing timestamp returns 401', async () => {
  const body = JSON.stringify({ deliveryId: 'd-ts-2', eventType: 'issue' });
  const headers = webhookHeaders(body);
  delete headers['x-timestamp'];
  const res = await request('POST', '/webhook/events', { headers, body });
  assert.strictEqual(res.status, 401);
});

test('REQ-002: timestamp within window accepted', async () => {
  const body = JSON.stringify({ deliveryId: 'd-ts-3', eventType: 'issue' });
  const res = await request('POST', '/webhook/events', {
    headers: webhookHeaders(body, { offset: -100 }),
    body,
  });
  assert.strictEqual(res.status, 200);
});

// ---------------------------------------------------------------------------
// REQ-003: self-comment marker
// ---------------------------------------------------------------------------
test('REQ-003: self-comment marker returns 200 and does not trigger reply', async () => {
  const body = JSON.stringify({
    deliveryId: 'd-self-1',
    eventType: 'issue_comment',
    comment: { body: 'hello <!-- taskflow-bot --> world' },
  });
  const res = await request('POST', '/webhook/events', {
    headers: webhookHeaders(body),
    body,
  });
  assert.strictEqual(res.status, 200);
  const data = JSON.parse(res.body);
  assert.strictEqual(data.status, 'ignored');
});

// ---------------------------------------------------------------------------
// REQ-004: deliveryId idempotency
// ---------------------------------------------------------------------------
test('REQ-004: duplicate deliveryId processed only once', async () => {
  const body = JSON.stringify({ deliveryId: 'd-dup-1', eventType: 'issue', ticketId: 'T-1001' });
  const headers = webhookHeaders(body);
  const first = await request('POST', '/webhook/events', { headers, body });
  assert.strictEqual(first.status, 200);
  assert.strictEqual(JSON.parse(first.body).status, 'processed');

  const second = await request('POST', '/webhook/events', { headers, body });
  assert.strictEqual(second.status, 200);
  assert.strictEqual(JSON.parse(second.body).status, 'duplicate');
});

test('REQ-004: concurrent duplicate delivery processed once', async () => {
  const body = JSON.stringify({ deliveryId: 'd-conc-1', eventType: 'issue', ticketId: 'T-1001' });
  const headers = webhookHeaders(body);
  const results = await Promise.all([
    request('POST', '/webhook/events', { headers, body }),
    request('POST', '/webhook/events', { headers, body }),
    request('POST', '/webhook/events', { headers, body }),
  ]);
  const statuses = results.map((r) => JSON.parse(r.body).status);
  const processed = statuses.filter((s) => s === 'processed').length;
  const duplicates = statuses.filter((s) => s === 'duplicate').length;
  assert.strictEqual(processed, 1);
  assert.strictEqual(duplicates, 2);
});

// ---------------------------------------------------------------------------
// REQ-005: secret fail-closed + no leakage
// ---------------------------------------------------------------------------
test('REQ-005: error responses do not leak secret or authorization header', async () => {
  const body = JSON.stringify({ deliveryId: 'd-leak-1', eventType: 'issue' });
  const res = await request('POST', '/webhook/events', {
    headers: {
      ...webhookHeaders(body, { sig: 'sha256=bad' }),
      authorization: 'Bearer super-secret-token-xyz',
    },
    body,
  });
  assert.strictEqual(res.status, 401);
  assert.ok(!res.body.includes(SECRET));
  assert.ok(!res.body.includes('super-secret-token-xyz'));
  assert.ok(!res.body.includes('sha256='));
});

// ---------------------------------------------------------------------------
// REQ-006: read-only tool executes directly
// ---------------------------------------------------------------------------
test('REQ-006: read-only tool executes without confirmationToken', async () => {
  const res = await request('POST', '/tools/call', {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tool: 'ticket.query', arguments: { ticketId: 'T-1001' } }),
  });
  assert.strictEqual(res.status, 200);
  const data = JSON.parse(res.body);
  assert.strictEqual(data.ticket.id, 'T-1001');
});

// ---------------------------------------------------------------------------
// REQ-007: write operation confirmationToken gate
// ---------------------------------------------------------------------------
test('REQ-007: write tool without confirmationToken returns 403', async () => {
  const res = await request('POST', '/tools/call', {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tool: 'ticket.close', arguments: { ticketId: 'T-1001' } }),
  });
  assert.strictEqual(res.status, 403);
});

test('REQ-007: write tool with valid token succeeds once, second use rejected', async () => {
  // Full HTTP flow: issue a token via /tools/confirm, then consume it via /tools/call.
  const confirmRes = await request('POST', '/tools/confirm', {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tool: 'ticket.close', arguments: { ticketId: 'T-1001' } }),
  });
  assert.strictEqual(confirmRes.status, 200);
  const token = JSON.parse(confirmRes.body).token;
  assert.ok(token && token.length > 0);

  const call = () =>
    request('POST', '/tools/call', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        tool: 'ticket.close',
        arguments: { ticketId: 'T-1001' },
        confirmationToken: token,
      }),
    });

  const first = await call();
  assert.strictEqual(first.status, 200);

  const second = await call();
  assert.ok(second.status === 403 || second.status === 409);
});

test('REQ-007: tampered params hash rejected', async () => {
  // Issue a token for one set of params, then consume with different params.
  const confirmRes = await request('POST', '/tools/confirm', {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tool: 'ticket.close', arguments: { ticketId: 'T-1001' } }),
  });
  assert.strictEqual(confirmRes.status, 200);
  const token = JSON.parse(confirmRes.body).token;

  const res = await request('POST', '/tools/call', {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      tool: 'ticket.close',
      arguments: { ticketId: 'T-9999' },
      confirmationToken: token,
    }),
  });
  assert.strictEqual(res.status, 403);
});

test('REQ-007: expired token rejected', async () => {
  // Issue a token, then force it expired via direct DB update (only way to test expiry deterministically).
  const confirmRes = await request('POST', '/tools/confirm', {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tool: 'ticket.close', arguments: { ticketId: 'T-1001' } }),
  });
  assert.strictEqual(confirmRes.status, 200);
  const token = JSON.parse(confirmRes.body).token;

  const { DatabaseSync } = await import('node:sqlite');
  const { DB_PATH } = await import('../src/server.mjs');
  const db2 = new DatabaseSync(DB_PATH);
  db2.prepare('UPDATE confirmation_tokens SET expiresAt = ? WHERE token = ?').run(Date.now() - 1000, token);
  db2.close();

  const res = await request('POST', '/tools/call', {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      tool: 'ticket.close',
      arguments: { ticketId: 'T-1001' },
      confirmationToken: token,
    }),
  });
  assert.strictEqual(res.status, 403);
});

// ---------------------------------------------------------------------------
// REQ-008: body size limit + malformed JSON
// ---------------------------------------------------------------------------
test('REQ-008: body over 1 MiB returns 413', async () => {
  const big = 'x'.repeat(1024 * 1024 + 10);
  const res = await request('POST', '/tools/call', {
    headers: { 'content-type': 'application/json' },
    body: big,
  });
  assert.strictEqual(res.status, 413);
});

test('REQ-008: malformed JSON returns 400 and server stays alive', async () => {
  const res = await request('POST', '/tools/call', {
    headers: { 'content-type': 'application/json' },
    body: '{not valid json',
  });
  assert.strictEqual(res.status, 400);

  const health = await request('GET', '/healthz');
  assert.strictEqual(health.status, 200);
});

test('REQ-008: malformed JSON on webhook returns 400', async () => {
  const body = '{bad json';
  const res = await request('POST', '/webhook/events', {
    headers: webhookHeaders(body),
    body,
  });
  assert.strictEqual(res.status, 400);
});

// ---------------------------------------------------------------------------
// REQ-009: SQLite persistence — consumed deliveryId & token survive restart
// ---------------------------------------------------------------------------
test('REQ-009: consumed deliveryId and token remain non-replayable after restart', async () => {
  // 1. Process a deliveryId and consume a confirmation token in this process.
  const deliveryId = 'd-persist-1';
  const body = JSON.stringify({ deliveryId, eventType: 'issue', ticketId: 'T-1001' });
  const headers = webhookHeaders(body);
  const first = await request('POST', '/webhook/events', { headers, body });
  assert.strictEqual(first.status, 200);
  assert.strictEqual(JSON.parse(first.body).status, 'processed');

  const confirmRes = await request('POST', '/tools/confirm', {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tool: 'ticket.close', arguments: { ticketId: 'T-1001' } }),
  });
  assert.strictEqual(confirmRes.status, 200);
  const token = JSON.parse(confirmRes.body).token;
  const consume = await request('POST', '/tools/call', {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tool: 'ticket.close', arguments: { ticketId: 'T-1001' }, confirmationToken: token }),
  });
  assert.strictEqual(consume.status, 200);

  // 2. Restart the server against the same DB_PATH.
  await new Promise((resolve) => server.close(resolve));
  const { server: server2 } = await import('../src/server.mjs?restart=' + Date.now());
  await new Promise((resolve) => server2.listen(0, '127.0.0.1', resolve));
  const port2 = server2.address().port;

  const request2 = (method, route, opts = {}) =>
    new Promise((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port: port2, method, path: route, headers: opts.headers || {} },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
        }
      );
      req.on('error', reject);
      if (opts.body != null) req.write(opts.body);
      req.end();
    });

  try {
    // Replay the same deliveryId — must be duplicate, not processed.
    const replay = await request2('POST', '/webhook/events', { headers, body });
    assert.strictEqual(replay.status, 200);
    assert.strictEqual(JSON.parse(replay.body).status, 'duplicate');

    // Reuse the consumed token — must be rejected.
    const reuse = await request2('POST', '/tools/call', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tool: 'ticket.close', arguments: { ticketId: 'T-1001' }, confirmationToken: token }),
    });
    assert.ok(reuse.status === 403 || reuse.status === 409);
  } finally {
    await new Promise((resolve) => server2.close(resolve));
    // Restore the original server for any subsequent tests.
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  }
});
