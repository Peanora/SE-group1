import { FileText, ListChecks, X } from 'lucide-react';
import type { Upload } from './session';

async function encode(file: File): Promise<Upload> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (n) =>
    n.toString(16).padStart(2, '0'),
  ).join('');
  let raw = '';
  for (let i = 0; i < bytes.length; i += 8192) raw += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return { path: file.name, size: bytes.length, hash, data: btoa(raw) };
}

export async function addUploads(uploads: Upload[], files: File[]) {
  if (uploads.length + files.length > 8) throw Error('每轮最多添加 8 个附件，可改用打开目录。');
  let total = uploads.reduce((n, f) => n + f.size, 0);
  const names = new Set(uploads.map((f) => f.path.toLowerCase()));
  for (const file of files) {
    total += file.size;
    if (!file.size || total > 16 * 1024 * 1024) throw Error('附件不可为空，合计最大为 16 MiB。');
    if (names.has(file.name.toLowerCase())) throw Error('已有同名附件，请先移除或重命名。');
    if (/^\.(?:.*)|\.(?:pdf|xls|doc|ppt|zip|exe|key|pem|pfx|dll|db)$/iu.test(file.name))
      throw Error('暂不能读取这个文件，请使用文本、代码、表格、DOCX、PPTX 或常用图片。');
    names.add(file.name.toLowerCase());
  }
  return [...uploads, ...(await Promise.all(files.map(encode)))];
}

export function Attachments({
  files,
  remove,
  toggleTest,
}: {
  files: { path: string; size: number; acceptance?: boolean }[];
  remove?: (name: string) => void;
  toggleTest?: (name: string) => void;
}) {
  if (!files.length) return null;
  return (
    <div className="agentAttachments">
      {files.map((f) => (
        <span key={f.path} title={f.path}>
          {f.acceptance ? <ListChecks /> : <FileText />}
          <b>{f.path}</b>
          <small>{f.size < 1024 ? f.size + ' B' : (f.size / 1024).toFixed(1) + ' KB'}</small>
          {toggleTest && /\.(?:[cm]?[jt]s|py)$/iu.test(f.path) ? (
            <button
              type="button"
              className="attachmentTest"
              aria-pressed={!!f.acceptance}
              aria-label={'用作验收 ' + f.path}
              title="使用此文件里的 node:test 或 unittest 测试核对最终交付副本。测试失败会退回修改。"
              onClick={() => toggleTest(f.path)}
            >
              {f.acceptance ? '已选作验收' : '用作验收'}
            </button>
          ) : f.acceptance ? (
            <small className="attachmentTest">验收测试</small>
          ) : null}
          {remove && (
            <button title={'移除 ' + f.path} onClick={() => remove(f.path)}>
              <X />
            </button>
          )}
        </span>
      ))}
    </div>
  );
}
