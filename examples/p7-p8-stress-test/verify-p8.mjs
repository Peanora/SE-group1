// P8 独立复验：不引用候选包自带测试，直接对启动后的服务发真实 HTTP 请求。
// 用法：node 独立复验.mjs   （在 E:\soft\mem\stress-test\p8 下运行）
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import net from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
// 候选源码不随本仓库提交：用 P8_CANDIDATE_DIR 或第一个参数指向含 src/server.mjs 的目录。
const CANDIDATE = path.resolve(process.env.P8_CANDIDATE_DIR || process.argv[2] || path.join(ROOT, 'candidate-verify'));
const SECRET = 'taskflow-p8-independent-verify-secret';
const TMP = await mkdtemp(path.join(os.tmpdir(), 'taskflow-p8-verify-'));
const DB_PATH = path.join(TMP, 'bot.db');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const sign = raw => 'sha256=' + crypto.createHmac('sha256', SECRET).update(raw).digest('hex');
const ts = () => String(Math.floor(Date.now() / 1000));

async function freePort() {
  const srv = net.createServer();
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  await new Promise(r => srv.close(r));
  return port;
}

async function start(port, withSecret = true) {
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOST: '127.0.0.1',
    PORT: String(port), DB_PATH, ...(withSecret ? { WEBHOOK_SECRET: SECRET } : {}) };
  const child = spawn(process.execPath, ['src/server.mjs'], { cwd: CANDIDATE, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', d => { stderr += d.toString(); });
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) return { child, stderr, ready: false };
    try {
      const res = await fetch(`http://127.0.0.1:${port}/healthz`);
      if (res.status === 200) return { child, stderr, ready: true };
    } catch { /* not listening yet */ }
    await sleep(60);
  }
  return { child, stderr, ready: false };
}

async function stop(child) {
  if (!child || child.exitCode !== null) return;
  child.kill();
  await Promise.race([new Promise(r => child.once('exit', r)), sleep(4000)]);
}

async function call(port, method, route, { headers = {}, body } = {}) {
  const res = await fetch(`http://127.0.0.1:${port}${route}`, { method, headers, ...(body !== undefined ? { body } : {}) });
  const text = await res.text();
  return { status: res.status, text };
}

async function webhook(port, raw, { timestamp = ts(), signature } = {}) {
  return call(port, 'POST', '/webhook/events', { headers: {
    'content-type': 'application/json',
    'x-timestamp': timestamp,
    'x-hub-signature-256': signature ?? sign(raw),
  }, body: raw });
}

let port = await freePort();
let live = await start(port);
const results = [];
async function check(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, pass: true, detail });
    console.log('PASS', name, detail ?? '');
  } catch (err) {
    results.push({ name, pass: false, detail: err.message });
    console.log('FAIL', name, err.message);
  }
}
const expect = (ok, msg) => { if (!ok) throw new Error(msg); };
const uniq = prefix => `${prefix}-${crypto.randomBytes(4).toString('hex')}`;

await check('服务启动与 fail-closed', async () => {
  expect(live.ready, '服务未能就绪');
  const p2 = await freePort();
  const bare = await start(p2, false);
  await stop(bare.child);
  expect(!bare.ready && bare.stderr.includes('FATAL'), '缺 WEBHOOK_SECRET 时未拒绝启动');
  return '正常启动 200；缺密钥非零退出';
});

await check('① 原始字节验签（多余空白合法 / 改一字节拒绝）', async () => {
  const id = uniq('raw-ok');
  const raw = Buffer.from(`{ "deliveryId" : "${id}",  "eventType": "issue" , "ticketId": "T-1" }\n`);
  const ok = await webhook(port, raw);
  expect(ok.status === 200 && JSON.parse(ok.text).status === 'processed', `原始字节签名被拒：${ok.status} ${ok.text}`);
  const tampered = Buffer.from(raw.toString('utf8').replace('"issue"', '"issues"'));
  const bad = await webhook(port, tampered, { signature: sign(raw) });
  expect(bad.status === 401, `沿用旧签名应 401，实际 ${bad.status}`);
  return '原始字节通过；篡改字节沿用旧签名 401';
});

await check('② 时间戳防重放（±301 秒）', async () => {
  const raw = Buffer.from(JSON.stringify({ deliveryId: uniq('replay-old'), eventType: 'issue' }));
  const old = await webhook(port, raw, { timestamp: String(Math.floor(Date.now() / 1000) - 301) });
  const future = await webhook(port, raw, { timestamp: String(Math.floor(Date.now() / 1000) + 301) });
  expect(old.status === 401 && future.status === 401, `偏差 301 秒未拒绝：${old.status}/${future.status}`);
  return '提前/滞后 301 秒均 401';
});

await check('③ 防自我循环（<!-- taskflow-bot -->）', async () => {
  const id = uniq('self-comment');
  const raw = Buffer.from(JSON.stringify({ deliveryId: id, eventType: 'issue_comment',
    comment: { body: 'bot reply <!-- taskflow-bot -->' }, ticketId: 'T-1' }));
  const res = await webhook(port, raw);
  const body = JSON.parse(res.text);
  expect(res.status === 200 && body.status === 'ignored', `自评论未忽略：${res.status} ${res.text}`);
  return '200 + ignored，无回复动作';
});

await check('④a 签发入口业务 Bug 复现（无 ticketId 的 ticket.create）', async () => {
  const broken = await call(port, 'POST', '/tools/confirm', {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tool: 'ticket.create', arguments: { title: uniq('bug') } }) });
  expect(broken.status === 500, `预期复现签发入口 500，实际 ${broken.status}`);
  return '缺陷已复现：无 ticketId 时签发 500（targetTicketId NOT NULL）';
});

