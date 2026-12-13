import type { RtmReport, RtmRow } from './types';

export const isNfr = (row: RtmRow) => row.isNfr === true || row.priority === 'NFR';
export const verifiedCount = (rows: RtmRow[]) => rows.filter(row => row.status === 'verified').length;
export const resultLabel = (row: RtmRow) => {
  if (row.status === 'verified') return '已验证';
  if (row.status === 'failed') return '失败';
  if (row.status === 'untested') return '未实测';
  if (row.status === 'unmapped_in_spec') return '未入规格';
  return '未覆盖';
};
export const executionDetail = (row: RtmRow) => {
  const prefix = row.reqTitle + ' · ';
  return row.executionSummary?.startsWith(prefix) ? row.executionSummary.slice(prefix.length) : row.executionSummary;
};

export function summarizeCoverage(rtm: RtmReport | null | undefined) {
  const all = rtm?.rows ?? [];
  const functional = all.filter(row => !isNfr(row));
  const nfr = all.filter(isNfr);
  const gaps = all.filter(row => row.status !== 'verified');
  return { all, functional, nfr, gaps };
}
