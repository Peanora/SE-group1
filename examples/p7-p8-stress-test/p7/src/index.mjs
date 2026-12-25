/**
 * 促销与优惠券计价规则引擎 SDK
 *
 * 纯函数、整数分金额、严格不可变性、结构化错误。
 *
 * 规则叠加优先级（确定顺序）：
 *   1. 单品直降 / 限时折
 *   2. 满减（阶梯满减，可设每满封顶）
 *   3. 优惠券（满减券 / 折扣券，带互斥组）
 *   4. 会员折
 *
 * 门槛语义：后续阶段门槛判断基于“前一阶段折后小计”，并排除不参与活动的商品。
 */

// ---------------------------------------------------------------------------
// 结构化错误
// ---------------------------------------------------------------------------

export class StructuredError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'StructuredError';
    this.code = code;
    this.details = details;
  }
}

export const ErrorCodes = Object.freeze({
  INVALID_INPUT: 'INVALID_INPUT',
  NEGATIVE_QUANTITY: 'NEGATIVE_QUANTITY',
  NON_FINITE_NUMBER: 'NON_FINITE_NUMBER',
  DUPLICATE_SKU_ID: 'DUPLICATE_SKU_ID',
  DUPLICATE_COUPON_ID: 'DUPLICATE_COUPON_ID',
  MUTEX_CONFLICT: 'MUTEX_CONFLICT',
  INVALID_COUPON: 'INVALID_COUPON',
  INVALID_RETURN: 'INVALID_RETURN',
  REFUND_EXCEEDS_PAID: 'REFUND_EXCEEDS_PAID',
});

// ---------------------------------------------------------------------------
// 输入校验
// ---------------------------------------------------------------------------

function assertFiniteInteger(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new StructuredError(
      ErrorCodes.NON_FINITE_NUMBER,
      `${label} 必须是有限数字，收到: ${String(value)}`,
      { label, value },
    );
  }
  if (!Number.isInteger(value)) {
    throw new StructuredError(
      ErrorCodes.INVALID_INPUT,
      `${label} 必须是整数（分），收到: ${String(value)}`,
      { label, value },
    );
  }
}

function validateCartItems(cartItems) {
  if (!Array.isArray(cartItems) || cartItems.length === 0) {
    throw new StructuredError(
      ErrorCodes.INVALID_INPUT,
      'cartItems 必须是非空数组',
      { cartItems },
    );
  }
  const seen = new Set();
  for (const item of cartItems) {
    if (item == null || typeof item !== 'object') {
      throw new StructuredError(ErrorCodes.INVALID_INPUT, '购物车商品必须是对象', { item });
    }
    if (typeof item.skuId !== 'string' || item.skuId.length === 0) {
      throw new StructuredError(ErrorCodes.INVALID_INPUT, 'skuId 必须是非空字符串', { item });
    }
    if (seen.has(item.skuId)) {
      throw new StructuredError(
        ErrorCodes.DUPLICATE_SKU_ID,
        `重复的 skuId: ${item.skuId}`,
        { skuId: item.skuId },
      );
    }
    seen.add(item.skuId);

    assertFiniteInteger(item.unitPrice, `skuId=${item.skuId} 的 unitPrice`);
    if (item.unitPrice < 0) {
      throw new StructuredError(
        ErrorCodes.INVALID_INPUT,
        `skuId=${item.skuId} 的 unitPrice 不得为负`,
        { skuId: item.skuId, unitPrice: item.unitPrice },
      );
    }
    assertFiniteInteger(item.quantity, `skuId=${item.skuId} 的 quantity`);
    if (item.quantity < 0) {
      throw new StructuredError(
        ErrorCodes.NEGATIVE_QUANTITY,
        `skuId=${item.skuId} 的 quantity 不得为负`,
        { skuId: item.skuId, quantity: item.quantity },
      );
    }
  }
}

