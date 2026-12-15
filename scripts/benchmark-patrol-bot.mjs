import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadEnv } from '../server.mjs';
import { getModelConfig } from '../lib/core/model-config.mjs';
import { createAgenticLlm } from '../lib/agentic/llm.mjs';
import { runAgenticDelivery } from '../lib/agentic/delivery.mjs';
import {
  detectQualityDegradation,
  extractCaseMetrics,
  renderBenchmarkReport,
  renderTrendSvg,
  resolveBenchmarkCases,
  summarizeBenchmarkRun,
} from '../lib/agentic/benchmark-patrol.mjs';

function parseArgs(argv) {
  const opts = {
    suite: 'projecteval',
    cases: [],
    outputDir: path.resolve('docs/team/benchmark'),
    dryRun: false,
    timeoutMs: 420_000,
    noHistory: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--no-history') opts.noHistory = true;
    else if (arg === '--suite' && argv[i + 1]) opts.suite = argv[++i];
    else if (arg === '--cases' && argv[i + 1]) opts.cases = argv[++i].split(',').filter(Boolean);
    else if (arg === '--output-dir' && argv[i + 1]) opts.outputDir = path.resolve(argv[++i]);
    else if (arg === '--timeout-ms' && argv[i + 1]) opts.timeoutMs = Number(argv[++i]) || opts.timeoutMs;
  }
  return opts;
}

function readGitMeta() {
  const safeGit = args => {
    try { return execFileSync('git', args, { encoding: 'utf8' }).trim(); }
    catch { return 'unknown'; }
  };
  return {
    commitSha: process.env.GITHUB_SHA?.slice(0, 7) || safeGit(['rev-parse', '--short', 'HEAD']),
    branch: process.env.GITHUB_REF_NAME || safeGit(['rev-parse', '--abbrev-ref', 'HEAD']),
  };
}

function readHistory(historyPath) {
  if (!fs.existsSync(historyPath)) return [];
  return fs.readFileSync(historyPath, 'utf8')
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => {
      try { return JSON.parse(line); }
      catch { return null; }
    })
    .filter(Boolean);
}

function buildDryRunResult(caseDef, idx) {
  const delivered = idx !== 2;
  return {
    result: {
      ok: delivered,
      status: delivered ? 'delivered' : 'failed',
      durationMs: (38 + idx * 14) * 1000,
      usage: { calls: 12 + idx * 4, inputTokens: 18000 + idx * 5000, outputTokens: 4200 + idx * 1200 },
      rtm: { summary: { verificationPassPct: delivered ? 100 : 66.7 } },
      pspReport: {
        estimateDeviation: { summary: { mae: 12.5 + idx * 3 } },
        defectAmplification: { hasEvidence: true, phases: [{ id: 'coding', found: 2, escapedToLater: delivered ? 0 : 1 }] },
        quality: { totalDefects: delivered ? 2 : 3 },
        errorDefectSplit: { errorCount: delivered ? 2 : 3, defectCount: 0 },
      },
      attempts: [{ attempt: 1 }],
      error: delivered ? null : 'dry-run simulated failure',
    },
    progressEvents: [],
  };
}

function recordProgressEvent(progressEvents, caseId, event) {
  if (!event || typeof event !== 'object') return;
  const stage = event.stage || event.stageId || null;
  const msg = String(event.message || event.detail || '').slice(0, 240);
  progressEvents.push({
    at: new Date().toISOString(),
    stage,
    tool: event.tool || event.toolName || null,
    filePath: event.filePath || event.path || null,
    message: msg,
  });
  if (stage && msg) console.log(`  [${caseId}][${stage}] ${msg.slice(0, 110)}`);
}

function buildPrdResume(firstResult, capturedCheckpoint) {
  const cpMeeting = capturedCheckpoint && capturedCheckpoint.meetingResult;
  const meetingResult = cpMeeting && cpMeeting.prd
    ? cpMeeting
    : (firstResult.meetingResult || firstResult.meeting || null);
  if (!meetingResult || !meetingResult.prd) return null;
  return {
    mode: 'approve_prd',
    meetingResult,
    priorDurationMs: firstResult.durationMs || 0,
    priorReceipts: Array.isArray(firstResult.receipts) ? firstResult.receipts : [],
  };
}

