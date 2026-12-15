import type { Job } from './types';
const minimums = [
  ['minRows', '至少几条记录'],
  ['minImages', '至少几张不同图片'],
  ['minQuotes', '至少几条摘录'],
] as const;

export type Draft = {
  source?: string;
  minRows?: string;
  minImages?: string;
  minQuotes?: string;
  timeline?: boolean;
  groups?: boolean;
  column?: string;
  value?: string;
};

export function fromJob(job?: Job): Draft {
  const c = job?.criteria;
  if (!c) return {};
  const draft: Draft = {
    source: c.source,
    timeline: c.timeline,
    groups: c.groups,
    column: c.total?.column,
    value: c.total?.value.toString(),
  };
  for (const [key] of minimums) if (c[key]) draft[key] = String(c[key]);
  return draft;
}

export function acceptance(draft: Draft) {
  const { source, column, value, timeline, groups } = draft;
  const fields: Record<string, unknown> = {};
  for (const [key] of minimums) if (draft[key]) fields[key] = Number(draft[key]);
  if (timeline) fields.timeline = true;
  if (groups) fields.groups = true;
  if (source?.trim()) fields.source = source.trim();
  if (column?.trim() || value) fields.total = { column: column?.trim(), value: value ? Number(value) : null };
  return fields;
}

export function Criteria({ draft, change }: { draft: Draft; change: (draft: Draft) => void }) {
  const count = Object.keys(acceptance(draft)).length;
  return (
    <details className="mf-criteria">
      <summary>
        验收条件 <small>{count ? count + ' 项已设定' : '可选'}</small>
      </summary>
      <p>留空的项目不做额外要求。工作台先核对资料，再把结果同成品逐项比较。条件未满足时暂停交付。</p>
      <div className="mf-thresholds">
        {minimums.map(([key, label]) => (
          <label key={key}>
            {label}
            <input
              type="number"
              min="1"
              max="30000"
              step="1"
              placeholder="不限"
              value={draft[key] || ''}
              onChange={(e) => change({ ...draft, [key]: e.target.value })}
            />
          </label>
        ))}
      </div>
      <label className="mf-necessary">
        必须收录的文件
        <input
          placeholder="文件名或相对路径，须能读取内容"
          maxLength={256}
          value={draft.source || ''}
          onChange={(e) => change({ ...draft, source: e.target.value })}
        />
      </label>
      <div className="mf-totals">
        <label>
          对账列名
          <input
            placeholder="如 借出次数"
            maxLength={90}
            value={draft.column || ''}
            onChange={(e) => change({ ...draft, column: e.target.value })}
          />
        </label>
        <label>
          预期合计
          <input
            type="number"
            step="any"
            placeholder="如 120"
            value={draft.value || ''}
            onChange={(e) => change({ ...draft, value: e.target.value })}
          />
        </label>
      </div>
      <label>
        <input
          type="checkbox"
          checked={!!draft.timeline}
          onChange={(e) => change({ ...draft, timeline: e.target.checked })}
        />
        可按年浏览，至少两个有效年份
      </label>
      <label>
        <input
          type="checkbox"
          checked={!!draft.groups}
          onChange={(e) => change({ ...draft, groups: e.target.checked })}
        />
        可按类别比较同一指标，至少两组
      </label>
      {count > 0 && (
        <button onClick={() => change({})} className="mf-link">
          清空验收条件
        </button>
      )}
    </details>
  );
}
