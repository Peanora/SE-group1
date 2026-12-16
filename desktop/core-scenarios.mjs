import assert from 'node:assert/strict';

const script = (content) => ({ tool: 'write', path: 'price.mjs', content });
const fixed =
  "import fs from 'node:fs';\nconst n=Number(fs.readFileSync(0,'utf8'));\nconsole.log(Math.ceil(n/8)*12);";
const task = '写一个计算快递费用的小程序。每箱能装 8 件，每箱 12 元。帮我实测 17 件。';

export function coreReply(text, data) {
  assert.ok(data.permissions.tools.includes('discover'));
  if (text.includes('核对货架')) {
    assert.deepEqual(data.permissions.acceptanceTests, ['attachment:stock.test.mjs']);
    assert.deepEqual(data.permissions.required, []);
    const fix = data.latest.some((item) => item.tool === 'verify' && !item.ok);
    const content = JSON.stringify({ east: fix ? 8 : 9, west: fix ? 12 : 11, total: 20 });
    return {
      actions: [{ tool: 'write', path: 'stock.json', content }],
      answer: fix ? '已修正分项，东架 8 件、西架 12 件，共 20 件。' : '请核对第一稿。',
    };
  }
  if (data.assignment === '独立复核') {
    assert.ok(data.artifacts.includes('@/price.mjs'));
    return {
      actions: [
        { tool: 'run', command: 'node', path: '@/price.mjs', stdin: '17', expect: '36' },
        { tool: 'verdict', accept: true, reason: '17 件按 3 箱复算为 36 元，程序与预期相符。' },
      ],
      answer: '17 件需要 3 箱，合计 36 元。',
    };
  }
  if (!text.includes('快递费用')) {
    assert.equal(data.permissions.execute, false);
    assert.ok(!data.permissions.tools.includes('run'));
    return { answer: '本轮已关闭程序运行。' };
  }
  assert.equal(data.permissions.execute, true);
  if (!data.latest.length)
    return {
      actions: [
        { tool: 'discover' },
        {
          tool: 'route',
          tasks: [
            { id: '实现', goal: '按箱计算运费', actions: [script(fixed.replace('ceil', 'floor'))] },
            {
              id: '测试',
              goal: '用 17 件验证边界',
              after: ['实现'],
              actions: [{ tool: 'run', command: 'node', path: '@/price.mjs', stdin: '17', expect: '36' }],
            },
            { id: '独立复核', goal: '用最终代码核对结果', needs: ['review'], after: ['测试'] },
          ],
        },
      ],
    };
  if (data.routes.some((r) => r.status === 'failed')) {
    assert.match(JSON.stringify(data.latest), /实际 24/u);
    return {
      actions: [
        {
          tool: 'route',
          tasks: [
            {
              id: '测试',
              goal: '不足整箱时向上取整并复测',
              after: ['实现'],
              actions: [
                { tool: 'replace', path: '@/price.mjs', find: 'floor', with: 'ceil' },
                { tool: 'run', command: 'node', path: '@/price.mjs', stdin: '17', expect: '36' },
              ],
            },
          ],
        },
      ],
    };
  }
  assert.ok(data.routes.every((r) => r.status === 'passed'));
  return { answer: '17 件需要 **3 箱**，共 **36 元**。已修复不足整箱时的取整问题，复测通过。' };
}

