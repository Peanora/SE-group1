import { ChevronRight, CircleCheck, CircleHelp, CircleMinus, CircleX, Clock3 } from 'lucide-react';
import { safeTrace } from '../../lib/agentic/diagnostics.mjs';
import type { NodeEvidenceStatus, NodeReceipt } from './types';

const states = {
  passed: { label: '通过', icon: CircleCheck },
  failed: { label: '失败', icon: CircleX },
  missing: { label: '证据不足', icon: CircleHelp },
  awaiting_human: { label: '待人工裁决', icon: Clock3 },
  not_applicable: { label: '不适用', icon: CircleMinus },
};

function Result({ status }: { status: NodeEvidenceStatus }) {
  const { label, icon: Icon } = states[status] ?? states.missing;
  return <span className={'tf-receipt-result is-' + status}><Icon size={15} aria-hidden />{label}</span>;
}

export function NodeReceiptDetails({ receipt }: { receipt: NodeReceipt }) {
  const { status, checks, reason, verifier } = receipt;
  const versions = [
    ['需求', receipt.requirementsHash], ['流程', receipt.workflowHash],
    ['候选提交', receipt.candidateCommit], ['源码', receipt.sourceHash],
    ['归档', receipt.archiveHash], ['审批', receipt.approvalHash],
    ...(receipt.inputs ?? []).map(input => [input.name, input.sha256]),
  ];
  return <details className="tf-node-receipt" data-testid="node-receipt" data-status={status}>
    <summary>
      <ChevronRight className="tf-receipt-arrow" size={15} aria-hidden />
      <strong>验收依据</strong><Result status={status} />
      <span className="tf-receipt-note">{status === 'passed' ? checks.length + ' 项已核对' : safeTrace(reason)}</span>
    </summary>
    <ul aria-label="逐项验收结果">
      {checks.map(check => <li key={check.id}>
        <Result status={check.status} />
        <span>{safeTrace(check.label)}</span>
        <span className="tf-receipt-detail">{safeTrace(check.detail)}</span>
      </li>)}
    </ul>
    {verifier && <div className="tf-receipt-by">核验方　{verifier}</div>}
    {Boolean(receipt.clauseIds?.length) && <div className="tf-receipt-versions" aria-label="关联条款">
      <span>关联条款</span>{receipt.clauseIds?.map(id => <code key={id}>{id}</code>)}
    </div>}
    <div className="tf-receipt-versions" aria-label="版本标识">
      {versions.map(([name, hash]) => hash && <span key={name}>{name} <code title={hash}>{hash.slice(0, 12)}</code></span>)}
    </div>
  </details>;
}
