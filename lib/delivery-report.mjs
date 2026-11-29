import { readWebArchiveEntries } from './web-archive.mjs';
import { deliveryColdStartCommand } from './delivery-gates.mjs';
export {
  evaluateDeliveryGates,
  GATE_LABELS,
  renderDeliveryReportHtml,
  renderDeliveryReportMarkdown,
} from './delivery-gates.mjs';

function classifyArchiveFile(filePath) {
  if (filePath.startsWith('delivery/')) return 'delivery';
  if (filePath === 'server.mjs' || filePath === 'package.json' || filePath.startsWith('runtime/')) return 'runtime';
  return 'source';
}

/**
 * Safely parses a delivery ZIP archive into a read-only manifest summary
 * for UI inspection and offline audit reports.
 */
export function inspectDeliveryManifest(buffer, filename = '') {
  const { entries, archiveHash } = readWebArchiveEntries(buffer);
  const rawManifest = entries.get('delivery/manifest.json')?.content;
  if (!rawManifest) throw new Error('源码包缺少 delivery/manifest.json。');
  const manifest = JSON.parse(rawManifest);
  if (manifest?.version !== 1 || !Array.isArray(manifest.files) || !manifest.binding) {
    throw new Error('交付清单格式无效或版本不受支持。');
  }

  const files = manifest.files.map(file => {
    const actual = entries.get(file.path);
    if (!actual || actual.bytes !== file.bytes || actual.sha256 !== file.sha256) {
      throw new Error(`交付包文件校验不一致：${file.path}`);
    }
    return {
      path: file.path,
      bytes: file.bytes,
      sha256: file.sha256,
      category: classifyArchiveFile(file.path),
    };
  }).sort((a, b) => a.path.localeCompare(b.path));

  const counts = { source: 0, runtime: 0, delivery: 0 };
  let totalBytes = 0;
  for (const file of files) {
    counts[file.category] += 1;
    totalBytes += file.bytes;
  }

  return {
    version: manifest.version,
    profileId: String(manifest.profileId || 'planned-web-v1'),
    archiveHash,
    sourceHash: String(manifest.sourceHash || manifest.binding.sourceHash || ''),
    totalFiles: files.length,
    totalBytes,
    counts,
    binding: { ...manifest.binding },
    files,
    verifyCommand: deliveryColdStartCommand(filename),
  };
}
