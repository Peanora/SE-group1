import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  calculatePrice,
  createOrderSnapshot,
  calculatePartialRefund,
  StructuredError,
  ErrorCodes,
} from '../src/index.mjs';

// ---------------------------------------------------------------------------
// 辅助
// ---------------------------------------------------------------------------

function deepClone(x) {
  return JSON.parse(JSON.stringify(x));
}

// ---------------------------------------------------------------------------
// REQ-001 / NFR-001：整数分金额与纯函数边界
// ---------------------------------------------------------------------------

test('基础计价：无任何优惠时应付 = 商品小计 + 运费', () => {
  const input = {
    cartItems: [
      { skuId: 'A', unitPrice: 1000, quantity: 2, category: 'c1', brand: 'b1' },
      { skuId: 'B', unitPrice: 500, quantity: 1, category: 'c2', brand: 'b2' },
    ],
    userLevel: 'normal',
    selectedCoupons: [],
    shippingFee: 300,
  };
  const r = calculatePrice(input);
  assert.equal(r.finalPayable, 1000 * 2 + 500 + 300);
  assert.equal(r.shippingFee, 300);
  assert.equal(r.itemAllocations.length, 2);
  assert.ok(Array.isArray(r.discountTrace));
  // 所有金额均为整数
  assert.ok(Number.isInteger(r.finalPayable));
  for (const a of r.itemAllocations) {
    assert.ok(Number.isInteger(a.payable));
    assert.ok(Number.isInteger(a.allocatedDiscount));
  }
});

test('所有金额输出均为整数分（含折扣比例与分摊尾差）', () => {
  const input = {
    cartItems: [
      { skuId: 'A', unitPrice: 333, quantity: 3, category: 'c1', brand: 'b1' },
      { skuId: 'B', unitPrice: 777, quantity: 2, category: 'c2', brand: 'b2' },
    ],
    userLevel: 'gold',
    selectedCoupons: [{ couponId: 'C1', type: 'discount', threshold: 0, discountRate: 8500 }],
    promotions: [
      { kind: 'memberDiscount', level: 'gold', discountRate: 9000 },
    ],
    shippingFee: 0,
  };
  const r = calculatePrice(input);
  assert.ok(Number.isInteger(r.finalPayable));
  for (const a of r.itemAllocations) {
    assert.ok(Number.isInteger(a.payable));
  }
  // 分摊之和 + 运费 == 总应付
  const sum = r.itemAllocations.reduce((s, a) => s + a.payable, 0);
  assert.equal(sum + r.shippingFee, r.finalPayable);
});

// ---------------------------------------------------------------------------
// REQ-002：四类规则确定优先级叠加
// ---------------------------------------------------------------------------

test('单品直降 -> 满减 -> 优惠券 -> 会员折 顺序叠加', () => {
  const input = {
    cartItems: [
      { skuId: 'A', unitPrice: 10000, quantity: 1, category: 'c1', brand: 'b1' },
    ],
    userLevel: 'gold',
    selectedCoupons: [
      { couponId: 'C1', type: 'threshold', threshold: 5000, discountAmount: 1000 },
    ],
    promotions: [
      { kind: 'itemDiscount', skuId: 'A', discountAmount: 2000 },
      { kind: 'tieredReduction', tiers: [{ threshold: 5000, discountAmount: 500 }] },
      { kind: 'memberDiscount', level: 'gold', discountRate: 9000 },
    ],
    shippingFee: 0,
  };
  const r = calculatePrice(input);
  // 单品直降：10000 -> 8000
  // 满减：8000 >= 5000 -> 减 500 -> 7500
  // 优惠券：7500 >= 5000 -> 减 1000 -> 6500
  // 会员折：6500 * 0.9 = 5850
  assert.equal(r.finalPayable, 5850);
  const stages = r.discountTrace.map((t) => t.stage);
  assert.deepEqual(stages, ['itemDiscount', 'tieredReduction', 'coupon', 'memberDiscount']);
});