async function runLiveCase(caseDef, llm, timeoutMs, runDir) {
  const workspaceRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), `taskflow-bench-${caseDef.id}-`)));
  const progressEvents = [];
  const startedAt = Date.now();
  let lastCheckpoint = null;
  console.log(`\n[Benchmark] 开始实跑 ${caseDef.name} (${caseDef.source}) ...`);
  const baseOpts = {
    projectId: `bench-${caseDef.id}`,
    runId: `bench-${Date.now()}-${caseDef.id}`,
    requirements: caseDef.requirement,
    rootDir: workspaceRoot,
    llmForRole: () => llm,
    requirePrdApproval: false,
    approvedGates: ['meeting', 'spec', 'planning', 'design_review', 'review'],
    enableRequirementsMeeting: true,
    verifyArchive: true,
    coldStartCheck: true,
    budget: { timeoutMs, maxCodeAttempts: 2 },
    onCheckpoint: cp => { lastCheckpoint = cp; },
    onProgress: event => recordProgressEvent(progressEvents, caseDef.id, event),
  };
  try {
    let result = await runAgenticDelivery(baseOpts);
    if (result && result.status === 'awaiting_prd_approval') {
      const resumeFrom = buildPrdResume(result, lastCheckpoint);
      if (resumeFrom) {
        console.log(`  [${caseDef.id}][meeting] 需求会议完成，自动批准 PRD 基线并进入设计/开发/验收阶段...`);
        result = await runAgenticDelivery({ ...baseOpts, resumeFrom });
      }
    }
    const elapsedMs = (result && result.durationMs) || (Date.now() - startedAt);
    const enriched = { ...result, durationMs: elapsedMs };
    await saveCaseArtifacts(path.join(runDir, caseDef.id), caseDef, enriched);
    return { result: enriched, progressEvents };
  } catch (error) {
    const failed = { ok: false, status: 'failed', durationMs: Date.now() - startedAt, error: error.message };
    await saveCaseArtifacts(path.join(runDir, caseDef.id), caseDef, failed);
    return { result: failed, progressEvents };
  } finally {
    await rm(workspaceRoot, { recursive: true, force: true }).catch(() => {});
  }
}

function pickMarkdown(result, keys) {
  for (const getter of keys) {
    const value = getter(result);
    if (typeof value === 'string' && value.trim()) return value;
  }
  return '';
}

async function saveCaseArtifacts(caseDir, caseDef, result) {
  await mkdir(caseDir, { recursive: true });
  const r = result || {};
  const rtmMd = pickMarkdown(r, [x => x.rtmMarkdown, x => x.rtm && x.rtm.markdown, x => x.rtmReport && x.rtmReport.markdown]);
  const pspMd = pickMarkdown(r, [x => x.pspPostmortemMarkdown, x => x.pspMarkdown, x => x.pspReport && x.pspReport.markdown]);
  const summaryMd = pickMarkdown(r, [x => x.deliverySummaryMarkdown, x => x.summary && x.summary.markdown]);
  if (rtmMd) await writeFile(path.join(caseDir, 'rtm-matrix.md'), rtmMd, 'utf8');
  if (pspMd) await writeFile(path.join(caseDir, 'psp-postmortem.md'), pspMd, 'utf8');
  if (summaryMd) await writeFile(path.join(caseDir, 'delivery-summary.md'), summaryMd, 'utf8');
  const meta = {
    case: caseDef,
    ok: Boolean(r.ok || r.status === 'delivered'),
    status: r.status || null,
    durationMs: r.durationMs || 0,
    usage: r.usage || null,
    error: r.error || null,
  };
  await writeFile(path.join(caseDir, 'result-meta.json'), JSON.stringify(meta, null, 2), 'utf8');
}

async function notifyDegradation(degradation, reportMarkdown, currentRun) {
  if (!degradation.degraded) return;
  const repo = process.env.GITHUB_REPOSITORY;
  const token = process.env.GITHUB_TOKEN;
  if (repo && token) {
    const title = `[Benchmark Alert] ${currentRun.commitSha} 质量退化 (${degradation.severity.toUpperCase()})`;
    const res = await fetch(`https://api.github.com/repos/${repo}/issues`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ title, body: reportMarkdown }),
    });
    if (!res.ok) console.warn(`[Benchmark] GitHub Issue 通知失败: HTTP ${res.status}`);
    else console.log('[Benchmark] 已自动创建 GitHub 质量退化告警 Issue。');
  }
  const webhookUrl = (process.env.BENCHMARK_WEBHOOK_URL || '').trim();
  if (webhookUrl) {
    const summaryText = `Taskflow Benchmark 质量退化 (${currentRun.commitSha}): ${degradation.alerts.map(a => a.message).join(' | ')}`;
    await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msg_type: 'text', content: { text: summaryText }, text: summaryText }),
    }).catch(err => console.warn(`[Benchmark] Webhook 通知失败: ${err.message}`));
  }
}

