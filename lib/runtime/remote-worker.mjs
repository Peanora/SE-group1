import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { GIT_COMMIT_SHA_RE } from '../core/contracts.mjs';
import { HttpError } from '../core/documents.mjs';
import { runProcess } from './managed-process.mjs';
import { assertSafeChangePath } from './workspace-change-set.mjs';

const SAFE_HOST_RE = /^[A-Za-z0-9._-]+$/u;
const SAFE_USER_RE = /^[A-Za-z0-9._-]+$/u;
const FIXED_REMOTE_ENTRYPOINT = 'taskflow-remote-worker';

function defaultRunCmd(exe, args, opts) {
  return runProcess(exe, args, opts);
}

const ALLOWED_SUBCOMMANDS = new Set(['exec', 'status', 'cancel', 'collect']);

function normalizeSshPort(rawPort) {
  return Number.isInteger(rawPort) && rawPort > 0 && rawPort <= 65535 ? rawPort : 22;
}

function trimText(value) {
  return String(value ?? '').trim();
}

function parseSshConfig(config = {}, subcommand) {
  const host = trimText(config.host);
  const user = trimText(config.user);
  const knownHostsFile = trimText(config.knownHostsFile);
  const identityFile = trimText(config.identityFile);
  if (!SAFE_HOST_RE.test(host)) throw new HttpError(400, 'SSH 主机名无效。');
  if (user && !SAFE_USER_RE.test(user)) throw new HttpError(400, 'SSH 用户名无效。');
  if (!knownHostsFile || !path.isAbsolute(knownHostsFile)) {
    throw new HttpError(400, '远端 SSH Worker 必须固定绝对路径的 known_hosts 文件。');
  }
  if (!ALLOWED_SUBCOMMANDS.has(subcommand)) {
    throw new HttpError(400, `不允许的远端操作：${subcommand}`);
  }
  if (identityFile && !path.isAbsolute(identityFile)) {
    throw new HttpError(400, 'SSH identityFile 必须是绝对路径。');
  }
  return { host, user, knownHostsFile, identityFile, port: normalizeSshPort(config.port) };
}

/**
 * Build hardened SSH command arguments:
 * - BatchMode=yes (zero interactive prompts)
 * - StrictHostKeyChecking=yes + pinned UserKnownHostsFile
 * - ForwardAgent=no + ClearAllForwardings=yes (no credential/port forwarding)
 * - Fixed remote entrypoint with structured JSON over stdin (NEVER interpolates model text into shell!)
 * @param {any} config
 * @param {string} subcommand
 */
export function buildHardenedSshArgs(config, subcommand = 'exec') {
  const { host, user, knownHostsFile, identityFile, port } = parseSshConfig(config, subcommand);
  const target = user ? `${user}@${host}` : host;
  const args = [
    '-T',
    '-p', String(port),
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=yes',
    '-o', `UserKnownHostsFile=${knownHostsFile}`,
    '-o', 'ForwardAgent=no',
    '-o', 'ClearAllForwardings=yes',
    '-o', 'ConnectTimeout=15',
  ];
  if (identityFile) args.push('-i', identityFile);
  args.push(target, FIXED_REMOTE_ENTRYPOINT, subcommand);
  return args;
}

function validateRemoteEnvelope(result, expectedJobId, expectedBaseCommitSha) {
  if (!result || typeof result !== 'object') {
    throw new HttpError(400, '远端 Worker 返回结果为空或格式无效。');
  }
  if (result.jobId !== expectedJobId) {
    throw Object.assign(new HttpError(409, '远端结果任务编号不匹配（疑似迟到或错位回执），已拒绝导入。'), { code: 'remote_job_mismatch' });
  }
  if (!GIT_COMMIT_SHA_RE.test(String(result.baseCommitSha || '')) || result.baseCommitSha !== expectedBaseCommitSha) {
    throw Object.assign(new HttpError(409, '远端结果基线提交 SHA 与本地预期不一致，已拒绝导入。'), { code: 'remote_base_sha_mismatch' });
  }
  if (!GIT_COMMIT_SHA_RE.test(String(result.candidateCommitSha || ''))) {
    throw new HttpError(400, '远端结果缺少有效的候选提交 SHA。');
  }
}

function isRemotePathAllowed(rel, allowedPrefixes) {
  if (!allowedPrefixes.length) return true;
  return allowedPrefixes.some(prefix => rel === prefix || rel.startsWith(`${prefix}/`));
}

function validateRemoteChangedFiles(changedFiles, allowedWritePaths, maxChangedFiles, maxTotalBytes) {
  if (changedFiles.length > maxChangedFiles) {
    throw new HttpError(413, `远端变更文件数（${changedFiles.length}）超过上限 ${maxChangedFiles}。`);
  }
  const allowed = (allowedWritePaths || []).map(p => String(p).replace(/\\/gu, '/').replace(/\/+$/u, ''));
  let totalBytes = 0;
  const outOfScope = [];
  const paths = [];
  for (const item of changedFiles) {
    const rel = assertSafeChangePath(typeof item === 'string' ? item : item?.path);
    paths.push(rel);
    if (!isRemotePathAllowed(rel, allowed)) outOfScope.push(rel);
    const bytes = typeof item === 'object' && item ? Number(item.bytes || 0) : 0;
    totalBytes += Math.max(0, bytes);
  }
  if (outOfScope.length) {
    throw Object.assign(
      new HttpError(403, `远端 Worker 修改了越权路径，已拒绝导入：${outOfScope.slice(0, 8).join('、')}`),
      { code: 'remote_out_of_scope', outOfScopePaths: outOfScope },
    );
  }
  if (totalBytes > maxTotalBytes) {
    throw new HttpError(413, '远端变更体积超过上限，已拒绝导入。');
  }
  return paths;
}

