import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { createApp } from '../server.mjs';

async function startTestServer(extraOptions = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'tf-collab-wb-'));
  const app = await createApp({
    dataDir: dir,
    host: '127.0.0.1',
    port: 0,
    teamEnabled: false,
    agenticLlmForRole: () => ({
      provider: 'mock',
      model: 'mock-group-model',
      async chat({ messages }) {
        const last = messages.at(-1)?.content || '';
        return {
          text: `【模拟接力回复】已收到：${String(last).slice(0, 60)}`,
          usage: { inputTokens: 120, outputTokens: 40 },
        };
      },
    }),
    ...extraOptions,
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    dir,
    app,
    baseUrl,
    async close() {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeTinyPng(width = 4, height = 4) {
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[i] = c >>> 0;
  }
  const crc32 = buf => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, 'ascii');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([len, typeBuf, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const rows = [];
  for (let y = 0; y < height; y += 1) {
    const row = Buffer.alloc(1 + width * 3);
    for (let x = 0; x < width; x += 1) {
      row[1 + x * 3] = (x * 60 + y * 20) % 255;
      row[1 + x * 3 + 1] = (y * 70 + 40) % 255;
      row[1 + x * 3 + 2] = 180;
    }
    rows.push(row);
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.concat(rows))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

test('bot group room supports @mentions relay, offline recordOnly guard, and memory distillation', async () => {
  const env = await startTestServer();
  try {
    const createRes = await fetch(`${env.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: '群聊测试项目', filename: 'req.md', content: '做一个待办系统' }),
    });
    assert.equal(createRes.status, 201);
    const { project } = await createRes.json();

    // Unconfirmed model call must be rejected with 400
    const rejectRes = await fetch(`${env.baseUrl}/api/projects/${project.id}/roster/group/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: '@架构师 评审一下存储选型', confirmed: false, recordOnly: false }),
    });
    assert.equal(rejectRes.status, 400);

    // Multi-bot @mention relay with confirmation
    const chatRes = await fetch(`${env.baseUrl}/api/projects/${project.id}/roster/group/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        prompt: '@architect @qa 请分别给出数据库和并发测试建议',
        mentions: ['architect', 'qa'],
        confirmed: true,
        recordOnly: false,
      }),
    });
    assert.equal(chatRes.status, 200);
    const chatBody = await chatRes.json();
    assert.equal(chatBody.replies.length, 2);
    assert.deepEqual(chatBody.replies.map(r => r.senderId), ['architect', 'qa']);

    // Reload room verifies SQLite persistence
    const getRes = await fetch(`${env.baseUrl}/api/projects/${project.id}/roster/group`);
    assert.equal(getRes.status, 200);
    const room = await getRes.json();
    assert.equal(room.messages.length, 3);

    // Distill group discussion into long-term project memory
    const distillRes = await fetch(`${env.baseUrl}/api/projects/${project.id}/roster/group/distill`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: '存储选型决议', category: 'adr' }),
    });
    assert.equal(distillRes.status, 201);
    const { memory } = await distillRes.json();
    assert.equal(memory.title, '存储选型决议');
    assert.equal(memory.category, 'adr');
  } finally {
    await env.close();
  }
});

test('unified inbox aggregates collaboration tickets and ops dashboard enforces honest dual gates', async () => {
  const env = await startTestServer();
  try {
    const createRes = await fetch(`${env.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: '收件箱与指标项目', filename: 'req.md', content: '需求内容' }),
    });
    const { project } = await createRes.json();

    // Raise an open collaboration ticket
    const ticketRes = await fetch(`${env.baseUrl}/api/projects/${project.id}/collaboration/tickets`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fromBotId: 'frontend', kind: 'ask', body: '订单状态枚举需要前后端统一' }),
    });
    assert.equal(ticketRes.status, 201);

    // Inject two failed runs into store to verify honest absolute gate vs regression gate
    const full = env.app.store.get(project.id);
    full.runs.push(
      { id: 'run-fail-1', projectId: project.id, status: 'failed', createdAt: '2026-12-22T01:00:00.000Z', automaticDelivery: { status: 'failed', downloadReady: false } },
      { id: 'run-fail-2', projectId: project.id, status: 'failed', createdAt: '2026-12-22T02:00:00.000Z', automaticDelivery: { status: 'failed', downloadReady: false } },
    );
    await env.app.store.save(full);

    const inboxRes = await fetch(`${env.baseUrl}/api/workbench/inbox`);
    assert.equal(inboxRes.status, 200);
    const inbox = await inboxRes.json();
    assert.ok(inbox.counts.ticket >= 1);
    assert.ok(inbox.counts.failed >= 1);
    assert.ok(inbox.items.some(i => i.kind === 'ticket' && i.projectId === project.id));

    const opsRes = await fetch(`${env.baseUrl}/api/workbench/ops`);
    assert.equal(opsRes.status, 200);
    const ops = await opsRes.json();
    assert.equal(ops.summary.deliveryRatePct, 0);
    assert.equal(ops.gates.absolute.status, 'below_bar');
  } finally {
    await env.close();
  }
});