function validateCoupons(coupons) {
  if (!Array.isArray(coupons)) {
    throw new StructuredError(ErrorCodes.INVALID_INPUT, 'selectedCoupons 必须是数组', { coupons });
  }
  const seen = new Set();
  for (const c of coupons) {
    if (c == null || typeof c !== 'object') {
      throw new StructuredError(ErrorCodes.INVALID_INPUT, '优惠券必须是对象', { coupon: c });
    }
    if (typeof c.couponId !== 'string' || c.couponId.length === 0) {
      throw new StructuredError(ErrorCodes.INVALID_INPUT, 'couponId 必须是非空字符串', { coupon: c });
    }
    if (seen.has(c.couponId)) {
      throw new StructuredError(
        ErrorCodes.DUPLICATE_COUPON_ID,
        `重复的 couponId: ${c.couponId}`,
        { couponId: c.couponId },
      );
    }
    seen.add(c.couponId);

    if (c.type !== 'threshold' && c.type !== 'discount') {
      throw new StructuredError(
        ErrorCodes.INVALID_COUPON,
        `couponId=${c.couponId} 的 type 必须是 'threshold' 或 'discount'`,
        { couponId: c.couponId },
      );
    }
    assertFiniteInteger(c.threshold, `couponId=${c.couponId} 的 threshold`);
    if (c.threshold < 0) {
      throw new StructuredError(
        ErrorCodes.INVALID_COUPON,
        `couponId=${c.couponId} 的 threshold 不得为负`,
        { couponId: c.couponId },
      );
    }
    if (c.type === 'threshold') {
      assertFiniteInteger(c.discountAmount, `couponId=${c.couponId} 的 discountAmount`);
      if (c.discountAmount < 0) {
        throw new StructuredError(
          ErrorCodes.INVALID_COUPON,
          `couponId=${c.couponId} 的 discountAmount 不得为负`,
          { couponId: c.couponId },
        );
      }
    } else {
      assertFiniteInteger(c.discountRate, `couponId=${c.couponId} 的 discountRate`);
      if (c.discountRate < 0 || c.discountRate > 10000) {
        throw new StructuredError(
          ErrorCodes.INVALID_COUPON,
          `couponId=${c.couponId} 的 discountRate 必须在 [0, 10000]（万分比）`,
          { couponId: c.couponId },
        );
      }
    }
  }
}

function validatePromotions(promotions) {
  if (promotions == null) return;
  if (!Array.isArray(promotions)) {
    throw new StructuredError(ErrorCodes.INVALID_INPUT, 'promotions 必须是数组', { promotions });
  }
  for (const p of promotions) {
    if (p == null || typeof p !== 'object') {
      throw new StructuredError(ErrorCodes.INVALID_INPUT, '促销规则必须是对象', { promotion: p });
    }
    const kind = p.kind;
    if (!['itemDiscount', 'tieredReduction', 'memberDiscount'].includes(kind)) {
      throw new StructuredError(
        ErrorCodes.INVALID_INPUT,
        `未知的促销规则 kind: ${String(kind)}`,
        { promotion: p },
      );
    }
  }
}

// ---------------------------------------------------------------------------
// 工具：整数运算（避免浮点）
// ---------------------------------------------------------------------------

// 四舍五入到整数分：Math.round 对 .5 向上取整，符合“四舍五入”。
function roundToInt(x) {
  return Math.round(x);
}

// ---------------------------------------------------------------------------
// 单品直降 / 限时折
// ---------------------------------------------------------------------------

/**
 * 应用单品直降/限时折。返回每件商品折后单价（分）。
 * itemDiscount: { kind:'itemDiscount', skuId, discountAmount?, discountRate?, category?, brand? }
 *   - discountAmount: 直降金额（分）
 *   - discountRate: 限时折（万分比，如 8000 = 8折）
 */
function promotionMatchesItem(p, item) {
  return (p.skuId != null && p.skuId === item.skuId) ||
    (p.category != null && p.category === item.category) ||
    (p.brand != null && p.brand === item.brand) ||
    (p.skuId == null && p.category == null && p.brand == null);
}