async function visible(page) {
  const offenders = await page.evaluate(() =>
    [...document.querySelectorAll('.agentEvidence, .recordLine, .chatOptions, .agentGrant')]
      .filter((el) => {
        const rect = el.getBoundingClientRect();
        return (
          rect.width && (rect.right > innerWidth + 1 || rect.left < -1 || el.scrollWidth > el.clientWidth + 2)
        );
      })
      .map((el) => el.className),
  );
  assert.deepEqual(offenders, []);
}
export async function checkCore({ launch, btn, shot, calls, resize, waitDone, send }) {
  const page = await launch();
  await resize(1340, 920);
  const ready = () =>
    page.waitForFunction(() => document.querySelector('#send-notice')?.textContent.includes('次'));
  await ready();
  await btn('本轮设置').click();
  await btn('检查运行环境').click();
  await page
    .locator('.runtimeProbe')
    .getByText(/Node v/)
    .waitFor();
  assert.equal(calls.length, 0);
  await visible(page);
  await shot('01-environment');
  await page.keyboard.press('Escape');
  const grant = await send(task);
  await grant.locator('.agentAccept summary').click();
  await grant.getByLabel('必须交付的文件').fill('price.mjs');
  await grant.getByLabel('标准输入').fill('17');
  await grant.getByLabel('预期输出').fill('36');
  await visible(page);
  await shot('02-criteria');
  await btn('授权并执行').click();
  await waitDone('completed');
  assert.equal(calls.length, 4);
  assert.match(await page.locator('.agentTrace > summary').last().innerText(), /指定检查通过/u);
  const evidence = page.locator('.agentEvidence');
  await evidence.locator('>summary').click();
  await evidence.getByText('最终版本').waitFor();
  assert.match(await evidence.innerText(), /3 个任务/u);
  assert.match(await evidence.innerText(), /指定验收/u);
  const comparison = evidence.locator('.runComparison');
  assert.equal(await comparison.count(), 1);
  assert.deepEqual(await comparison.locator('code').allTextContents(), ['24', '36']);
  await visible(page);
  await page.waitForFunction(
    () => document.querySelector('.agentEvidence>summary')?.getBoundingClientRect().top > 40,
  );
  await shot('03-repaired');
  await evidence.getByRole('button', { name: /只看异常/ }).click();
  await evidence.locator('.programLine summary').first().click();
  assert.match(await evidence.innerText(), /实际 24/u);
  assert.deepEqual(await evidence.locator('.programContext code').allTextContents(), ['17', '36']);
  await resize(880, 660);
  await btn('切换到深色主题').click();
  await visible(page);
  await evidence.evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await shot('04-failure');
  await btn('本轮设置').click();
  await btn('断网副本中运行程序和测试').click();
  await page.keyboard.press('Escape');
  await ready();
  const input = page.getByLabel('输入需求或指令');
  await input.fill('说说这次权限。');
  await input.press('Enter');
  await page.getByText('本轮已关闭程序运行。').waitFor();
  assert.equal(calls.length, 5);
  await visible(page);
  await btn('本轮设置').click();
  await btn('断网副本中运行程序和测试').click();
  await page.keyboard.press('Escape');
  await ready();
  await checkTestFile({ page, input, shot, calls, ready, resize });
}

async function checkTestFile({ page, input, shot, calls, ready, resize }) {
  await page.keyboard.press('Control+n');
  await page.getByText('今天想完成什么？').waitFor();
  await ready();
  const suite = [
    "import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';",
    "test('totals',()=>assert.deepEqual(JSON.parse(fs.readFileSync('stock.json','utf8')),{east:8,west:12,total:20}));",
  ].join('\n');
  await page.evaluate((source) => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File([source], 'stock.test.mjs'));
    document
      .querySelector('main')
      .dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }));
  }, suite);
  const toggle = page.getByRole('button', { name: '用作验收 stock.test.mjs' });
  await toggle.waitFor();
  assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
  for (const selected of ['true', 'false', 'true']) {
    await toggle.click();
    assert.equal(await toggle.getAttribute('aria-pressed'), selected);
  }
  await input.fill('核对货架，东架 8 件，西架 12 件。交付 stock.json。');
  await ready();
  await visible(page);
  await shot('05-attachment');
  await input.press('Enter');
  await page.getByText('已修正分项，东架 8 件、西架 12 件，共 20 件。').waitFor();
  assert.equal(calls.length, 7);
  const last = page.locator('.agentTurn').last();
  assert.match(await last.locator('.agentTrace > summary').innerText(), /指定检查通过/u);
  assert.equal(await last.locator('.agentAttachments .attachmentTest').innerText(), '验收测试');
  await last.locator('.agentEvidence > summary').click();
  assert.deepEqual(await last.locator('.runComparison code').allTextContents(), ['未通过', '通过']);
  await resize(1230, 940);
  await last.evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await visible(page);
  await shot('06-accepted');
}
