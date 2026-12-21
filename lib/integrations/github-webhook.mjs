import { createHmac, timingSafeEqual } from 'node:crypto';
import { HttpError } from '../core/documents.mjs';

export const MAX_WEBHOOK_BYTES = 1024 * 1024;
export const TASKFLOW_BOT_MARKER = '<!-- taskflow-bot -->';
const SUPPORTED_EVENTS = new Set(['issues', 'issue_comment', 'pull_request']);

/**
 * Verify GitHub `X-Hub-Signature-256` against the raw unparsed request Buffer using constant-time comparison.
 * Must ALWAYS run BEFORE JSON parsing (C12 / R11).
 * @param {Buffer} rawBody
 * @param {string} signatureHeader
 * @param {string} secret
 */
export function verifyGithubWebhookSignature(rawBody, signatureHeader, secret) {
  if (!Buffer.isBuffer(rawBody) || rawBody.length === 0 || rawBody.length > MAX_WEBHOOK_BYTES) {
    return false;
  }
  if (typeof secret !== 'string' || !secret.trim()) return false;
  const sig = String(signatureHeader || '').trim();
  if (!/^sha256=[a-f0-9]{64}$/iu.test(sig)) return false;
  const expected = `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`;
  const a = Buffer.from(sig.toLowerCase(), 'utf8');
  const b = Buffer.from(expected.toLowerCase(), 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function isSelfTriggeredPayload(payload, botLogins) {
  const actor = String(payload?.sender?.login || '').trim().toLowerCase();
  if (actor && botLogins.has(actor)) return true;
  const textFields = [payload?.comment?.body, payload?.issue?.body, payload?.pull_request?.body];
  return textFields.some(text => typeof text === 'string' && text.includes(TASKFLOW_BOT_MARKER));
}

const clip = (value, max) => String(value || '').slice(0, max);

function extractUntrustedTaskPayload(eventType, payload) {
  const issue = payload.issue || {};
  if (eventType === 'issues') {
    const labels = Array.isArray(issue.labels) ? issue.labels.map(l => String(l?.name || '')).filter(Boolean) : [];
    return { kind: 'issue', number: issue.number ?? null, title: clip(issue.title, 300), body: clip(issue.body, 8000), labels, untrustedExternalInput: true };
  }
  if (eventType === 'issue_comment') {
    return { kind: 'issue_comment', number: issue.number ?? null, title: clip(issue.title, 300), body: clip(payload.comment?.body, 8000), untrustedExternalInput: true };
  }
  const pr = payload.pull_request || {};
  return {
    kind: 'pull_request', number: pr.number ?? null, title: clip(pr.title, 300),
    headSha: clip(pr.head?.sha, 64), baseRef: clip(pr.base?.ref, 120), untrustedExternalInput: true,
  };
}

function parseVerifiedWebhook(rawBody, headers, secret) {
  if (!Buffer.isBuffer(rawBody) || rawBody.length > MAX_WEBHOOK_BYTES) {
    throw new HttpError(413, 'Webhook 请求体无效或超过 1 MiB 上限。');
  }
  const norm = Object.fromEntries(Object.entries(headers || {}).map(([k, v]) => [k.toLowerCase(), String(v ?? '')]));
  if (!verifyGithubWebhookSignature(rawBody, norm['x-hub-signature-256'], secret)) {
    throw new HttpError(401, 'GitHub Webhook HMAC-SHA256 签名校验失败。');
  }
  const deliveryId = norm['x-github-delivery']?.trim();
  const eventType = norm['x-github-event']?.trim();
  if (!deliveryId || !eventType) throw new HttpError(400, '缺少 X-GitHub-Delivery 或 X-GitHub-Event 头。');
  return { deliveryId, eventType };
}

function assertAllowedWebhookRepo(payload, allowedRepos) {
  const repoFullName = String(payload?.repository?.full_name || '').trim();
  const allowedSet = new Set((allowedRepos || []).map(r => String(r).trim().toLowerCase()).filter(Boolean));
  if (!repoFullName || (allowedSet.size > 0 && !allowedSet.has(repoFullName.toLowerCase()))) {
    throw new HttpError(403, `仓库 ${repoFullName || 'unknown'} 未在自动化白名单中。`);
  }
  return repoFullName;
}

export function handleGithubWebhook({
  rawBody, headers = {}, secret, projectId, allowedRepos = [],
  requiredLabel = 'taskflow-auto', botLogins = ['taskflow-bot', 'taskflow[bot]'],
  automationHub, now = () => Date.now(),
}) {
  const { deliveryId, eventType } = parseVerifiedWebhook(rawBody, headers, secret);
  if (!SUPPORTED_EVENTS.has(eventType)) return { accepted: false, reason: 'unsupported_event', eventType };

  let payload;
  try { payload = JSON.parse(rawBody.toString('utf8')); }
  catch { throw new HttpError(400, 'Webhook JSON 解析失败。'); }

  const repoFullName = assertAllowedWebhookRepo(payload, allowedRepos);
  const botLoginSet = new Set((botLogins || []).map(l => String(l).trim().toLowerCase()).filter(Boolean));
  if (isSelfTriggeredPayload(payload, botLoginSet)) return { accepted: false, reason: 'self_triggered_ignored', deliveryId };

  const extracted = extractUntrustedTaskPayload(eventType, payload);
  if (eventType === 'issues' && requiredLabel && !extracted.labels.includes(requiredLabel)) {
    return { accepted: false, reason: 'missing_required_label', deliveryId };
  }

  const admission = automationHub.admitIntent({
    projectId, source: 'github', eventId: deliveryId,
    requestedAction: eventType === 'pull_request' ? 'verify_pr' : 'issue_triage',
    payload: { repoFullName, eventType, action: payload.action || '', ...extracted }, now,
  });
  return { accepted: admission.admitted, duplicate: admission.duplicate, reason: admission.reason, deliveryId, intent: admission.intent };
}