async function writeOutputs(opts, currentRun, fullHistory, degradation) {
  const reportMd = renderBenchmarkReport(currentRun, fullHistory, degradation);
  const trendSvg = renderTrendSvg(fullHistory);
  await writeFile(path.join(opts.outputDir, 'latest-report.md'), reportMd, 'utf8');
  await writeFile(path.join(opts.outputDir, 'trend.svg'), trendSvg, 'utf8');
  if (degradation.degraded) {
    await writeFile(path.join(opts.outputDir, 'degradation-alert.md'), reportMd, 'utf8');
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${reportMd}\n`, 'utf8');
  }
  if (currentRun.mode === 'live') await notifyDegradation(degradation, reportMd, currentRun);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  await loadEnv();
  const cases = resolveBenchmarkCases(opts.suite, opts.cases);
  if (!cases.length) throw new Error(`未匹配到任何 Benchmark 用例（suite=${opts.suite}）`);

  const modelConfig = getModelConfig();
  if (!opts.dryRun && !modelConfig.configured) {
    throw new Error('模型未配置：请在 .env 或 CI Secrets 中提供 LLM_BASE_URL、LLM_MODEL、LLM_API_KEY，或使用 --dry-run。');
  }

  const gitMeta = readGitMeta();
  const runId = `bench-${new Date().toISOString().replace(/[:.]/g, '-')}-${gitMeta.commitSha}`;
  const runDir = path.join(opts.outputDir, 'runs', runId);
  const llm = opts.dryRun ? null : createAgenticLlm();

  const caseMetrics = [];
  for (let i = 0; i < cases.length; i += 1) {
    const caseDef = cases[i];
    const outcome = opts.dryRun ? buildDryRunResult(caseDef, i) : await runLiveCase(caseDef, llm, opts.timeoutMs, runDir);
    const metrics = extractCaseMetrics(caseDef, outcome.result, outcome.progressEvents);
    caseMetrics.push(metrics);
    console.log(`[Benchmark] 完成 ${metrics.id}: ${metrics.delivered ? '✅ PASS' : '❌ FAIL'} | ${metrics.durationSec}s | RTM=${metrics.rtmCoveragePct ?? 'N/A'}% | Loop=${metrics.codingLoop.detected}`);
  }

  const currentRun = summarizeBenchmarkRun({
    runId,
    commitSha: gitMeta.commitSha,
    branch: gitMeta.branch,
    model: opts.dryRun ? 'dry-run-fixture' : modelConfig.model,
    suite: opts.suite,
    mode: opts.dryRun ? 'dry-run' : 'live',
  }, caseMetrics);

  await mkdir(opts.outputDir, { recursive: true });
  const historyPath = path.join(opts.outputDir, 'history.jsonl');
  const priorHistory = readHistory(historyPath);
  const previousRun = priorHistory.length ? priorHistory[priorHistory.length - 1] : null;
  const fullHistory = [...priorHistory, currentRun];
  if (!opts.noHistory) {
    await writeFile(historyPath, `${fullHistory.map(r => JSON.stringify(r)).join('\n')}\n`, 'utf8');
  }

  const degradation = detectQualityDegradation(currentRun, previousRun);
  await writeOutputs(opts, currentRun, fullHistory, degradation);

  console.log(`\n[Benchmark] 报告已生成：${path.join(opts.outputDir, 'latest-report.md')}`);
  console.log(`[Benchmark] 趋势图已生成：${path.join(opts.outputDir, 'trend.svg')}`);
  if (degradation.severity === 'critical') console.error('[Benchmark] 检测到严重质量退化或编码死循环！');
}

main().catch(error => {
  console.error(`[Benchmark] 执行失败：${error.message}`);
  process.exitCode = 1;
});
