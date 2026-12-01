import assert from 'node:assert/strict';
import test from 'node:test';
import { numericHttpOwner } from '../lib/planned-http-owner.mjs';

function context() {
  const tasks = [
    { id: 'base', requirementIds: ['R1'], writePaths: ['src/app.mjs', 'src/http.mjs'], dependsOn: [] },
    { id: 'totals', requirementIds: ['R2'], writePaths: ['src/calculation.mjs'], dependsOn: ['base'] },
    { id: 'integration', requirementIds: ['R1', 'R2'], writePaths: ['README.md'], dependsOn: ['totals'] },
  ];
  return { tasks, integration: tasks[2], routes: [{ method: 'GET', path: '/report', requirementIds: ['R2'] }],
    definition: { steps: [{ id: 'read', type: 'request', requirementIds: ['R2'], request: { method: 'GET', path: '/report',
      assertions: [{ id: 'status', op: 'status', value: 200 }, { id: 'amount', op: 'jsonEquals', path: '$.amount', value: 0.5 }] } }] },
    checks: [{ id: 'status', passed: true, actual: 'HTTP 200' }, { id: 'amount', passed: false, actual: '响应未满足固定断言' }, { id: 'SYS_FINAL', passed: true }],
    files: [
      { path: 'src/app.mjs', content: "import {serve} from './calculation.mjs'; export function createApp(){ function handle({path}){ if(path==='/report') return serve(); } return {handle}; }" },
      { path: 'src/calculation.mjs', content: "import {json} from './http.mjs'; export function serve(){return json(200, compute());} function compute(){const amount=1/2;return {amount};}" },
      { path: 'src/http.mjs', content: 'export function json(status,payload){ return {status,body:JSON.stringify(payload)}; }' },
    ] };
}
test('numeric owner requires one executed numeric result, one route owner, and transparent response construction', () => {
  const ok = numericHttpOwner(context());
  assert.equal(ok.taskId, 'totals'); assert.equal(ok.file, 'src/calculation.mjs'); assert.equal(ok.line, 1);
  const rejected = [
    input => { input.checks[1].actual = '该断言未执行或前置步骤失败'; },
    input => { input.checks[0].actual = 'HTTP 400'; },
    input => { input.checks.push({id: 'artifact', passed: false}); },
    input => { input.routes.push({ ...input.routes[0] }); },
    input => { input.tasks[0].requirementIds.push('R2'); },
    input => { input.tasks[0].writePaths.push('src/calculation.mjs'); },
    input => { input.integration.writePaths.push('src/calculation.mjs'); },
    input => { input.files[2].content = input.files[2].content.replace('JSON.stringify(payload)', 'JSON.stringify({...payload, amount: 0})'); },
    input => { input.files[0].content = input.files[0].content.replace('return serve();', 'return other(); /* return serve() */'); },
    input => { input.files[0].content = input.files[0].content.replace("if(path==='/report')", "if(false) if(path==='/report')"); },
    input => { input.files[1].content = input.files[1].content.replace('return {amount}', 'return {amount: 0,...other}'); },
    input => { input.files[1].content += ' '.repeat(256 * 1024); },
  ];
  for (const modify of rejected) { const input = context(); modify(input); assert.equal(numericHttpOwner(input), null); }
});
