import test from 'node:test';
import assert from 'node:assert/strict';
import { suggestQuestionOptions } from '../public/planning-issue.js';

test('suggestQuestionOptions extracts parenthesized enum choices from Chinese questions', () => {
  const options = suggestQuestionOptions('工单的优先级具体可取值（如高、中、低等）如何定义？');
  assert.ok(options.length >= 3);
  assert.equal(options[0].recommended, true);
  assert.match(options[0].label, /高、中、低/u);
});

test('suggestQuestionOptions generates direct yes/no options for feature & permission questions', () => {
  const mail = suggestQuestionOptions('首版是否需要邮件通知功能？');
  assert.equal(mail[0].recommended, true);
  assert.match(mail[0].label, /暂不需要/u);
  assert.match(mail[1].label, /需要/u);

  const collab = suggestQuestionOptions('首版是否允许项目包含外部协作者？');
  assert.equal(collab[0].recommended, true);
  assert.match(collab[0].label, /暂不允许/u);
  assert.match(collab[1].label, /允许/u);
});

test('suggestQuestionOptions preserves explicit model-supplied options when provided', () => {
  const explicit = suggestQuestionOptions('请选择存储方式', [
    { label: '本地 SQLite', value: '使用本地 SQLite 持久化', recommended: true },
    { label: '内存演示', value: '仅内存存储' },
  ]);
  assert.equal(explicit.length, 2);
  assert.equal(explicit[0].label, '本地 SQLite');
  assert.equal(explicit[0].recommended, true);
});

test('suggestQuestionOptions splits either-or parenthetical and 还是 questions into separate choices', () => {
  const cookie = suggestQuestionOptions('会话Cookie的有效期如何设定（例如关闭浏览器即失效，或固定7天）？');
  assert.equal(cookie[0].recommended, true);
  assert.equal(cookie[0].label, '关闭浏览器即失效');
  assert.equal(cookie[1].label, '固定7天');

  const reg = suggestQuestionOptions('是否需要提供注册新账号功能，还是首版仅使用2个内置演示账号？');
  assert.equal(reg[0].recommended, true);
  assert.match(reg[0].label, /首版仅使用2个内置演示账号/u);
  assert.match(reg[1].label, /提供注册新账号功能/u);
});