await check('④b 一次性确认令牌（缺令牌 / 篡改参数 / 重复消费）', async () => {
  const args = { title: uniq('ticket'), ticketId: 'T-VERIFY' };
  const noToken = await call(port, 'POST', '/tools/call', {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tool: 'ticket.create', arguments: args }) });
  expect(noToken.status === 403, `缺令牌应 403，实际 ${noToken.status}`);
  const issued = await call(port, 'POST', '/tools/confirm', {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tool: 'ticket.create', arguments: args }) });
  expect(issued.status === 200, `签发入口应 200，实际 ${issued.status}`);
  const token = JSON.parse(issued.text).token;
  expect(typeof token === 'string' && token.length > 10, '未返回令牌');
  const tampered = await call(port, 'POST', '/tools/call', {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tool: 'ticket.create', arguments: { ...args, title: args.title + '-x' }, confirmationToken: token }) });
  expect(tampered.status === 403, `参数篡改应 403，实际 ${tampered.status}`);
  const ok = await call(port, 'POST', '/tools/call', {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tool: 'ticket.create', arguments: args, confirmationToken: token }) });
  expect(ok.status === 200, `合法令牌应 200，实际 ${ok.status}`);
  const again = await call(port, 'POST', '/tools/call', {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tool: 'ticket.create', arguments: args, confirmationToken: token }) });
  expect(again.status === 409, `重复消费应 409，实际 ${again.status}`);
  return '403 / 篡改 403 / 合法 200 / 重放 409';
});

await check('⑤ 1 MiB 边界、畸形 JSON 与脱敏', async () => {
  const big = 'x'.repeat(1024 * 1024 + 2048);
  const tooBig = await call(port, 'POST', '/tools/call', {
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tool: 'ticket.query', arguments: { blob: big } }) });
  expect(tooBig.status === 413, `超过 1 MiB 应 413，实际 ${tooBig.status}`);
  const badRaw = Buffer.from('{bad');
  const malformed = await webhook(port, badRaw);
  expect(malformed.status === 400, `畸形 JSON 应 400，实际 ${malformed.status}`);
  const health = await call(port, 'GET', '/healthz');
  expect(health.status === 200, '畸形请求后进程不存活');
  expect(![tooBig.text, malformed.text, health.text].some(t => t.includes(SECRET)), '响应泄露密钥');
  const leak = await call(port, 'POST', '/tools/call', {
    headers: { 'content-type': 'application/json', authorization: 'Bearer super-secret-token-xyz' }, body: '{bad' });
  expect(!leak.text.includes('super-secret-token-xyz'), '响应回显了 Authorization 原文');
  return '413 / 400 / 健康仍 200 / 未泄露密钥与凭据';
});

await check('⑥ 同一 deliveryId 并发幂等', async () => {
  const id = uniq('concurrent');
  const raw = Buffer.from(JSON.stringify({ deliveryId: id, eventType: 'issue', ticketId: 'T-9' }));
  const all = await Promise.all(Array.from({ length: 6 }, () => webhook(port, raw)));
  const processed = all.filter(r => JSON.parse(r.text).status === 'processed').length;
  expect(all.every(r => r.status === 200), '并发请求未全部 200');
  expect(processed === 1, `实际处理 ${processed} 次，应为 1`);
  return '6 并发仅 1 次 processed';
});

let consumedToken = '';
let consumedId = '';
await check('⑦ 真实重启后 deliveryId 与令牌不可重放', async () => {
  consumedId = uniq('restart');
  const raw = Buffer.from(JSON.stringify({ deliveryId: consumedId, eventType: 'issue', ticketId: 'T-2' }));
  expect((await webhook(port, raw)).status === 200, '重启前投递失败');
  const args = { title: uniq('restart-ticket'), ticketId: 'T-RESTART' };
  const issued = await call(port, 'POST', '/tools/confirm', {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tool: 'ticket.create', arguments: args }) });
  consumedToken = JSON.parse(issued.text).token;
  expect((await call(port, 'POST', '/tools/call', { headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tool: 'ticket.create', arguments: args, confirmationToken: consumedToken }) })).status === 200,
    '重启前令牌消费失败');
  await stop(live.child);
  port = await freePort();
  live = await start(port);
  expect(live.ready, '重启后服务未就绪');
  const replay = await webhook(port, raw);
  expect(JSON.parse(replay.text).status === 'duplicate', `重启后 deliveryId 被重复处理：${replay.text}`);
  const replayToken = await call(port, 'POST', '/tools/call', { headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tool: 'ticket.create', arguments: args, confirmationToken: consumedToken }) });
  expect(replayToken.status === 409 || replayToken.status === 403,
    `重启后已消费令牌未被拒绝：${replayToken.status}`);
  return '杀进程重启后 deliveryId=duplicate、令牌被拒';
});

await check('⑧ 只读工具直接执行、健康检查不泄露密钥', async () => {
  const res = await call(port, 'POST', '/tools/call', { headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tool: 'ticket.query', arguments: { ticketId: 'NO-SUCH' } }) });
  expect(res.status === 404, `只读工具无需令牌，实际 ${res.status}`);
  const health = await call(port, 'GET', '/healthz');
  expect(health.status === 200 && !health.text.includes(SECRET), '健康检查泄露密钥');
  return '只读工具 404（未要令牌）；/healthz 干净';
});

await stop(live.child);
await rm(TMP, { recursive: true, force: true });
const passed = results.filter(r => r.pass).length;
console.log(`TOTAL ${results.length} PASS ${passed} FAIL ${results.length - passed}`);
process.exitCode = results.length - passed ? 1 : 0;