test('阶梯满减取满足门槛的最大档位', () => {
  const input = {
    cartItems: [{ skuId: 'A', unitPrice: 10000, quantity: 1, category: 'c1', brand: 'b1' }],
    userLevel: 'normal',
    selectedCoupons: [],
    promotions: [
      {
        kind: 'tieredReduction',
        tiers: [
          { threshold: 5000, discountAmount: 500 },
          { threshold: 8000, discountAmount: 1200 },
        ],
      },
    ],
    shippingFee: 0,
  };
  const r = calculatePrice(input);
  assert.equal(r.finalPayable, 10000 - 1200);
});

test('每满封顶：每满 X 减 Y，封顶 max', () => {
  const input = {
    cartItems: [{ skuId: 'A', unitPrice: 1000, quantity: 10, category: 'c1', brand: 'b1' }],
    userLevel: 'normal',
    selectedCoupons: [],
    promotions: [
      { kind: 'tieredReduction', cap: { every: 3000, reduce: 500, max: 1200 } },
    ],
    shippingFee: 0,
  };
  const r = calculatePrice(input);
  // subtotal = 10000, 每满 3000 减 500 -> 3 次 = 1500, 封顶 1200
  assert.equal(r.finalPayable, 10000 - 1200);
});

// ---------------------------------------------------------------------------
// REQ-003：基于前一阶段折后小计的门槛判断，排除不参与商品
// ---------------------------------------------------------------------------

test('满减门槛基于单品直降后小计，而非原价', () => {
  const input = {
    cartItems: [{ skuId: 'A', unitPrice: 10000, quantity: 1, category: 'c1', brand: 'b1' }],
    userLevel: 'normal',
    selectedCoupons: [],
    promotions: [
      { kind: 'itemDiscount', skuId: 'A', discountAmount: 6000 }, // 10000 -> 4000
      { kind: 'tieredReduction', tiers: [{ threshold: 5000, discountAmount: 1000 }] },
    ],
    shippingFee: 0,
  };
  const r = calculatePrice(input);
  // 折后小计 4000 < 5000，满减不生效
  assert.equal(r.finalPayable, 4000);
  assert.ok(!r.discountTrace.some((t) => t.stage === 'tieredReduction'));
});

test('不参与活动的商品不计入满减门槛', () => {
  const input = {
    cartItems: [
      { skuId: 'A', unitPrice: 4000, quantity: 1, category: 'c1', brand: 'b1' },
      { skuId: 'B', unitPrice: 4000, quantity: 1, category: 'c2', brand: 'b2', participating: false },
    ],
    userLevel: 'normal',
    selectedCoupons: [],
    promotions: [
      { kind: 'tieredReduction', tiers: [{ threshold: 5000, discountAmount: 1000 }] },
    ],
    shippingFee: 0,
  };
  const r = calculatePrice(input);
  // 参与商品小计 4000 < 5000，满减不生效
  assert.equal(r.finalPayable, 8000);
  assert.ok(!r.discountTrace.some((t) => t.stage === 'tieredReduction'));
});

// ---------------------------------------------------------------------------
// REQ-004：互斥券冲突错误码与 autoPickBest 确定性择优
// ---------------------------------------------------------------------------

test('同互斥组多张券默认抛 MUTEX_CONFLICT', () => {
  const input = {
    cartItems: [{ skuId: 'A', unitPrice: 10000, quantity: 1, category: 'c1', brand: 'b1' }],
    userLevel: 'normal',
    selectedCoupons: [
      { couponId: 'C1', type: 'threshold', threshold: 0, discountAmount: 1000, mutexGroup: 'g1' },
      { couponId: 'C2', type: 'threshold', threshold: 0, discountAmount: 2000, mutexGroup: 'g1' },
    ],
    shippingFee: 0,
  };
  assert.throws(
    () => calculatePrice(input),
    (err) => err instanceof StructuredError && err.code === ErrorCodes.MUTEX_CONFLICT,
  );
});