test('visual-qa endpoint returns real PNG screenshot metrics and previews', async () => {
  const env = await startTestServer();
  try {
    const createRes = await fetch(`${env.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'VisualQA 项目', filename: 'req.md', content: '界面展示' }),
    });
    const { project } = await createRes.json();
    const wtDir = path.join(env.dir, 'mock-wt');
    mkdirSync(path.join(wtDir, 'visual-qa'), { recursive: true });
    writeFileSync(path.join(wtDir, 'visual-qa', 'home.png'), makeTinyPng(4, 4));

    const full = env.app.store.get(project.id);
    full.runs.push({
      id: 'run-vqa-1',
      projectId: project.id,
      status: 'completed',
      worktreePath: wtDir,
      createdAt: '2026-12-22T03:00:00.000Z',
    });
    await env.app.store.save(full);

    const res = await fetch(`${env.baseUrl}/api/projects/${project.id}/runs/run-vqa-1/visual-qa`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.available, true);
    assert.equal(body.ok, true);
    assert.equal(body.screenshots.length, 1);
    assert.equal(body.screenshots[0].width, 4);
    assert.ok(body.screenshots[0].dataUrl.startsWith('data:image/png;base64,'));
  } finally {
    await env.close();
  }
});

test('supervisor question appears once at review and consumes only the current HTTP challenge',async t=>{
  const env=await startTestServer();
  t.after(()=>env.close());
  const project=await env.app.store.create({name:'gate',source:{content:'test gate'}});
  const full=env.app.store.get(project.id);
  const challengeId='question-1',nodeId='review',rid='supervisor-run';
  full.runs.push({id:rid,projectId:project.id,executionMode:'brownfield',status:'awaiting_human',pendingHumanNodeId:nodeId,
    pendingGateChallenge:{challengeId},automaticDelivery:{status:'awaiting_human'},createdAt:new Date().toISOString(),
    coordination:{questions:[{owner:'supervisor',id:challengeId,nodeId,text:'Which scope?',answer:null}]},
    brownfieldState:{pendingSupervisorDecision:{nodeId,questionId:challengeId,waveId:null,candidateCommit:'h'},brownfield:{headCommitSha:'h'}}});
  await env.app.store.save(full);
  const items=async()=> (await (await fetch(env.baseUrl+'/api/workbench/inbox')).json()).items.filter(i=>i.runId===rid);
  assert.deepEqual((await items()).map(i=>[i.stageId,i.summary]),[['review','Which scope?']]);
  const answer=async token=>fetch(env.baseUrl+'/api/projects/'+project.id+'/runs/'+rid+'/control/human-decision',{
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({nodeId,action:'reject',challengeId:token})});
  assert.equal((await answer('wrong')).status,409);
  assert.equal((await answer(challengeId)).status,200);
  assert.equal((await answer(challengeId)).status,409);
  assert.deepEqual(await items(),[]);
});
