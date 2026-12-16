import assert from 'node:assert/strict';

const hello = '你好，你能做什么？';
const invite = '帮我写一份读书会邀请函，缺什么就问我。';
const question = '读书会的主题选哪一个？';
const theme = '春天的诗';
const file = '邀请函.md';
const finalText = '邀请函已经补上主题和时间。';

export function chatReply(text, data) {
  if (text.includes(hello)) {
    assert.equal(data.permissions.remaining, 6);
    assert.equal(data.history.length, 0);
    return '你好！我能帮你读文件、写文稿、做计算，也可以一起修改之前的成果。';
  }
  if (text.includes(invite)) {
    assert.ok(data.history.some((t) => t.goal === hello));
    if (!data.clarifications) {
      return {
        actions: [{ tool: 'write', path: file, content: '# 读书会\n待补充' }],
        question,
        options: [theme, '城市漫步'],
      };
    }
    assert.equal(data.clarifications.at(-1).reply, theme);
    assert.ok(text.endsWith(theme));
    assert.ok(data.artifacts.includes('@/' + file));
    assert.equal(data.attachments[0].path, 'attachment:日程.txt');
    if (!JSON.stringify(data.latest).includes('周三晚上')) {
      assert.equal(data.permissions.remaining, 5);
      return { actions: [{ tool: 'read', path: 'attachment:日程.txt' }] };
    }
    assert.equal(data.permissions.remaining, 4);
    return {
      actions: [{ tool: 'write', path: file, content: '# ' + theme + '\n周三晚上，欢迎来读诗。' }],
      answer: finalText,
    };
  }
  if (text.includes('接着把标题改短一点')) {
    assert.ok(data.history.some((t) => t.clarifications?.[0]?.reply === theme));
    if (!data.latest.length) return { actions: [{ tool: 'read', path: '@/' + file }] };
    assert.match(JSON.stringify(data.latest), /周三晚上/);
    return {
      actions: [{ tool: 'write', path: file, content: '# 春诗\n周三晚上，欢迎来读诗。' }],
      answer: '标题已改成“春诗”。',
    };
  }
  if (text.includes('请阅读附件')) {
    assert.equal(data.history.length, 0);
    assert.equal(data.attachments[0].path, 'attachment:清单.txt');
    if (!data.latest.length) return { actions: [{ tool: 'read', path: 'attachment:清单.txt' }] };
    assert.match(JSON.stringify(data.latest), /水彩/);
    return { answer: '这份清单里有水彩和画纸。' };
  }
  if (text.includes('想选个地方')) {
    return { question: '偏爱室内还是室外？', options: ['室内', '室外'] };
  }
  if (text.includes('列出三个颜色')) {
    assert.equal(data.clarifications, undefined);
    return { answer: '红、黄、蓝。' };
  }
  if (text.includes('看看文件夹')) {
    if (!data.directory.connected) return { question: '请打开要查看的文件夹。' };
    assert.equal(data.history.length, 0);
    assert.equal(data.attachments.length, 0);
    assert.match(JSON.stringify(data.directory), /记录\.csv/);
    assert.equal(data.clarifications.at(-1).reply, '已打开');
    return { answer: '找到了记录表和一张图片。' };
  }
  throw Error('Unexpected chat request');
}

async function ready(page) {
  await page.waitForFunction(() => document.querySelector('#send-notice')?.textContent.includes('次'));
}
async function watch(page) {
  await page.evaluate(() => {
    window.sawForm = false;
    new MutationObserver((changes) => {
      for (const change of changes)
        for (const node of change.addedNodes)
          if (node instanceof Element && (node.matches('.agentGrant') || node.querySelector('.agentGrant')))
            window.sawForm = true;
    }).observe(document.body, { childList: true, subtree: true });
  });
}
async function sentNoForm(page) {
  assert.equal(await page.evaluate(() => window.sawForm), false);
  assert.equal(await page.locator('.agentGrant').count(), 0);
}
async function paste(input, filename, content) {
  await input.evaluate(
    (el, { filename, content }) => {
      const clipboardData = new DataTransfer();
      clipboardData.items.add(new File([content], filename, { type: 'text/plain' }));
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
    },
    { filename, content },
  );
}
async function withinScreen(page) {
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
  );
  const overflow = await page.evaluate(() =>
    [...document.querySelectorAll('.tools .send,#send-notice, .chatOptions')].flatMap((el) => {
      const r = el.getBoundingClientRect();
      if (
        r.width > 0 &&
        r.top >= 0 &&
        r.right <= innerWidth &&
        r.bottom <= innerHeight &&
        el.scrollWidth <= el.clientWidth + 1
      )
        return [];
      return [
        { name: el.className, r: r.toJSON(), sw: el.scrollWidth, cw: el.clientWidth, innerWidth, innerHeight },
      ];
    }),
  );
  assert.deepEqual(overflow, []);
}