test('autoPickBest 选择最优惠方案', () => {
  const input = {
    cartItems: [{ skuId: 'A', unitPrice: 10000, quantity: 1, category: 'c1', brand: 'b1' }],
    userLevel: 'normal',
    selectedCoupons: [
      { couponId: 'C1', type: 'threshold', threshold: 0, discountAmount: 1000, mutexGroup: 'g1' },
      { couponId: 'C2', type: 'threshold', threshold: 0, discountAmount: 2000, mutexGroup: 'g1' },
    ],
    shippingFee: 0,
    autoPickBest: true,
  };
  const r = calculatePrice(input);
  assert.equal(r.finalPayable, 8000); // 选 C2 减 2000
});

test('autoPickBest 总价相同时按券 ID 字典序确定', () => {
  const input = {
    cartItems: [{ skuId: 'A', unitPrice: 10000, quantity: 1, category: 'c1', brand: 'b1' }],
    userLevel: 'normal',
    selectedCoupons: [
      { couponId: 'C2', type: 'threshold', threshold: 0, discountAmount: 1000, mutexGroup: 'g1' },
      { couponId: 'C1', type: 'threshold', threshold: 0, discountAmount: 1000, mutexGroup: 'g1' },
    ],
    shippingFee: 0,
    autoPickBest: true,
  };
  const r = calculatePrice(input);
  assert.equal(r.finalPayable, 9000);
  // 字典序最小 C1 被选中
  const couponIds = r.discountTrace.filter((t) => t.stage === 'coupon').map((t) => t.couponId);
  assert.deepEqual(couponIds, ['C1']);
});

// ---------------------------------------------------------------------------
// REQ-005：整单优惠按权重分摊与尾差守恒
// ---------------------------------------------------------------------------

test('分摊之和 + 运费严格等于总应付，且无负实付', () => {
  const input = {
    cartItems: [
      { skuId: 'A', unitPrice: 333, quantity: 3, category: 'c1', brand: 'b1' },
      { skuId: 'B', unitPrice: 777, quantity: 2, category: 'c2', brand: 'b2' },
      { skuId: 'C', unitPrice: 111, quantity: 1, category: 'c3', brand: 'b3' },
    ],
    userLevel: 'normal',
    selectedCoupons: [
      { couponId: 'C1', type: 'threshold', threshold: 0, discountAmount: 777 },
    ],
    shippingFee: 123,
  };
  const r = calculatePrice(input);
  const sum = r.itemAllocations.reduce((s, a) => s + a.payable, 0);
  assert.equal(sum + r.shippingFee, r.finalPayable);
  for (const a of r.itemAllocations) {
    assert.ok(a.payable >= 0, `skuId=${a.skuId} 实付不得为负`);
  }
  // 整单优惠总额守恒
  const allocSum = r.itemAllocations.reduce((s, a) => s + a.allocatedDiscount, 0);
  assert.equal(allocSum, r.totalOrderDiscount);
});

// ---------------------------------------------------------------------------
// 回归：BUG-R1-01 单行 allocatedDiscount 上限截断，payable 不得为负
// ---------------------------------------------------------------------------

test('整单优惠接近总小计时，任何商品行实付不得为负', () => {
  const input = {
    cartItems: [
      { skuId: 'A', unitPrice: 10000, quantity: 1, category: 'c1', brand: 'b1' },
      { skuId: 'B', unitPrice: 1, quantity: 1, category: 'c2', brand: 'b2' },
    ],
    userLevel: 'normal',
    selectedCoupons: [
      { couponId: 'C1', type: 'threshold', threshold: 0, discountAmount: 9999 },
    ],
    shippingFee: 0,
  };
  const r = calculatePrice(input);
  for (const a of r.itemAllocations) {
    assert.ok(a.payable >= 0, `skuId=${a.skuId} 实付不得为负，实际 ${a.payable}`);
  }
  const sum = r.itemAllocations.reduce((s, a) => s + a.payable, 0);
  assert.equal(sum + r.shippingFee, r.finalPayable);
});

