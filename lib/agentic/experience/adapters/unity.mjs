import path from 'node:path';
import { defineAdapter } from './common.mjs';

function player(row,context) {
  if (row.smoke!=='window-rendered' || !row.frameSha256 || !row.dir) return row;
  const stale=context.candidateCommit && row.commit!==context.candidateCommit;
  return {...row,captureSource:'visible_window_composited',artifacts:[{type:'screenshot',
    path:path.join(row.dir,'first-frame.png'),sha256:row.frameSha256,captureSource:'visible_window_composited'}],
    ...(stale ? {verdict:'invalidated',invalidationReason:'candidate_commit_mismatch'} : {verdict:row.verdict || 'pass'})};
}

export const unityAdapter=defineAdapter('unity','unity','visible_window_composited',player);
export default unityAdapter;
