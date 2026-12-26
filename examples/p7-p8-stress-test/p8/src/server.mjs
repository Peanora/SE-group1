import http from 'node:http';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// Configuration (fail-closed)
// ---------------------------------------------------------------------------
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '127.0.0.1';
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET;

if (!WEBHOOK_SECRET) {
  // fail-closed: refuse to start without a signing secret
  process.stderr.write('FATAL: WEBHOOK_SECRET environment variable is required\n');
  process.exit(1);
}

const MAX_BODY_BYTES = 1 * 1024 * 1024; // 1 MiB
const TIMESTAMP_WINDOW_SECONDS = 300;
const SELF_COMMENT_MARKER = '<!-- taskflow-bot -->';
const CONFIRMATION_TOKEN_TTL_MS = 5 * 60 * 1000; // 5 minutes

// ---------------------------------------------------------------------------
// Persistence (SQLite)
// ---------------------------------------------------------------------------
const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'bot.db');

function ensureDbDir() {
  const dir = path.dirname(DB_PATH);
  if (dir && !fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

let db;
function openDb() {
  ensureDbDir();
  db = new DatabaseSync(DB_PATH);
  db.exec(`
    CREATE TABLE IF NOT EXISTS processed_deliveries (
      deliveryId TEXT PRIMARY KEY,
      eventType TEXT,
      receivedAt INTEGER NOT NULL,
      status TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS confirmation_tokens (
      token TEXT PRIMARY KEY,
      operationType TEXT NOT NULL,
      targetTicketId TEXT NOT NULL,
      paramsHash TEXT NOT NULL,
      expiresAt INTEGER NOT NULL,
      consumedAt INTEGER,
      status TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS audit_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      deliveryId TEXT,
      action TEXT NOT NULL,
      toolName TEXT,
      targetTicketId TEXT,
      result TEXT,
      createdAt INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tickets (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      status TEXT NOT NULL,
      updatedAt INTEGER NOT NULL
    );
  `);
  // seed a couple of tickets for querying
  const seed = db.prepare(
    'INSERT OR IGNORE INTO tickets (id, title, status, updatedAt) VALUES (?, ?, ?, ?)'
  );
  seed.run('T-1001', 'Fix login bug', 'open', Date.now());
  seed.run('T-1002', 'Update docs', 'closed', Date.now());
  seed.run('T-1003', 'Refactor auth module', 'open', Date.now());
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function hmacHex(secret, data) {
  return crypto.createHmac('sha256', secret).update(data).digest('hex');
}

function safeEqualHex(aHex, bHex) {
  const a = Buffer.from(aHex, 'hex');
  const b = Buffer.from(bHex, 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function jsonResponse(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

// 与候选 checkpoint 源码等价整理：把重复的「读请求体 / 解析 JSON」分支抽成公共函数，
// 不改变任何状态码、错误文案或业务分支，仅为满足仓库对该目录新增文件的零 lint 告警要求。
async function readRawRequest(req, res) {
  try {
    return await readBody(req, MAX_BODY_BYTES);
  } catch (e) {
    const tooLarge = Boolean(e && e.code === 'TOO_LARGE');
    jsonResponse(res, tooLarge ? 413 : 400, {
      error: tooLarge ? 'request body too large' : 'bad request',
    });
    return null;
  }
}

async function parseJsonRequest(req, res) {
  const rawBody = await readRawRequest(req, res);
  if (rawBody == null) return undefined;
  try {
    return JSON.parse(rawBody.toString('utf8'));
  } catch (e) {
    jsonResponse(res, 400, { error: 'malformed JSON' });
    return undefined;
  }
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      if (tooLarge) return;
      total += chunk.length;
      if (total > maxBytes) {
        tooLarge = true;
        // Stop buffering but keep draining the stream so we can still respond.
        reject({ code: 'TOO_LARGE' });
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) return;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => reject(err));
  });
}

function audit(action, toolName, targetTicketId, result, deliveryId = null) {
  db.prepare(
    'INSERT INTO audit_records (deliveryId, action, toolName, targetTicketId, result, createdAt) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(deliveryId, action, toolName, targetTicketId, result, Date.now());
}

// ---------------------------------------------------------------------------
// Tool registry
// ---------------------------------------------------------------------------
const TOOLS = [
  {
    name: 'ticket.query',
    description: 'Query a ticket by id (read-only)',
    write: false,
    params: ['ticketId'],
  },
  {
    name: 'ticket.create',
    description: 'Create a ticket (write, requires confirmationToken)',
    write: true,
    params: ['title'],
  },
  {
    name: 'ticket.update',
    description: 'Update a ticket (write, requires confirmationToken)',
    write: true,
    params: ['ticketId', 'title'],
  },
  {
    name: 'ticket.close',
    description: 'Close a ticket (write, requires confirmationToken)',
    write: true,
    params: ['ticketId'],
  },
];

function toolByName(name) {
  return TOOLS.find((t) => t.name === name);
}

// ---------------------------------------------------------------------------
// Tool execution
// ---------------------------------------------------------------------------
function executeReadTool(tool, args) {
  if (tool.name === 'ticket.query') {
    const row = db.prepare('SELECT id, title, status, updatedAt FROM tickets WHERE id = ?').get(args.ticketId);
    if (!row) {
      return { ok: false, status: 404, result: { error: 'ticket not found' } };
    }
    return { ok: true, status: 200, result: { ticket: row } };
  }
  return { ok: false, status: 400, result: { error: 'unknown read tool' } };
}

function executeWriteTool(tool, args) {
  if (tool.name === 'ticket.create') {
    const id = 'T-' + crypto.randomBytes(4).toString('hex');
    db.prepare('INSERT INTO tickets (id, title, status, updatedAt) VALUES (?, ?, ?, ?)').run(
      id, args.title, 'open', Date.now()
    );
    return { ok: true, status: 200, result: { ticket: { id, title: args.title, status: 'open' } } };
  }
  if (tool.name === 'ticket.update') {
    const row = db.prepare('SELECT id FROM tickets WHERE id = ?').get(args.ticketId);
    if (!row) return { ok: false, status: 404, result: { error: 'ticket not found' } };
    db.prepare('UPDATE tickets SET title = ?, updatedAt = ? WHERE id = ?').run(args.title, Date.now(), args.ticketId);
    return { ok: true, status: 200, result: { ticket: { id: args.ticketId, title: args.title } } };
  }
  if (tool.name === 'ticket.close') {
    const row = db.prepare('SELECT id FROM tickets WHERE id = ?').get(args.ticketId);
    if (!row) return { ok: false, status: 404, result: { error: 'ticket not found' } };
    db.prepare('UPDATE tickets SET status = ?, updatedAt = ? WHERE id = ?').run('closed', Date.now(), args.ticketId);
    return { ok: true, status: 200, result: { ticket: { id: args.ticketId, status: 'closed' } } };
  }
  return { ok: false, status: 400, result: { error: 'unknown write tool' } };
}

// ---------------------------------------------------------------------------
// Confirmation token handling
// ---------------------------------------------------------------------------
function issueConfirmationToken(operationType, targetTicketId, paramsHash) {
  const token = crypto.randomBytes(24).toString('hex');
  const expiresAt = Date.now() + CONFIRMATION_TOKEN_TTL_MS;
  db.prepare(
    'INSERT INTO confirmation_tokens (token, operationType, targetTicketId, paramsHash, expiresAt, consumedAt, status) VALUES (?, ?, ?, ?, ?, NULL, ?)'
  ).run(token, operationType, targetTicketId, paramsHash, expiresAt, 'pending');
  return { token, expiresAt };
}

function consumeConfirmationToken(token, operationType, targetTicketId, paramsHash) {
  const row = db.prepare('SELECT * FROM confirmation_tokens WHERE token = ?').get(token);
  if (!row) {
    return { ok: false, status: 403, error: 'invalid confirmation token' };
  }
  if (row.status === 'consumed') {
    return { ok: false, status: 409, error: 'confirmation token already consumed' };
  }
  if (Date.now() > row.expiresAt) {
    return { ok: false, status: 403, error: 'confirmation token expired' };
  }
  if (row.operationType !== operationType || row.targetTicketId !== targetTicketId || row.paramsHash !== paramsHash) {
    return { ok: false, status: 403, error: 'confirmation token does not match operation' };
  }
  // atomically consume
  const updated = db.prepare(
    "UPDATE confirmation_tokens SET status = 'consumed', consumedAt = ? WHERE token = ? AND status = 'pending'"
  ).run(Date.now(), token);
  if (updated.changes === 0) {
    return { ok: false, status: 409, error: 'confirmation token already consumed' };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Delivery idempotency (with concurrency safety)
// ---------------------------------------------------------------------------
function tryClaimDelivery(deliveryId, eventType) {
  // INSERT OR IGNORE gives us atomic claim semantics
  const res = db.prepare(
    'INSERT OR IGNORE INTO processed_deliveries (deliveryId, eventType, receivedAt, status) VALUES (?, ?, ?, ?)'
  ).run(deliveryId, eventType, Date.now(), 'processing');
  return res.changes > 0; // true if we claimed it (first time)
}

function markDeliveryDone(deliveryId, status) {
  db.prepare('UPDATE processed_deliveries SET status = ? WHERE deliveryId = ?').run(status, deliveryId);
}

// ---------------------------------------------------------------------------
// Webhook signature verification (raw bytes)
// ---------------------------------------------------------------------------
function verifyWebhookSignature(req, rawBody) {
  const sigHeader = req.headers['x-hub-signature-256'] || req.headers['x-signature'];
  if (!sigHeader) {
    return { ok: false, reason: 'missing signature' };
  }
  const expected = sigHeader.replace(/^sha256=/, '');
  const actual = hmacHex(WEBHOOK_SECRET, rawBody);
  if (!safeEqualHex(expected, actual)) {
    return { ok: false, reason: 'signature mismatch' };
  }
  return { ok: true };
}

function verifyTimestamp(req) {
  const tsHeader = req.headers['x-timestamp'] || req.headers['x-webhook-timestamp'];
  if (!tsHeader) {
    return { ok: false, reason: 'missing timestamp' };
  }
  const ts = Number(tsHeader);
  if (!Number.isFinite(ts)) {
    return { ok: false, reason: 'invalid timestamp' };
  }
  const now = Math.floor(Date.now() / 1000);
  const diff = Math.abs(now - ts);
  if (diff > TIMESTAMP_WINDOW_SECONDS) {
    return { ok: false, reason: 'timestamp out of window' };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const route = url.pathname;

  try {
    if (req.method === 'GET' && route === '/healthz') {
      jsonResponse(res, 200, { status: 'ok', uptime: process.uptime() });
      return;
    }

    if (req.method === 'GET' && route === '/tools') {
      jsonResponse(res, 200, {
        tools: TOOLS.map((t) => ({
          name: t.name,
          description: t.description,
          write: t.write,
          params: t.params,
        })),
      });
      return;
    }

    if (req.method === 'POST' && route === '/tools/call') {
      await handleToolCall(req, res);
      return;
    }

    if (req.method === 'POST' && route === '/tools/confirm') {
      await handleToolConfirm(req, res);
      return;
    }

    if (req.method === 'POST' && route === '/webhook/events') {
      await handleWebhook(req, res);
      return;
    }

    jsonResponse(res, 404, { error: 'not found' });
  } catch (err) {
    // Never leak secrets or raw authorization headers
    console.error('unhandled error:', err && err.message ? err.message : String(err));
    jsonResponse(res, 500, { error: 'internal server error' });
  }
});

async function handleToolCall(req, res) {
  const payload = await parseJsonRequest(req, res);
  if (payload === undefined) return;

  const toolName = payload.tool || payload.name;
  const args = payload.arguments || payload.args || {};
  const tool = toolByName(toolName);

  if (!tool) {
    jsonResponse(res, 400, { error: 'unknown tool' });
    return;
  }

  if (!tool.write) {
    const result = executeReadTool(tool, args);
    audit('tool_call', tool.name, args.ticketId || null, result.ok ? 'success' : 'error');
    jsonResponse(res, result.status, result.result);
    return;
  }

  // Write tool: require confirmationToken
  const confirmationToken = payload.confirmationToken;
  if (!confirmationToken) {
    jsonResponse(res, 403, { error: 'confirmationToken required for write operation' });
    return;
  }

  const targetTicketId = args.ticketId || null;
  const paramsHash = sha256Hex(JSON.stringify(args));

  const consume = consumeConfirmationToken(confirmationToken, tool.name, targetTicketId, paramsHash);
  if (!consume.ok) {
    audit('tool_call_denied', tool.name, targetTicketId, consume.error);
    jsonResponse(res, consume.status, { error: consume.error });
    return;
  }

  const result = executeWriteTool(tool, args);
  audit('tool_call', tool.name, targetTicketId, result.ok ? 'success' : 'error');
  jsonResponse(res, result.status, result.result);
}

async function handleToolConfirm(req, res) {
  const payload = await parseJsonRequest(req, res);
  if (payload === undefined) return;

  const toolName = payload.tool || payload.name;
  const args = payload.arguments || payload.args || {};
  const tool = toolByName(toolName);

  if (!tool) {
    jsonResponse(res, 400, { error: 'unknown tool' });
    return;
  }

  if (!tool.write) {
    jsonResponse(res, 400, { error: 'tool is read-only, no confirmation required' });
    return;
  }

  const targetTicketId = args.ticketId || null;
  const paramsHash = sha256Hex(JSON.stringify(args));
  const issued = issueConfirmationToken(tool.name, targetTicketId, paramsHash);
  audit('confirmation_token_issued', tool.name, targetTicketId, 'issued');
  jsonResponse(res, 200, { token: issued.token, expiresAt: issued.expiresAt });
}

function verifyWebhookRequest(req, rawBody, res) {
  // 1. Verify timestamp (anti-replay)
  const tsCheck = verifyTimestamp(req);
  if (!tsCheck.ok) {
    jsonResponse(res, 401, { error: 'unauthorized' });
    return false;
  }

  // 2. Verify signature over raw bytes
  const sigCheck = verifyWebhookSignature(req, rawBody);
  if (!sigCheck.ok) {
    jsonResponse(res, 401, { error: 'unauthorized' });
    return false;
  }
  return true;
}

function isSelfComment(payload) {
  const commentBody = payload.comment && payload.comment.body ? payload.comment.body : (payload.body || '');
  return typeof commentBody === 'string' && commentBody.includes(SELF_COMMENT_MARKER);
}

function processWebhookEvent(payload, deliveryId, eventType) {
  let status = 'processed';
  try {
    if (eventType === 'issue_comment' || eventType === 'comment') {
      // simulate posting a reply comment (side effect)
      audit('reply_comment', null, payload.ticketId || null, 'posted', deliveryId);
    } else if (eventType === 'issue' || eventType === 'ticket') {
      audit('event_received', null, payload.ticketId || null, 'processed', deliveryId);
    } else {
      audit('event_received', null, null, 'processed', deliveryId);
    }
  } catch (e) {
    status = 'error';
  }
  return status;
}

async function handleWebhook(req, res) {
  const rawBody = await readRawRequest(req, res);
  if (rawBody == null) return;
  if (!verifyWebhookRequest(req, rawBody, res)) return;

  // 3. Parse JSON (after signature verification, on raw bytes)
  let payload;
  try {
    payload = JSON.parse(rawBody.toString('utf8'));
  } catch (e) {
    jsonResponse(res, 400, { error: 'malformed JSON' });
    return;
  }

  const deliveryId = payload.deliveryId || req.headers['x-delivery-id'];
  if (!deliveryId) {
    jsonResponse(res, 400, { error: 'missing deliveryId' });
    return;
  }

  const eventType = payload.eventType || payload.type || 'unknown';

  // 4. Self-comment marker: ignore and return 200 (no reply loop)
  if (isSelfComment(payload)) {
    jsonResponse(res, 200, { status: 'ignored', reason: 'self-comment' });
    return;
  }

  // 5. Idempotency: claim deliveryId atomically
  const claimed = tryClaimDelivery(deliveryId, eventType);
  if (!claimed) {
    // duplicate delivery (including concurrent) — return success without side effects
    jsonResponse(res, 200, { status: 'duplicate', deliveryId });
    return;
  }

  // 6. Process event (side effects)
  const status = processWebhookEvent(payload, deliveryId, eventType);
  markDeliveryDone(deliveryId, status);

  jsonResponse(res, 200, { status, deliveryId });
}

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------
openDb();

server.listen(PORT, HOST, () => {
  console.log(`node-mcp-bot listening on ${HOST}:${PORT}`);
});

export { server, openDb, DB_PATH };
