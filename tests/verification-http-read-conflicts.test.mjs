import assert from 'node:assert/strict';
import test from 'node:test';
import { httpCollectionReadConflict } from '../lib/verification-http-read-conflicts.mjs';

const contract = { routes: [
  { method: 'GET', path: '/api/items', request: '无请求参数，返回全部条目', response: '条目数组' },
  { method: 'GET', path: '/api/items/search', request: '可选关键词和筛选条件', response: '匹配的条目数组' },
] };
const read = (id, path, count, session = 'tester') => ({ id, type: 'request', request: {
  method: 'GET', path, session, assertions: [{ op: 'status', value: 200 }, { op: 'jsonLength', path: '$', value: count }],
} });
const remaining = read('list-after-delete', '/api/items', 1);
const searchTwo = read('search-before-delete', '/api/items/search?keyword=a', 2);

test('a filtered read cannot expect more records than the approved complete collection in the same state', () => {
  assert.match(httpCollectionReadConflict([remaining, searchTwo], contract), /search-before-delete.*list-after-delete.*没有写入/u);
  assert.match(httpCollectionReadConflict([remaining, read('same-list', '/api/items', 2)], contract), /同一完整列表/u);
  assert.equal(httpCollectionReadConflict([remaining, read('search-one', '/api/items/search', 1)], contract), null);
});

test('separate scenarios, intervening writes and unrelated approved routes do not create a conflict', () => {
  assert.equal(httpCollectionReadConflict([remaining, { type: 'request', request: { method: 'POST' } }, searchTwo], contract), null);
  assert.equal(httpCollectionReadConflict([remaining, { type: 'restart' }, searchTwo], contract), null);
  assert.equal(httpCollectionReadConflict([remaining, read('other-session', '/api/items/search', 2, 'another')], contract), null);
  assert.equal(httpCollectionReadConflict([remaining, searchTwo], { routes: contract.routes.slice(0, 1) }), null);
});