export async function checkChat({ launch, close, btn, shot, calls, resize, waitDone }) {
  let page = await launch();
  const input = () => page.getByLabel('输入需求或指令');
  const notice = () => page.locator('#send-notice');
  await ready(page);
  await watch(page);
  await resize(1360, 880);
  assert.equal(await page.getByLabel('对话模式').inputValue(), 'auto');
  assert.match(await notice().innerText(), /可能计费/);
  assert.match(await notice().innerText(), /127\.0\.0\.1/);
  assert.match(await notice().innerText(), /最多 6 次/);
  assert.equal(calls.length, 0);
  await shot('01-home');
  await input().fill('草稿');
  await input().press('Shift+Enter');
  assert.equal(await input().inputValue(), '草稿\n');
  await input().fill(hello);
  await input().evaluate((el) => {
    for (let i = 0; i < 2; i++)
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  });
  await waitDone('completed');
  assert.equal(calls.length, 1);
  await ready(page);
  await shot('02-greeting');
  await input().fill(invite);
  await btn('发送').click();
  await waitDone('question');
  await btn(theme).waitFor();
  await ready(page);
  assert.match(await notice().innerText(), /剩余 5 次/);
  assert.equal(calls.length, 2);
  const original = await page.locator('.agentTurn').last().getAttribute('id');
  await shot('03-ask');
  await sentNoForm(page);
  await close();
  page = await launch();
  await watch(page);
  await btn(theme).click();
  assert.equal(await input().inputValue(), theme);
  assert.equal(calls.length, 2);
  await paste(input(), '日程.txt', '周三晚上');
  await page.getByTitle('移除 日程.txt').waitFor();
  await ready(page);
  await input().press('Enter');
  await waitDone('completed');
  await page.getByText(finalText).waitFor();
  assert.match(await page.locator('.agentTrace > summary').last().innerText(), /已回读文件/u);
  assert.equal(await page.locator('.agentTurn').count(), 2);
  assert.equal(await page.locator('.agentTurn').last().getAttribute('id'), original);
  assert.equal(await page.locator('.chatClarification').count(), 1);
  assert.equal(calls.length, 4);
  await shot('04-reply');
  await resize(880, 660);
  await btn('切换到深色主题').click();
  await btn('本轮设置').click();
  await btn('1 次').click();
  await ready(page);
  await withinScreen(page);
  await shot('05-settings');
  await page.keyboard.press('Escape');
  await input().fill('接着把标题改短一点。');
  await input().press('Enter');
  await waitDone('limited');
  assert.equal(calls.length, 5);
  await btn('继续 · 最多 1 次').click();
  await waitDone('completed');
  assert.equal(calls.length, 6);
  await page.getByText('标题已改成“春诗”。').waitFor();
  await ready(page);
  await withinScreen(page);
  await shot('06-small');
  await page.keyboard.press('Control+n');
  await page.getByText('今天想完成什么？').waitFor();
  await btn('本轮设置').click();
  await btn('3 次').click();
  await page.keyboard.press('Escape');
  await paste(input(), '清单.txt', '水彩、画纸');
  await page.getByTitle('移除 清单.txt').waitFor();
  await btn('发送').click();
  await waitDone('completed');
  await page.getByText('这份清单里有水彩和画纸。').waitFor();
  await ready(page);
  await input().fill('想选个地方。');
  await input().press('Enter');
  await waitDone('question');
  await btn('改为新任务').click();
  await ready(page);
  await input().fill('列出三个颜色。');
  await input().press('Enter');
  await waitDone('completed');
  await page.getByText('红、黄、蓝。').waitFor();
  assert.equal(calls.length, 10);
  await sentNoForm(page);
  await shot('07-detach');
  await ready(page);
  await input().fill('看看文件夹。');
  await input().press('Enter');
  await waitDone('question');
  await btn('打开目录').click();
  await page.getByText('记录.csv', { exact: true }).first().waitFor();
  await ready(page);
  await input().fill('已打开');
  await input().press('Enter');
  await waitDone('completed');
  await page.getByText('找到了记录表和一张图片。').waitFor();
  await sentNoForm(page);
  assert.equal(calls.length, 12);
  await shot('08-folder');
}