// ---------------------------------------------------------------------------
// REQ-006：基于订单快照的退货重算一致性
// ---------------------------------------------------------------------------

test('部分退货按件退款，累计不超过实付总额', () => {
  const input = {
    cartItems: [
      { skuId: 'A', unitPrice: 1000, quantity: 3, category: 'c1', brand: 'b1' },
      { skuId: 'B', unitPrice: 500, quantity: 2, category: 'c2', brand: 'b2' },
    ],
    userLevel: 'normal',
    selectedCoupons: [],
    shippingFee: 0,
  };
  const snapshot = createOrderSnapshot(input);
  const paid = snapshot.result.finalPayable;

  let state;
  const r1 = calculatePartialRefund(snapshot, [{ skuId: 'A', quantity: 1 }], state);
  state = { refundedBySku: r1.refundedBySku, totalRefunded: r1.totalRefunded };
  assert.equal(r1.refundAmount, 1000);
  assert.ok(r1.totalRefunded <= paid);

  const r2 = calculatePartialRefund(snapshot, [{ skuId: 'A', quantity: 2 }], state);
  state = { refundedBySku: r2.refundedBySku, totalRefunded: r2.totalRefunded };
  assert.equal(r2.refundAmount, 2000);
  assert.ok(r2.totalRefunded <= paid);

  const r3 = calculatePartialRefund(snapshot, [{ skuId: 'B', quantity: 2 }], state);
  assert.equal(r3.totalRefunded, paid);
  assert.equal(r3.fullyReturned, true);
});

test('整单退尽时退款额等于实付总额', () => {
  const input = {
    cartItems: [
      { skuId: 'A', unitPrice: 333, quantity: 3, category: 'c1', brand: 'b1' },
      { skuId: 'B', unitPrice: 777, quantity: 2, category: 'c2', brand: 'b2' },
    ],
    userLevel: 'gold',
    selectedCoupons: [{ couponId: 'C1', type: 'discount', threshold: 0, discountRate: 8500 }],
    promotions: [{ kind: 'memberDiscount', level: 'gold', discountRate: 9000 }],
    shippingFee: 0,
  };
  const snapshot = createOrderSnapshot(input);
  const paid = snapshot.result.finalPayable;

  const r = calculatePartialRefund(snapshot, [
    { skuId: 'A', quantity: 3 },
    { skuId: 'B', quantity: 2 },
  ]);
  assert.equal(r.fullyReturned, true);
  assert.equal(r.totalRefunded, paid);
  assert.equal(r.remaining, 0);
});

test('退货重算不依赖外部活动配置（仅用快照）', () => {
  const input = {
    cartItems: [{ skuId: 'A', unitPrice: 1000, quantity: 2, category: 'c1', brand: 'b1' }],
    userLevel: 'normal',
    selectedCoupons: [{ couponId: 'C1', type: 'threshold', threshold: 0, discountAmount: 500 }],
    shippingFee: 0,
  };
  const snapshot = createOrderSnapshot(input);
  const before = calculatePartialRefund(snapshot, [{ skuId: 'A', quantity: 1 }]).refundAmount;

  // 修改外部配置（模拟活动变化），快照不受影响
  input.selectedCoupons[0].discountAmount = 99999;
  input.cartItems[0].unitPrice = 99999;

  const after = calculatePartialRefund(snapshot, [{ skuId: 'A', quantity: 1 }]).refundAmount;
  assert.equal(before, after);
});

test('退货数量超过可退数量抛 INVALID_RETURN', () => {
  const input = {
    cartItems: [{ skuId: 'A', unitPrice: 1000, quantity: 2, category: 'c1', brand: 'b1' }],
    userLevel: 'normal',
    selectedCoupons: [],
    shippingFee: 0,
  };
  const snapshot = createOrderSnapshot(input);
  assert.throws(
    () => calculatePartialRefund(snapshot, [{ skuId: 'A', quantity: 3 }]),
    (err) => err instanceof StructuredError && err.code === ErrorCodes.INVALID_RETURN,
  );
});

