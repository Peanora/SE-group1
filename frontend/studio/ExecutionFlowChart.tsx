import { NodeInspector } from './NodeInspector';
import type { AutomaticDeliveryStatus, RunRecord } from './types';

export function ExecutionFlowChart({
  run,
  automatic,
  downloadUrl,
  busy,
  onRetryArchive,
  onPrdDecision,
}: {
  run: RunRecord;
  automatic: AutomaticDeliveryStatus | null;
  downloadUrl: string | null;
  busy: boolean;
  onRetryArchive: () => void;
  onPrdDecision?: (action: 'approve' | 'revise', text?: string) => Promise<void>;
}) {
  return (
    <NodeInspector
      projectId={run.projectId}
      run={run}
      automatic={automatic}
      downloadUrl={downloadUrl}
      busy={busy}
      onRetryArchive={onRetryArchive}
      onPrdDecision={onPrdDecision}
    />
  );
}
