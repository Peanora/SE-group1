import { createHash } from 'node:crypto';
import { normalizeCrossModuleContract } from '../core/contracts.mjs';

/** @type {Array<[string, RegExp, string[]]>} */
const ENTITY_PATTERNS = [
  ['seats_remaining', /名额|席位|剩余座|余席|capacity|seats?/iu, ['名额非负，同一最后名额最多新增 1 条有效预约']],
  ['member_balance', /余额|余次|扣次|扣款|卡次|退款|充值|充卡|balance|credits?|quota/iu, ['仅成功方扣次，失败方零扣次，重复取消最多退款一次']],
  ['equipment_inventory', /器材|设备|库存|占用|借用|归还|equipment|inventory|stock/iu, ['同一时段同一器材不可重复借用占用']],
  ['booking_records', /预约|订课|订单|排课|reservations?|bookings?|schedules?/iu, ['写入后可独立回读，同库重启后保持一致']],
];

const list = raw => Array.isArray(raw) ? raw : [];
const entityName = raw => typeof raw === 'string' ? raw.trim().toLowerCase() : '';

export function detectSharedEntitiesFromCorpus(corpus) {
  // Recognizing a noun is not approval of its update protocol.
  return ENTITY_PATTERNS.filter(([, pattern]) => pattern.test(corpus))
    .map(([name, , invariants]) => ({ name, frozen: false, invariants: [...invariants] }));
}

export function taskEntityNames(task) {
  const raw = [...list(task?.sharedEntities), ...list(task?.entities)];
  const declared = raw.map(entry => entityName(entry?.name ?? entry)).filter(Boolean);
  if (declared.length) return [...new Set(declared)];
  const text = [task?.title, task?.description, ...list(task?.outputs)].filter(Boolean).join(' ');
  if (/只读|仅读|read[ -]?only/iu.test(text)) return [];
  if (!/新增|创建|写入|取消|删除|扣次|充卡|充值|排课|发放|退款|退课|更新|分配|修改|占用|归还|扣减|抢占|并发|(?:(?:create|update|charge|refund|mutate|reserve)\b)/iu.test(text)) return [];
  return detectSharedEntitiesFromCorpus(text).map(e => e.name);
}

function contractHash(contract) {
  const normalized = normalizeCrossModuleContract(contract);
  return createHash('sha256').update(JSON.stringify({ ...normalized, contractHash: null })).digest('hex');
}

export function freezeCrossModuleSnapshot(payload) {
  const normalized = normalizeCrossModuleContract({ ...payload, frozen: true });
  return { ...normalized, contractHash: contractHash(normalized) };
}

export function validContractReceipt(contract) {
  return !contract?.contractHash || contractHash(contract) === contract.contractHash;
}