// ---------------------------------------------------------------------------
// REQ-007 / NFR-002 / NFR-003：不可变性与结构化输入校验
// ---------------------------------------------------------------------------

test('计算函数不修改调用方传入对象（深层字段）', () => {
  const input = {
    cartItems: [
      { skuId: 'A', unitPrice: 1000, quantity: 2, category: 'c1', brand: 'b1' },
      { skuId: 'B', unitPrice: 500, quantity: 1, category: 'c2', brand: 'b2' },
    ],
    userLevel: 'gold',
    selectedCoupons: [{ couponId: 'C1', type: 'threshold', threshold: 0, discountAmount: 100 }],
    promotions: [{ kind: 'memberDiscount', level: 'gold', discountRate: 9000 }],
    shippingFee: 0,
  };
  const snapshot = deepClone(input);
  calculatePrice(input);
  assert.deepEqual(input, snapshot);

  const orderSnapshot = createOrderSnapshot(input);
  const snapshot2 = deepClone(input);
  calculatePartialRefund(orderSnapshot, [{ skuId: 'A', quantity: 1 }]);
  assert.deepEqual(input, snapshot2);
});

test('负数数量抛 NEGATIVE_QUANTITY', () => {
  const input = {
    cartItems: [{ skuId: 'A', unitPrice: 1000, quantity: -1, category: 'c1', brand: 'b1' }],
    userLevel: 'normal',
    selectedCoupons: [],
  };
  assert.throws(
    () => calculatePrice(input),
    (err) => err instanceof StructuredError && err.code === ErrorCodes.NEGATIVE_QUANTITY,
  );
});

test('NaN / Infinity 抛 NON_FINITE_NUMBER', () => {
  for (const bad of [NaN, Infinity, -Infinity]) {
    const input = {
      cartItems: [{ skuId: 'A', unitPrice: bad, quantity: 1, category: 'c1', brand: 'b1' }],
      userLevel: 'normal',
      selectedCoupons: [],
    };
    assert.throws(
      () => calculatePrice(input),
      (err) => err instanceof StructuredError && err.code === ErrorCodes.NON_FINITE_NUMBER,
    );
  }
});

test('重复 skuId 抛 DUPLICATE_SKU_ID', () => {
  const input = {
    cartItems: [
      { skuId: 'A', unitPrice: 1000, quantity: 1, category: 'c1', brand: 'b1' },
      { skuId: 'A', unitPrice: 2000, quantity: 1, category: 'c2', brand: 'b2' },
    ],
    userLevel: 'normal',
    selectedCoupons: [],
  };
  assert.throws(
    () => calculatePrice(input),
    (err) => err instanceof StructuredError && err.code === ErrorCodes.DUPLICATE_SKU_ID,
  );
});

test('重复 couponId 抛 DUPLICATE_COUPON_ID', () => {
  const input = {
    cartItems: [{ skuId: 'A', unitPrice: 1000, quantity: 1, category: 'c1', brand: 'b1' }],
    userLevel: 'normal',
    selectedCoupons: [
      { couponId: 'C1', type: 'threshold', threshold: 0, discountAmount: 100 },
      { couponId: 'C1', type: 'threshold', threshold: 0, discountAmount: 200 },
    ],
  };
  assert.throws(
    () => calculatePrice(input),
    (err) => err instanceof StructuredError && err.code === ErrorCodes.DUPLICATE_COUPON_ID,
  );
});

test('StructuredError 携带明确错误码与信息', () => {
  try {
    calculatePrice({
      cartItems: [{ skuId: 'A', unitPrice: 1000, quantity: -1, category: 'c1', brand: 'b1' }],
      userLevel: 'normal',
      selectedCoupons: [],
    });
    assert.fail('应当抛出');
  } catch (err) {
    assert.ok(err instanceof StructuredError);
    assert.equal(err.code, ErrorCodes.NEGATIVE_QUANTITY);
    assert.ok(err.message.length > 0);
  }
});

