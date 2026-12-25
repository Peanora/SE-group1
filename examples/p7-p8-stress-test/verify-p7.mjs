import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
// 默认复验本目录整理的 P7 交付源码；P7_SRC 或第一个参数可指向 ZIP 解压出的 src/index.mjs。
const target = process.env.P7_SRC || process.argv[2] || path.join(ROOT, 'p7/src/index.mjs');
const {
  calculatePrice, createOrderSnapshot, calculatePartialRefund,
  StructuredError, ErrorCodes,
} = await import(pathToFileURL(path.resolve(target)).href);

const results = [];
const check = (name, fn) => {
  try { fn(); results.push(['PASS', name, '']); }
  catch (e) { results.push(['FAIL', name, e instanceof Error ? e.message : String(e)]); }
};
let seed = 20261225;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
const pick = (n) => Math.floor(rnd() * n);

check('1 折后门槛防作弊：单品直降后 8000 分不得凑满 10000 分门槛', () => {
  const r = calculatePrice({
    cartItems: [{ skuId: 'A', unitPrice: 10000, quantity: 1, category: 'c', brand: 'b' }],
    userLevel: 'normal',
    selectedCoupons: [{ couponId: 'C100', type: 'threshold', threshold: 10000, discountAmount: 2000 }],
    promotions: [{ kind: 'itemDiscount', skuId: 'A', discountAmount: 2000 }],
    shippingFee: 0,
  });
  assert.equal(r.finalPayable, 8000);
  assert.ok(!r.discountTrace.some(t => t.stage === 'coupon'));
});

check('2 随机 1000 组尾差守恒与非负实付', () => {
  for (let k = 0; k < 1000; k += 1) {
    const n = 1 + pick(5);
    const cartItems = Array.from({ length: n }, (_, i) => ({
      skuId: `S${i}`, unitPrice: 1 + pick(20000), quantity: 1 + pick(9),
      category: `c${i % 3}`, brand: `b${i % 2}`,
    }));
    const r = calculatePrice({
      cartItems,
      userLevel: 'gold',
      selectedCoupons: rnd() > 0.5
        ? [{ couponId: 'CX', type: 'discount', threshold: 0, discountRate: 8000 + pick(1500) }]
        : [],
      promotions: [
        { kind: 'itemDiscount', skuId: 'S0', discountAmount: pick(500) },
        { kind: 'tieredReduction', tiers: [{ threshold: 1000, discountAmount: 100 + pick(900) }] },
        { kind: 'memberDiscount', level: 'gold', discountRate: 8500 + pick(1000) },
      ],
      shippingFee: pick(500),
    });
    const sum = r.itemAllocations.reduce((s, a) => s + a.payable, 0);
    assert.ok(Number.isInteger(r.finalPayable), `第 ${k} 组总价非整数`);
    assert.equal(sum + r.shippingFee, r.finalPayable, `第 ${k} 组分摊不守恒`);
    for (const a of r.itemAllocations) {
      assert.ok(Number.isInteger(a.payable), `第 ${k} 组行实付非整数`);
      assert.ok(a.payable >= 0, `第 ${k} 组行实付为负`);
    }
  }
});

check('3 互斥默认报错 + autoPickBest 同价 100 次完全一致', () => {
  const coupons = [
    { couponId: 'C1', type: 'threshold', threshold: 0, discountAmount: 1000, mutexGroup: 'g1' },
    { couponId: 'C2', type: 'threshold', threshold: 0, discountAmount: 1000, mutexGroup: 'g1' },
  ];
  const base = {
    cartItems: [{ skuId: 'A', unitPrice: 10000, quantity: 1, category: 'c', brand: 'b' }],
    userLevel: 'normal', selectedCoupons: coupons, shippingFee: 0,
  };
  assert.throws(() => calculatePrice(base),
    e => e instanceof StructuredError && e.code === ErrorCodes.MUTEX_CONFLICT);
  const first = JSON.stringify(calculatePrice({ ...base, autoPickBest: true }));
  for (let i = 0; i < 100; i += 1) {
    assert.equal(JSON.stringify(calculatePrice({ ...base, autoPickBest: true })), first);
  }
});

