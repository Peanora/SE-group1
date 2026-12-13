import type { AutomaticDeliveryStatus } from './types';
import type { TaskStatusKind } from './dag/types';

export function canDownload(ad?: AutomaticDeliveryStatus | null) {
  return Boolean(ad?.status === 'completed' &&
    (ad.downloadReady ?? (ad.engine !== 'agentic' && ad.downloadAvailable)));
}

export function gateState(ad?: AutomaticDeliveryStatus | null, runStatus?: string) {
  const status = ad?.status ?? runStatus ?? '';
  const running = ['queued', 'running', 'stop_requested'].includes(status);
  const terminal = ['completed', 'succeeded', 'failed', 'stopped', 'interrupted', 'interrupted_recoverable'].includes(status);
  const last = ad?.attempts?.at(-1);
  const verifying = running && ['sealing', 'verifying_archive'].includes(ad?.phase ?? '');
  const testing = running && ['testing', 'verification'].includes(ad?.stage ?? '');
  const verified = ad?.releaseVerification;
  const qa: TaskStatusKind = testing && !verifying ? 'running'
    : last?.routing === 'accepted' && last.status === 'passed' ? 'passed'
      : last && terminal ? 'failed' : 'planned';
  const zip: TaskStatusKind = verifying ? 'running'
    : verified ? (verified.status === 'checks_passed' ? 'passed' : 'failed') : 'planned';
  const done: TaskStatusKind = canDownload(ad) ? 'passed'
    : zip === 'failed' || (terminal && (last || verified || ad?.delivery)) ? 'failed' : 'planned';
  return { qa, zip, done };
}