// ---------------------------------------------------------------------------
// 回归测试：BUG-R1-01 任何商品行实付不得 < 0 分（上限截断）
// ---------------------------------------------------------------------------

test('回归：整单优惠接近总小计时，任何商品行实付不得 < 0 分', () => {
  // 一行权重极小、一行权重极大；折扣券 + 会员折叠加接近 100%，
  // 使整单优惠几乎等于总小计，验证 allocateDiscount 的上限截断。
  const input = {
    cartItems: [
      { skuId: 'tiny', unitPrice: 1, quantity: 1, category: 'c1', brand: 'b1' },
      { skuId: 'big', unitPrice: 9999, quantity: 1, category: 'c2', brand: 'b2' },
    ],
    userLevel: 'gold',
    selectedCoupons: [
      { couponId: 'C1', type: 'discount', threshold: 0, discountRate: 9900 },
    ],
    promotions: [
      { kind: 'memberDiscount', level: 'gold', discountRate: 9900 },
    ],
  };
  const r = calculatePrice(input);
  for (const a of r.itemAllocations) {
    assert.ok(a.payable >= 0, `商品行 ${a.skuId} 实付不得 < 0，实际 ${a.payable}`);
    assert.ok(Number.isInteger(a.payable));
  }
  // 分摊之和 + 运费严格等于总应付
  const sum = r.itemAllocations.reduce((s, a) => s + a.payable, 0);
  assert.equal(sum + r.shippingFee, r.finalPayable);
});

// ---------------------------------------------------------------------------
// 回归测试：BUG-R1-02 退货退款不含运费 + 分批退尽尾差守恒
// ---------------------------------------------------------------------------

test('回归：整单退尽退款额等于商品实付之和（不含运费）', () => {
  const input = {
    cartItems: [
      { skuId: 'A', unitPrice: 1000, quantity: 1, category: 'c1', brand: 'b1' },
      { skuId: 'B', unitPrice: 500, quantity: 1, category: 'c2', brand: 'b2' },
    ],
    userLevel: 'normal',
    selectedCoupons: [],
    shippingFee: 300,
  };
  const result = calculatePrice(input);
  const snapshot = createOrderSnapshot(input, result);
  const itemsPayable = result.itemAllocations.reduce((s, a) => s + a.payable, 0);
  const refund = calculatePartialRefund(snapshot, [
    { skuId: 'A', quantity: 1 },
    { skuId: 'B', quantity: 1 },
  ]);
  assert.equal(refund.refundAmount, itemsPayable);
  assert.ok(refund.refundAmount < result.finalPayable, '退款不应包含运费');
  assert.equal(refund.refundAmount + result.shippingFee, result.finalPayable);
});

test('回归：分批退尽（先部分后剩余）累计退款等于商品实付之和', () => {
  // payable 不能被 quantity 整除，验证多次部分退货累计退款不丢尾差。
  const input = {
    cartItems: [
      { skuId: 'A', unitPrice: 1000, quantity: 3, category: 'c1', brand: 'b1' },
    ],
    userLevel: 'normal',
    selectedCoupons: [
      { couponId: 'C1', type: 'threshold', threshold: 0, discountAmount: 100 },
    ],
  };
  const result = calculatePrice(input);
  const snapshot = createOrderSnapshot(input, result);
  const itemsPayable = result.itemAllocations.reduce((s, a) => s + a.payable, 0);

  // 先退 1 件
  const r1 = calculatePartialRefund(snapshot, [{ skuId: 'A', quantity: 1 }]);
  // 再退剩余 2 件（传入 r1 的累计状态）
  const r2 = calculatePartialRefund(snapshot, [{ skuId: 'A', quantity: 2 }], {
    refundedBySku: r1.refundedBySku,
    refundedAmountBySku: r1.refundedAmountBySku,
    totalRefunded: r1.totalRefunded,
  });
  const total = r1.refundAmount + r2.refundAmount;
  assert.equal(total, itemsPayable, '分批退尽累计退款应等于商品实付之和');
  assert.ok(total <= itemsPayable);
});