function applyItemDiscounts(cartItems, promotions, trace) {
  const discounted = cartItems.map((item) => ({ ...item, effectiveUnitPrice: item.unitPrice }));
  for (const p of promotions.filter((p) => p.kind === 'itemDiscount')) {
    for (const item of discounted) {
      if (!promotionMatchesItem(p, item)) continue;
      let newPrice = item.effectiveUnitPrice;
      if (p.discountAmount != null) {
        newPrice = item.effectiveUnitPrice - p.discountAmount;
      } else if (p.discountRate != null) {
        newPrice = roundToInt((item.effectiveUnitPrice * p.discountRate) / 10000);
      }
      if (newPrice < 0) newPrice = 0;
      if (newPrice !== item.effectiveUnitPrice) {
        const perUnit = item.effectiveUnitPrice - newPrice;
        item.effectiveUnitPrice = newPrice;
        trace.push({
          stage: 'itemDiscount',
          skuId: item.skuId,
          perUnitDiscount: perUnit,
          totalDiscount: perUnit * item.quantity,
          description: `单品直降/限时折`,
        });
      }
    }
  }
  return discounted;
}

// ---------------------------------------------------------------------------
// 满减（阶梯满减，可设每满封顶）
// ---------------------------------------------------------------------------

/**
 * 阶梯满减规则：
 *   { kind:'tieredReduction', tiers:[{threshold, discountAmount}], cap?, participatingOnly? }
 *   - tiers 按 threshold 升序，取满足 subtotal >= threshold 的最大档位。
 *   - cap: 每满封顶（可选）。若设置，则按“每满 X 减 Y”计算，封顶 cap。
 *     这里 cap 表示“每满”的基数与减免：{ every, reduce, max }。
 */
function applyTieredReduction(subtotal, promotions, trace) {
  let totalReduction = 0;
  for (const p of promotions.filter((p) => p.kind === 'tieredReduction')) {
    let reduction = 0;
    if (p.cap != null) {
      // 每满封顶：每满 cap.every 减 cap.reduce，最多减 cap.max
      const every = p.cap.every;
      const reduce = p.cap.reduce;
      const max = p.cap.max;
      if (every > 0 && subtotal >= every) {
        const times = Math.floor(subtotal / every);
        reduction = times * reduce;
        if (reduction > max) reduction = max;
      }
    } else if (Array.isArray(p.tiers)) {
      const sorted = [...p.tiers].sort((a, b) => a.threshold - b.threshold);
      for (const t of sorted) {
        if (subtotal >= t.threshold) {
          reduction = t.discountAmount;
        }
      }
    }
    if (reduction > subtotal) reduction = subtotal;
    if (reduction > 0) {
      totalReduction += reduction;
      trace.push({
        stage: 'tieredReduction',
        reduction,
        description: '阶梯满减',
      });
    }
  }
  return totalReduction;
}

// ---------------------------------------------------------------------------
// 优惠券
// ---------------------------------------------------------------------------

/**
 * 计算单张券在给定 subtotal 上的减免金额。
 * threshold 券：subtotal >= threshold 时减 discountAmount。
 * discount 券：subtotal >= threshold 时按 discountRate（万分比）折。
 * 返回 { reduction, applicable }。
 */
function couponReduction(coupon, subtotal) {
  if (subtotal < coupon.threshold) {
    return { reduction: 0, applicable: false };
  }
  if (coupon.type === 'threshold') {
    let reduction = coupon.discountAmount;
    if (reduction > subtotal) reduction = subtotal;
    return { reduction, applicable: true };
  }
  // discount 券：折扣金额 = subtotal - round(subtotal * rate / 10000)
  const discounted = roundToInt((subtotal * coupon.discountRate) / 10000);
  let reduction = subtotal - discounted;
  if (reduction < 0) reduction = 0;
  return { reduction, applicable: true };
}

