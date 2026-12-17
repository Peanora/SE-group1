import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runDeclarativeBrowserProbe } from '../lib/agentic/coder/browser-probe.mjs';
import { CODER_TOOLS } from '../lib/agentic/prompts/coder.mjs';

async function probe(t, viewport, cover) {
  const workspace = await mkdtemp(join(tmpdir(), 'tf-hit-test-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const html = [
    '<!doctype html><html><head><meta charset="utf-8"><style>',
    'body { margin:0 } button { width:180px; height:72px; border:0 }',
    'span { display:block; width:100%; height:100% }',
    '@media (max-width:420px) { #notice { position:fixed; inset:0; z-index:4 } }',
    '</style></head><body><button data-testid="reserve"><span>预约</span></button>',
    cover ? '<div id="notice">overlay</div>' : '',
    '<script>document.querySelector("button").onclick = e => e.currentTarget.textContent="done"</script></body></html>',
  ].join('');
  const startRuntime = async () => {
    const server = createServer((req, res) => {
      res.setHeader('Content-Type', 'text/html');
      res.end(html);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return {
      url: 'http://127.0.0.1:' + server.address().port,
      async stop() { await new Promise(resolve => server.close(resolve)); },
    };
  };
  return runDeclarativeBrowserProbe({
    workspace, viewport, startRuntime, steps: [
      { action: 'click', testId: 'reserve' },
      { action: 'assertText', testId: 'reserve', value: 'done' },
    ],
  });
}

test('a real narrow click failure identifies the blocking element without labeling a desktop click as mobile', async t => {
  const failed = await probe(t, 'mobile', true);
  assert.equal(failed.ok, false);
  assert.match(failed.error, /390px.*reserve.*notice/u);
  const hit = failed.steps[0].occlusion;
  assert.equal(hit.centerHitMatchesTarget, false);
  assert.equal(hit.hitRatio, 0);
  assert.equal(hit.totalSamplePoints, 81);
  const desktop = await probe(t, 'desktop', true);
  assert.equal(desktop.ok, true, desktop.error);
  assert.equal(desktop.steps[0].occlusion, undefined);
});

test('mobile hit testing recognizes nested content and is available as a development probe', async t => {
  const clean = await probe(t, 'mobile', false);
  assert.equal(clean.ok, true, clean.error);
  assert.equal(clean.steps[0].occlusion?.hitRatio, 1);
  assert.equal(clean.steps[1].value, 'done');
  const schema = CODER_TOOLS.find(t => t.function.name === 'probe_browser').function.parameters;
  assert.ok(schema.properties.viewport.enum.includes('mobile'));
});