/**
 * Verify a candidate result returned by an untrusted remote worker before admitting it into
 * Taskflow's canonical candidate worktree (C12 / E3).
 * Remote worker self-reported test results NEVER satisfy independent host release gates.
 * @param {any} input
 */
export function verifyRemoteWorkerResult({
  expectedJobId,
  expectedBaseCommitSha,
  allowedWritePaths = [],
  result,
  maxChangedFiles = 200,
  maxTotalBytes = 16 * 1024 * 1024,
}) {
  validateRemoteEnvelope(result, expectedJobId, expectedBaseCommitSha);
  const rawList = Array.isArray(result.changedFiles) ? result.changedFiles : [];
  const changedFiles = validateRemoteChangedFiles(rawList, allowedWritePaths, maxChangedFiles, maxTotalBytes);
  return {
    verified: true,
    jobId: result.jobId,
    baseCommitSha: result.baseCommitSha,
    candidateCommitSha: result.candidateCommitSha,
    changedFiles,
    // Remote self-reported tests NEVER bypass independent host verification!
    independentHostVerificationRequired: true,
    releaseEligible: false,
  };
}

/**
 * Pluggable SSH WorkerTransport (`submit`, `status`, `cancel`, `collect`) treating remote
 * executors strictly as untrusted candidate code producers (C12 / E3).
 * @param {any} config
 */
export function createSshWorkerTransport(config = {}) {
  const runCmd = config.runCmd || defaultRunCmd;
  const sshExe = config.sshExecutable || 'ssh';
  const activeJobs = new Map();

  async function invokeRemote(subcommand, payload, signal) {
    const args = buildHardenedSshArgs(config, subcommand);
    const res = await runCmd(sshExe, args, {
      input: JSON.stringify(payload),
      timeoutMs: config.timeoutMs || 60_000,
      maxOutputBytes: 8 * 1024 * 1024,
      signal,
    });
    if (res.exitCode !== 0) {
      throw Object.assign(
        new HttpError(502, `远端 SSH Worker 执行失败（${subcommand}）：${(res.stderr || res.stdout || '').trim().slice(0, 220)}`),
        { code: 'remote_transport_error' },
      );
    }
    try {
      return JSON.parse(String(res.stdout || '{}'));
    } catch {
      throw new HttpError(502, `远端 SSH Worker 返回无效 JSON（${subcommand}）。`);
    }
  }

  return {
    mode: 'ssh',
    async submit(job, signal) {
      const jobId = job.jobId || `rjob-${randomUUID().slice(0, 12)}`;
      if (!GIT_COMMIT_SHA_RE.test(String(job.baseCommitSha || ''))) {
        throw new HttpError(400, '提交远端任务需要固定的 baseCommitSha。');
      }
      const wireJob = {
        jobId,
        projectId: String(job.projectId || ''),
        runId: String(job.runId || ''),
        baseCommitSha: job.baseCommitSha,
        allowedWritePaths: Array.isArray(job.allowedWritePaths) ? job.allowedWritePaths : [],
        bundleBase64: job.bundleBase64 || null,
        taskPrompt: String(job.taskPrompt || ''),
      };
      const ack = await invokeRemote('exec', wireJob, signal);
      activeJobs.set(jobId, {
        jobId,
        baseCommitSha: job.baseCommitSha,
        allowedWritePaths: wireJob.allowedWritePaths,
        submittedAt: new Date().toISOString(),
      });
      return { jobId, accepted: ack?.accepted !== false, remoteState: ack?.state || 'running' };
    },
    async status(jobId, signal) {
      return invokeRemote('status', { jobId: String(jobId) }, signal);
    },
    async cancel(jobId, signal) {
      try {
        const res = await invokeRemote('cancel', { jobId: String(jobId) }, signal);
        const confirmed = res?.terminationConfirmed === true;
        return {
          jobId: String(jobId),
          terminationConfirmed: confirmed,
          status: confirmed ? 'cancelled' : 'termination_unconfirmed',
        };
      } catch (err) {
        return {
          jobId: String(jobId),
          terminationConfirmed: false,
          status: 'termination_unconfirmed',
          error: err?.message || 'cancel failed',
        };
      }
    },
    async collect(jobId, signal) {
      const meta = activeJobs.get(String(jobId));
      if (!meta) throw new HttpError(404, `未找到已提交的远端任务：${jobId}`);
      const raw = await invokeRemote('collect', { jobId: String(jobId) }, signal);
      const verified = verifyRemoteWorkerResult({
        expectedJobId: meta.jobId,
        expectedBaseCommitSha: meta.baseCommitSha,
        allowedWritePaths: meta.allowedWritePaths,
        result: raw,
      });
      activeJobs.delete(meta.jobId);
      return verified;
    },
  };
}