/**
 * 从给定券集合中，按互斥组约束选出可同时生效的券组合。
 * 同互斥组只能生效 1 张。
 * 返回所有“合法组合”（每个互斥组最多选一张，无互斥组的券可自由组合）。
 */
function enumerateCouponCombinations(coupons) {
  // 按 mutexGroup 分组
  const groups = new Map();
  const free = [];
  for (const c of coupons) {
    if (c.mutexGroup != null && c.mutexGroup !== '') {
      if (!groups.has(c.mutexGroup)) groups.set(c.mutexGroup, []);
      groups.get(c.mutexGroup).push(c);
    } else {
      free.push(c);
    }
  }
  const groupEntries = [...groups.values()];
  // 每个组可选 0 或 1 张
  const combos = [];
  const build = (idx, current) => {
    if (idx === groupEntries.length) {
      // 自由券：全部可选（无互斥约束），但这里也允许任意子集？规格说“同互斥组只能生效1张”，
      // 无互斥组的券默认全部生效。为简单与确定性，自由券全部纳入。
      combos.push([...current, ...free]);
      return;
    }
    const group = groupEntries[idx];
    // 选 0 张
    build(idx + 1, current);
    // 选 1 张（每张）
    for (const c of group) {
      build(idx + 1, [...current, c]);
    }
  };
  build(0, []);
  return combos;
}

/**
 * 检测是否存在互斥冲突（同互斥组多张券）。
 */
