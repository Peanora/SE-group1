import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

const MARKER = '<!-- taskflow-pr-review-bot -->';
const MAX_DIFF_CHARS = 24000;

function runGit(args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).trim();
}

function readTail(filePath, maxChars = 2500) {
  if (!filePath || !fs.existsSync(filePath)) return '';
  const text = fs.readFileSync(filePath, 'utf8').trim();
  return text.length > maxChars ? `…(truncated)\n${text.slice(-maxChars)}` : text;
}

function inspectStaticRisks(changedFiles, diffText) {
  const warnings = [];
  const blockers = [];

  for (const file of changedFiles) {
    if (/(^|\/)\.env($|\.)/i.test(file) && !file.endsWith('.example')) {
      blockers.push(`疑似提交了环境变量文件 \`${file}\`，请立即移除并检查密钥是否泄露。`);
    }
  }

  const addedLines = diffText
    .split('\n')
    .filter(line => line.startsWith('+') && !line.startsWith('+++'));

  for (const line of addedLines) {
    if (/sk-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{30,}|xai-[A-Za-z0-9_-]{20,}/.test(line)) {
      blockers.push('新增代码中检测到疑似明文 API Key / Token，请改用环境变量或 GitHub Secrets。');
      break;
    }
  }

  if (addedLines.some(line => /new\s+URL\(\s*import\.meta\.url\s*\)\.pathname/.test(line))) {
    warnings.push('检测到 `new URL(import.meta.url).pathname`，在 Windows 下会带前导 `/`，建议改用 `fileURLToPath(import.meta.url)`。');
  }

  if (addedLines.some(line => /execFile(?:Sync|Async)?\(\s*['"]unzip['"]/.test(line))) {
    warnings.push('检测到调用外部 `unzip` 命令，Windows 环境默认缺失，建议改用 `lib/runtime/web-archive.mjs` 的 `readWebArchiveEntries`。');
  }

  return { blockers, warnings };
}

async function runAiReview({ title, body, changedFiles, diffText, checkOutcome, buildOutcome, staticRisks }) {
  const apiKey = (process.env.PR_BOT_API_KEY || '').trim();
  if (!apiKey) {
    return {
      skipped: true,
      content: [
        '> ℹ️ 尚未配置仓库 Secret `PR_BOT_API_KEY`，本次仅执行了确定性构建/类型/跨平台安全检查。',
        '> 在仓库 **Settings → Secrets and variables → Actions** 中添加 `PR_BOT_API_KEY`（可选 Variables：`PR_BOT_BASE_URL`、`PR_BOT_MODEL`，支持 DeepSeek / Grok / OpenAI 兼容接口）后，每次 PR 都会自动附带 AI 独立代码审查意见。',
      ].join('\n'),
    };
  }

  const baseUrl = (process.env.PR_BOT_BASE_URL || 'https://api.deepseek.com/v1').replace(/\/+$/, '');
  const model = (process.env.PR_BOT_MODEL || 'deepseek-chat').trim();
  const clippedDiff = diffText.length > MAX_DIFF_CHARS
    ? `${diffText.slice(0, MAX_DIFF_CHARS)}\n\n...(diff truncated at ${MAX_DIFF_CHARS} chars)`
    : diffText;

  const prompt = [
    `PR 标题：${title || '(无)'}`,
    `PR 描述：${(body || '(无)').slice(0, 1500)}`,
    `变更文件（${changedFiles.length} 个）：${changedFiles.join(', ') || '(无)'}`,
    `确定性检查：typecheck+syntax=${checkOutcome}, ui:build=${buildOutcome}`,
    `静态风险扫描：blockers=${staticRisks.blockers.length}, warnings=${staticRisks.warnings.length}`,
    '',
    'Git Diff：',
    '```diff',
    clippedDiff || '(empty diff)',
    '```',
  ].join('\n');

  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      temperature: 0.2,
      max_tokens: 1400,
      messages: [
        {
          role: 'system',
          content: [
            '你是 Taskflow 仓库的独立 PR Code Review Bot。请用简洁、直接的简体中文输出 Markdown 审查意见：',
            '1. **总体结论**：明确给出「✅ 建议合并」「⚠️ 建议修改后再合」或「❌ 存在阻塞问题」。',
            '2. **核心变更摘要**：2~4 条要点。',
            '3. **潜在问题与改进建议**：重点关注逻辑 Bug、边界条件、Windows/macOS 跨平台兼容性、安全与异常处理；没有问题就明确写「未发现明显阻塞问题」。',
            '严禁编造 diff 中不存在的文件或行号。',
          ].join('\n'),
        },
        { role: 'user', content: prompt },
      ],
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    return {
      skipped: true,
      content: `> ⚠️ AI Review 请求失败（HTTP ${res.status}，模型 \`${model}\`）：\`${errText.slice(0, 200)}\``,
    };
  }

  const data = await res.json();
  const content = data?.choices?.[0]?.message?.content?.trim();
  if (!content) {
    return { skipped: true, content: '> ⚠️ AI Review 返回空内容。' };
  }
  return { skipped: false, model, content };
}

async function upsertPrComment({ repo, prNumber, token, body }) {
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'Content-Type': 'application/json',
  };

  const listUrl = `https://api.github.com/repos/${repo}/issues/${prNumber}/comments?per_page=100`;
  const listRes = await fetch(listUrl, { headers });
  if (!listRes.ok) {
    throw new Error(`Failed to list PR comments: HTTP ${listRes.status}`);
  }
  const comments = await listRes.json();
  const existing = Array.isArray(comments)
    ? comments.find(item => typeof item?.body === 'string' && item.body.includes(MARKER))
    : null;

  const targetUrl = existing
    ? `https://api.github.com/repos/${repo}/issues/comments/${existing.id}`
    : `https://api.github.com/repos/${repo}/issues/${prNumber}/comments`;
  const method = existing ? 'PATCH' : 'POST';

  const saveRes = await fetch(targetUrl, {
    method,
    headers,
    body: JSON.stringify({ body }),
  });
  if (!saveRes.ok) {
    const err = await saveRes.text().catch(() => '');
    throw new Error(`Failed to ${method} PR comment: HTTP ${saveRes.status} ${err.slice(0, 200)}`);
  }
}

async function main() {
  const repo = process.env.GITHUB_REPOSITORY || '';
  const prNumber = process.env.PR_NUMBER || '';
  const token = process.env.GITHUB_TOKEN || '';
  const baseSha = process.env.BASE_SHA || 'HEAD~1';
  const headSha = process.env.HEAD_SHA || 'HEAD';
  const checkOutcome = process.env.CHECK_OUTCOME || 'unknown';
  const buildOutcome = process.env.BUILD_OUTCOME || 'unknown';

  const changedRaw = runGit(['diff', '--name-only', `${baseSha}...${headSha}`]);
  const changedFiles = changedRaw ? changedRaw.split('\n').filter(Boolean) : [];
  const diffText = runGit(['diff', `${baseSha}...${headSha}`, '--', '.', ':(exclude)package-lock.json']);

  const staticRisks = inspectStaticRisks(changedFiles, diffText);
  const ai = await runAiReview({
    title: process.env.PR_TITLE || '',
    body: process.env.PR_BODY || '',
    changedFiles,
    diffText,
    checkOutcome,
    buildOutcome,
    staticRisks,
  });

  const badge = outcome => (outcome === 'success' ? '✅ 通过' : outcome === 'failure' ? '❌ 失败' : `⚪ ${outcome}`);
  const sections = [
    MARKER,
    `## 🤖 Taskflow PR Review Bot`,
    '',
    `| 检查项 | 状态 |`,
    `| --- | --- |`,
    `| TypeScript 类型 & 语法检查 (\`npm run check\`) | ${badge(checkOutcome)} |`,
    `| Studio 前端构建 (\`npm run ui:build\`) | ${badge(buildOutcome)} |`,
    `| 密钥泄露与静态安全检查 | ${staticRisks.blockers.length ? `❌ 发现 ${staticRisks.blockers.length} 项阻塞` : '✅ 通过'} |`,
    `| 跨平台兼容性提示 | ${staticRisks.warnings.length ? `⚠️ ${staticRisks.warnings.length} 条提示` : '✅ 无警告'} |`,
    `| AI 独立代码审查 | ${ai.skipped ? '⚪ 未启用/跳过' : `✅ 已完成 (\`${ai.model}\`)`} |`,
    '',
  ];

  if (staticRisks.blockers.length) {
    sections.push('### ❌ 阻塞项', ...staticRisks.blockers.map(item => `- ${item}`), '');
  }
  if (staticRisks.warnings.length) {
    sections.push('### ⚠️ 跨平台 / 工程提示', ...staticRisks.warnings.map(item => `- ${item}`), '');
  }
  if (checkOutcome === 'failure') {
    sections.push('<details><summary>查看 <code>npm run check</code> 失败日志</summary>\n\n```text\n' + readTail(process.env.CHECK_LOG_PATH) + '\n```\n</details>\n');
  }
  if (buildOutcome === 'failure') {
    sections.push('<details><summary>查看 <code>npm run ui:build</code> 失败日志</summary>\n\n```text\n' + readTail(process.env.BUILD_LOG_PATH) + '\n```\n</details>\n');
  }

  sections.push('### 🧠 AI 独立审查意见', '', ai.content, '', `<sub>Commit \`${headSha.slice(0, 7)}\` · 自动更新同一条评论，不刷屏</sub>`);
  const commentBody = sections.join('\n');

  if (repo && prNumber && token) {
    await upsertPrComment({ repo, prNumber, token, body: commentBody });
    console.log(`Posted/updated PR review comment on ${repo}#${prNumber}`);
  } else {
    console.log(commentBody);
  }

  if (checkOutcome === 'failure' || buildOutcome === 'failure' || staticRisks.blockers.length > 0) {
    process.exitCode = 1;
  }
}

main().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