check('4 三件商品分三次退尽 + 第 4 次报错 + 只读快照', () => {
  const input = {
    cartItems: [{ skuId: 'A', unitPrice: 1234, quantity: 3, category: 'c', brand: 'b' }],
    userLevel: 'normal', selectedCoupons: [], shippingFee: 200,
  };
  const snapshot = createOrderSnapshot(input);
  const paid = snapshot.result.finalPayable;
  let state;
  let total = 0;
  for (let i = 0; i < 3; i += 1) {
    const r = calculatePartialRefund(snapshot, [{ skuId: 'A', quantity: 1 }], state);
    state = { refundedBySku: r.refundedBySku, totalRefunded: r.totalRefunded };
    total += r.refundAmount;
  }
  assert.equal(total, paid - input.shippingFee);
  assert.throws(() => calculatePartialRefund(snapshot, [{ skuId: 'A', quantity: 1 }], state),
    e => e instanceof StructuredError);
  input.promotions = [{ kind: 'itemDiscount', skuId: 'A', discountAmount: 999 }];
  input.cartItems[0].unitPrice = 1;
  const after = calculatePartialRefund(snapshot, [{ skuId: 'A', quantity: 1 }]);
  assert.equal(after.refundAmount, (paid - input.shippingFee) / 3 | 0, '快照应不受外部活动配置改动影响');
});

check('5 深层冻结入参不抛 TypeError 且不修改入参', () => {
  const deepFreeze = o => { for (const v of Object.values(o)) if (v && typeof v === 'object') deepFreeze(v); return Object.freeze(o); };
  const input = deepFreeze({
    cartItems: [{ skuId: 'A', unitPrice: 3333, quantity: 2, category: 'c', brand: 'b' }],
    userLevel: 'gold',
    selectedCoupons: [{ couponId: 'C1', type: 'threshold', threshold: 0, discountAmount: 111 }],
    promotions: [{ kind: 'memberDiscount', level: 'gold', discountRate: 9000 }],
    shippingFee: 100,
  });
  const before = JSON.stringify(input);
  const r = calculatePrice(input);
  assert.ok(Number.isInteger(r.finalPayable));
  assert.equal(JSON.stringify(input), before);
});

check('6 非法输入抛结构化错误', () => {
  const base = { userLevel: 'normal', selectedCoupons: [], shippingFee: 0 };
  const bad = [
    { cartItems: [{ skuId: 'A', unitPrice: 100, quantity: -1, category: 'c', brand: 'b' }] },
    { cartItems: [{ skuId: 'A', unitPrice: 1.5, quantity: 1, category: 'c', brand: 'b' }] },
    { cartItems: [{ skuId: 'A', unitPrice: NaN, quantity: 1, category: 'c', brand: 'b' }] },
    { cartItems: [{ skuId: 'A', unitPrice: Infinity, quantity: 1, category: 'c', brand: 'b' }] },
    { cartItems: [] },
    { cartItems: [
      { skuId: 'A', unitPrice: 100, quantity: 1, category: 'c', brand: 'b' },
      { skuId: 'A', unitPrice: 100, quantity: 1, category: 'c', brand: 'b' },
    ] },
  ];
  for (const extra of bad) {
    assert.throws(() => calculatePrice({ ...base, ...extra }),
      e => e instanceof StructuredError);
  }
  assert.throws(() => calculatePrice({
    ...base,
    cartItems: [{ skuId: 'A', unitPrice: 100, quantity: 1, category: 'c', brand: 'b' }],
    selectedCoupons: [
      { couponId: 'C1', type: 'threshold', threshold: 0, discountAmount: 10, mutexGroup: 'g' },
      { couponId: 'C1', type: 'threshold', threshold: 0, discountAmount: 10, mutexGroup: 'g' },
    ],
  }), e => e instanceof StructuredError);
});

for (const [status, name, detail] of results) console.log(`${status} | ${name}${detail ? ' | ' + detail.slice(0, 240) : ''}`);
console.log(`TOTAL ${results.length} PASS ${results.filter(r => r[0] === 'PASS').length} FAIL ${results.filter(r => r[0] === 'FAIL').length}`);