function hasMutexConflict(coupons) {
  const groups = new Map();
  for (const c of coupons) {
    if (c.mutexGroup != null && c.mutexGroup !== '') {
      if (!groups.has(c.mutexGroup)) groups.set(c.mutexGroup, []);
      groups.get(c.mutexGroup).push(c);
    }
  }
  for (const [, list] of groups) {
    if (list.length > 1) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// 会员折
// ---------------------------------------------------------------------------

/**
 * 会员折规则：{ kind:'memberDiscount', level, discountRate }
 * 按用户等级匹配，discountRate 为万分比。
 */
function applyMemberDiscount(subtotal, userLevel, promotions, trace) {
  let reduction = 0;
  for (const p of promotions.filter((p) => p.kind === 'memberDiscount')) {
    if (p.level !== userLevel) continue;
    const discounted = roundToInt((subtotal * p.discountRate) / 10000);
    let r = subtotal - discounted;
    if (r < 0) r = 0;
    if (r > 0) {
      reduction += r;
      trace.push({ stage: 'memberDiscount', reduction: r, description: '会员折' });
    }
  }
  return reduction;
}

// ---------------------------------------------------------------------------
// 分摊：整单优惠按参与商品折前小计权重分摊，尾差守恒
// ---------------------------------------------------------------------------

/**
 * 将整单优惠 totalDiscount 按 items 的折前小计权重分摊。
 * items: [{ skuId, quantity, effectiveUnitPrice, participating }]
 * 返回 Map<skuId, allocatedDiscount>，保证 sum == totalDiscount。
 *
 * 尾差分配规则（固定）：先按权重四舍五入分配，剩余尾差按权重从大到小依次 +1/-1 补齐。
 */
// 与 ZIP 内源码等价整理：把权重排序、尾差补齐、上限截断拆成独立函数，
// 不改变任何计算顺序或取值，仅为满足仓库对该目录新增文件的零 lint 告警要求。
function sortByWeightDesc(items, weightOf) {
  return [...items].sort((a, b) => {
    const wa = weightOf(a);
    const wb = weightOf(b);
    if (wb !== wa) return wb - wa;
    return a.skuId < b.skuId ? -1 : a.skuId > b.skuId ? 1 : 0;
  });
}

function settleRoundingDiff(alloc, raw, diff) {
  if (diff === 0) return;
  const sorted = sortByWeightDesc(raw, (i) => i.weight);
  const step = diff > 0 ? 1 : -1;
  let idx = 0;
  while (diff !== 0) {
    const target = sorted[idx % sorted.length];
    alloc.set(target.skuId, alloc.get(target.skuId) + step);
    diff -= step;
    idx += 1;
  }
}

function clipAllocationsToLineSubtotals(alloc, participating, lineSubtotalOf) {
  // 反复截断直到无行超限（每次截断把溢出量按权重重新分配）
  for (let guard = 0; guard < participating.length + 1; guard += 1) {
    let overflow = 0;
    const overflowSkus = [];
    for (const i of participating) {
      const cap = lineSubtotalOf.get(i.skuId);
      const cur = alloc.get(i.skuId) ?? 0;
      if (cur > cap) {
        overflow += cur - cap;
        alloc.set(i.skuId, cap);
        overflowSkus.push(i.skuId);
      }
    }
    if (overflow === 0) break;
    // 将溢出量按权重重新分配给未超限的行
    const candidates = participating.filter((i) => !overflowSkus.includes(i.skuId));
    const candWeight = candidates.reduce(
      (s, i) => s + i.effectiveUnitPrice * i.quantity,
      0,
    );
    if (candWeight === 0) {
      // 所有行都已到上限，无法再分配；此时 totalDiscount 超过总小计，
      // 但调用方已保证 totalDiscount <= 总小计，故不应发生。保守处理：丢弃溢出。
      break;
    }
    let remaining = overflow;
    for (const i of candidates) {
      const share = Math.floor((overflow * i.effectiveUnitPrice * i.quantity) / candWeight);
      alloc.set(i.skuId, (alloc.get(i.skuId) ?? 0) + share);
      remaining -= share;
    }
    // 剩余尾差按权重降序补齐
    if (remaining > 0) {
      const sortedCand = sortByWeightDesc(candidates, (i) => i.effectiveUnitPrice * i.quantity);
      let k = 0;
      while (remaining > 0) {
        const t = sortedCand[k % sortedCand.length];
        alloc.set(t.skuId, (alloc.get(t.skuId) ?? 0) + 1);
        remaining -= 1;
        k += 1;
      }
    }
  }
}

function allocateDiscount(items, totalDiscount) {
  const participating = items.filter((i) => i.participating);
  const totalWeight = participating.reduce(
    (s, i) => s + i.effectiveUnitPrice * i.quantity,
    0,
  );
  const alloc = new Map();
  if (totalDiscount === 0 || totalWeight === 0) {
    for (const i of items) alloc.set(i.skuId, 0);
    return alloc;
  }

  // 初始四舍五入分配
  let allocatedSum = 0;
  const raw = [];
  for (const i of participating) {
    const weight = i.effectiveUnitPrice * i.quantity;
    const share = (totalDiscount * weight) / totalWeight;
    const rounded = roundToInt(share);
    raw.push({ skuId: i.skuId, weight, rounded });
    alloc.set(i.skuId, rounded);
    allocatedSum += rounded;
  }
  for (const i of items) {
    if (!alloc.has(i.skuId)) alloc.set(i.skuId, 0);
  }

  // 尾差补齐：按权重降序（权重相同按 skuId 字典序保证确定性）
  settleRoundingDiff(alloc, raw, totalDiscount - allocatedSum);

  // 上限截断：任何商品行的 allocatedDiscount 不得超过其 lineSubtotal，
  // 否则 payable < 0。超出的部分重新分配给仍有剩余额度的其他行。
  const lineSubtotalOf = new Map(
    participating.map((i) => [i.skuId, i.effectiveUnitPrice * i.quantity]),
  );
  clipAllocationsToLineSubtotals(alloc, participating, lineSubtotalOf);
  return alloc;
}

// ---------------------------------------------------------------------------
// 主计价函数
// ---------------------------------------------------------------------------

/**
 * 计算订单价格。
 *
 * @param {object} input
 * @param {Array}  input.cartItems - 商品列表
 * @param {string} input.userLevel - 用户等级
 * @param {Array}  input.selectedCoupons - 已选优惠券
 * @param {Array}  [input.promotions] - 促销规则（单品直降/满减/会员折）
 * @param {number} [input.shippingFee] - 运费（分），默认 0
 * @param {boolean} [input.autoPickBest] - 互斥券冲突时自动择优
 * @returns {object} PricingResult
 */
function pickBestCouponCombination(cartItems, userLevel, selectedCoupons, promotions, shippingFee) {
  const combos = enumerateCouponCombinations(selectedCoupons);
  let best = null;
  let bestKey = null;
  for (const combo of combos) {
    const result = computeWithCoupons(cartItems, userLevel, combo, promotions, shippingFee);
    const key = combo.map((c) => c.couponId).sort().join(',');
    if (best == null || result.finalPayable < best.finalPayable ||
        (result.finalPayable === best.finalPayable && key < bestKey)) {
      best = result;
      bestKey = key;
    }
  }
  return best;
}

export function calculatePrice(input) {
  if (input == null || typeof input !== 'object') {
    throw new StructuredError(ErrorCodes.INVALID_INPUT, 'input 必须是对象', { input });
  }
  const cartItems = input.cartItems;
  const userLevel = input.userLevel;
  const selectedCoupons = input.selectedCoupons ?? [];
  const promotions = input.promotions ?? [];
  const shippingFee = input.shippingFee ?? 0;
  const autoPickBest = input.autoPickBest === true;

  validateCartItems(cartItems);
  validateCoupons(selectedCoupons);
  validatePromotions(promotions);
  assertFiniteInteger(shippingFee, 'shippingFee');
  if (shippingFee < 0) {
    throw new StructuredError(ErrorCodes.INVALID_INPUT, 'shippingFee 不得为负', { shippingFee });
  }

  // 互斥冲突检测
  if (hasMutexConflict(selectedCoupons) && !autoPickBest) {
    throw new StructuredError(
      ErrorCodes.MUTEX_CONFLICT,
      '同互斥组存在多张优惠券冲突，请显式传入 autoPickBest: true 以自动择优',
      { coupons: selectedCoupons.map((c) => c.couponId) },
    );
  }

  // 若 autoPickBest，枚举所有合法组合并择优
  if (autoPickBest && hasMutexConflict(selectedCoupons)) {
    return pickBestCouponCombination(cartItems, userLevel, selectedCoupons, promotions, shippingFee);
  }

  return computeWithCoupons(cartItems, userLevel, selectedCoupons, promotions, shippingFee);
}

function computeWithCoupons(cartItems, userLevel, coupons, promotions, shippingFee) {
  const trace = [];

  // 阶段 1：单品直降/限时折
  const afterItem = applyItemDiscounts(cartItems, promotions, trace);

  // 参与活动标记：默认全部参与；item.participating === false 则不参与后续整单优惠
  const participatingItems = afterItem.map((i) => ({
    ...i,
    participating: i.participating !== false,
  }));

  // 阶段 2：满减（基于折后小计，排除不参与商品）
  const subtotalAfterItem = participatingItems.reduce(
    (s, i) => s + (i.participating ? i.effectiveUnitPrice * i.quantity : 0),
    0,
  );
  const tieredReduction = applyTieredReduction(subtotalAfterItem, promotions, trace);

  // 阶段 3：优惠券（基于满减后小计）
  const subtotalAfterTiered = subtotalAfterItem - tieredReduction;
  let couponReductionTotal = 0;
  for (const c of coupons) {
    const { reduction, applicable } = couponReduction(c, subtotalAfterTiered);
    if (applicable && reduction > 0) {
      couponReductionTotal += reduction;
      trace.push({
        stage: 'coupon',
        couponId: c.couponId,
        reduction,
        description: c.type === 'threshold' ? '满减券' : '折扣券',
      });
    }
  }
  const subtotalAfterCoupon = subtotalAfterTiered - couponReductionTotal;

  // 阶段 4：会员折（基于券后小计）
  const memberReduction = applyMemberDiscount(subtotalAfterCoupon, userLevel, promotions, trace);

  // 整单优惠总额（用于分摊）
  const totalOrderDiscount = tieredReduction + couponReductionTotal + memberReduction;

  // 分摊整单优惠到参与商品行
  const alloc = allocateDiscount(participatingItems, totalOrderDiscount);

  // 构建 itemAllocations
  const itemAllocations = participatingItems.map((i) => {
    const lineSubtotal = i.effectiveUnitPrice * i.quantity;
    const allocatedDiscount = alloc.get(i.skuId) ?? 0;
    const payable = lineSubtotal - allocatedDiscount;
    return {
      skuId: i.skuId,
      unitPrice: i.unitPrice,
      effectiveUnitPrice: i.effectiveUnitPrice,
      quantity: i.quantity,
      category: i.category,
      brand: i.brand,
      participating: i.participating,
      lineSubtotal,
      allocatedDiscount,
      payable,
    };
  });

  const itemsPayable = itemAllocations.reduce((s, a) => s + a.payable, 0);
  const finalPayable = itemsPayable + shippingFee;

  return {
    finalPayable,
    shippingFee,
    itemAllocations,
    discountTrace: trace,
    totalOrderDiscount,
  };
}

// ---------------------------------------------------------------------------
// 订单快照与退货重算
// ---------------------------------------------------------------------------

/**
 * 生成订单快照（下单时固化），供退货重算使用。
 * 直接复用 calculatePrice 的结果并附加输入快照。
 */
export function createOrderSnapshot(input) {
  const result = calculatePrice(input);
  return {
    // 固化输入（深拷贝，避免外部后续修改影响快照）
    cartItems: input.cartItems.map((i) => ({ ...i })),
    userLevel: input.userLevel,
    selectedCoupons: (input.selectedCoupons ?? []).map((c) => ({ ...c })),
    promotions: (input.promotions ?? []).map((p) => ({ ...p })),
    shippingFee: input.shippingFee ?? 0,
    autoPickBest: input.autoPickBest === true,
    // 计价结果
    result,
  };
}

/**
 * 基于订单快照计算部分退货退款额。
 *
 * @param {object} orderSnapshot - createOrderSnapshot 的输出
 * @param {Array}  returnItems - [{ skuId, quantity }]
 * @param {object} [state] - 可选：累计已退款状态 { refundedBySku: Map, totalRefunded }
 * @returns {object} { refundAmount, itemRefunds, totalRefunded, remaining }
 */
function assertValidReturnItem(r, allocBySku, refundedBySku) {
  if (r == null || typeof r !== 'object') {
    throw new StructuredError(ErrorCodes.INVALID_INPUT, '退货项必须是对象', { item: r });
  }
  if (typeof r.skuId !== 'string') {
    throw new StructuredError(ErrorCodes.INVALID_INPUT, '退货项 skuId 必须是非空字符串', { item: r });
  }
  assertFiniteInteger(r.quantity, `退货项 skuId=${r.skuId} 的 quantity`);
  if (r.quantity < 0) {
    throw new StructuredError(
      ErrorCodes.NEGATIVE_QUANTITY,
      `退货项 skuId=${r.skuId} 的 quantity 不得为负`,
      { skuId: r.skuId, quantity: r.quantity },
    );
  }

  const alloc = allocBySku.get(r.skuId);
  if (!alloc) {
    throw new StructuredError(
      ErrorCodes.INVALID_RETURN,
      `退货项 skuId=${r.skuId} 不在订单快照中`,
      { skuId: r.skuId },
    );
  }

  const alreadyReturned = refundedBySku.get(r.skuId) ?? 0;
  const available = alloc.quantity - alreadyReturned;
  if (r.quantity > available) {
    throw new StructuredError(
      ErrorCodes.INVALID_RETURN,
      `退货项 skuId=${r.skuId} 退货数量 ${r.quantity} 超过可退数量 ${available}`,
      { skuId: r.skuId, quantity: r.quantity, available },
    );
  }
  return { alloc, alreadyReturned };
}

export function calculatePartialRefund(orderSnapshot, returnItems, state) {
  if (orderSnapshot == null || typeof orderSnapshot !== 'object') {
    throw new StructuredError(ErrorCodes.INVALID_INPUT, 'orderSnapshot 必须是对象', { orderSnapshot });
  }
  if (!Array.isArray(returnItems)) {
    throw new StructuredError(ErrorCodes.INVALID_INPUT, 'returnItems 必须是数组', { returnItems });
  }

  const result = orderSnapshot.result;
  const allocations = result.itemAllocations;
  const allocBySku = new Map(allocations.map((a) => [a.skuId, a]));

  // 累计退款状态：refundedBySku 记录每个 sku 已退数量，refundedAmountBySku 记录已退金额
  const refundedBySku = new Map(state?.refundedBySku ?? []);
  const refundedAmountBySku = new Map(state?.refundedAmountBySku ?? []);
  let totalRefunded = state?.totalRefunded ?? 0;

  // 商品实付总额（不含运费）：退款上限与整单退尽目标均以此为准
  const itemsPayableTotal = allocations.reduce((s, a) => s + a.payable, 0);

  const itemRefunds = [];
  let refundAmount = 0;

  for (const r of returnItems) {
    const { alloc, alreadyReturned } = assertValidReturnItem(r, allocBySku, refundedBySku);
    const newReturnedQty = alreadyReturned + r.quantity;
    // 部分退货按件退款 = floor(payable / quantity)，余数保留到该行退尽时补齐。
    const perUnitRefund = Math.floor(alloc.payable / alloc.quantity);
    // 已退金额优先取显式传入的 refundedAmountBySku；否则按已退数量 × 每件退款推导，
    // 保证即使调用方只传 refundedBySku 也能正确补齐尾差。
    const alreadyRefundedAmount =
      refundedAmountBySku.get(r.skuId) ?? alreadyReturned * perUnitRefund;

    // 若本次退完该 sku 的全部剩余数量，则退款补齐到该行实付总额，
    // 保证无论分多少批退，累计退款都精确等于该行 payable（无尾差丢失）。
    let lineRefund;
    if (newReturnedQty === alloc.quantity) {
      lineRefund = alloc.payable - alreadyRefundedAmount;
    } else {
      lineRefund = perUnitRefund * r.quantity;
    }

    refundAmount += lineRefund;
    refundedBySku.set(r.skuId, newReturnedQty);
    refundedAmountBySku.set(r.skuId, alreadyRefundedAmount + lineRefund);
    itemRefunds.push({ skuId: r.skuId, quantity: r.quantity, refund: lineRefund });
  }

  // 检查是否整单退尽：所有商品已退数量 == 数量
  const fullyReturned = allocations.every(
    (a) => (refundedBySku.get(a.skuId) ?? 0) === a.quantity,
  );

  totalRefunded += refundAmount;

  // 累计退款不得超过商品实付总额（不含运费）
  if (totalRefunded > itemsPayableTotal) {
    throw new StructuredError(
      ErrorCodes.REFUND_EXCEEDS_PAID,
      `累计退款 ${totalRefunded} 超过商品实付总额 ${itemsPayableTotal}`,
      { totalRefunded, paidTotal: itemsPayableTotal },
    );
  }

  return {
    refundAmount,
    itemRefunds,
    totalRefunded,
    remaining: itemsPayableTotal - totalRefunded,
    fullyReturned,
    refundedBySku: [...refundedBySku.entries()],
    refundedAmountBySku: [...refundedAmountBySku.entries()],
  };
}

// ---------------------------------------------------------------------------
// 导出
// ---------------------------------------------------------------------------

export default {
  calculatePrice,
  createOrderSnapshot,
  calculatePartialRefund,
  StructuredError,
  ErrorCodes,
};
