import { useEffect, useMemo, useState } from 'react';
import { ArrowLeft, File, FileText, Image, Search, Sheet as SheetIcon } from 'lucide-react';
import { reason } from '../bridge';
import { humanSize, kinds, nameOf, type Entry, type FileContent, type Inventory, type Request } from './types';
import type { Configure, Sheet } from './types';

const fieldNames = {
  title: '标题',
  year: '年份或日期',
  category: '分组',
  quote: '正文或摘录',
  image: '图片文件名',
  person: '人物',
  place: '地点',
  alias: '别名',
  event: '事件编号',
};
function Columns({ config, fileId, sheet }: { config: Configure; fileId: string; sheet: Sheet }) {
  const { mappings, setMappings } = config;
  const existing = mappings.find((m) => m.fileId === fileId && m.sheet === sheet.name);
  const rest = mappings.filter((m) => m !== existing);
  const update = (role: string, value: string) => {
    const fields = { ...existing?.fields };
    if (value === '@auto') delete fields[role];
    else fields[role] = value;
    setMappings?.(Object.keys(fields).length ? [...rest, { fileId, sheet: sheet.name, fields }] : rest);
  };
  return (
    <details className="mf-fields">
      <summary>字段对应 · {existing ? Object.keys(existing.fields).length + ' 处调整' : '自动识别'}</summary>
      <p>
        {setMappings ? '可以选择每一列的用途，调整只对本次任务生效。' : '本次任务使用的字段。新建创作后可以调整。'}
      </p>
      {Object.entries(fieldNames).map(([role, name]) => (
        <label key={role}>
          {name}
          <select
            aria-label={'字段 · ' + name}
            value={existing?.fields[role] ?? '@auto'}
            disabled={!setMappings}
            onChange={(e) => update(role, e.target.value)}
          >
            <option value="@auto">自动 · {sheet.suggested[role] || '未识别'}</option>
            <option value="">不使用</option>
            {sheet.publicColumns.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </label>
      ))}
      {existing && setMappings && (
        <button className="mf-link" onClick={() => setMappings(rest)}>
          恢复本表自动识别
        </button>
      )}
    </details>
  );
}
function Contents({ data, config, fileId }: { data: FileContent; config: Configure; fileId: string }) {
  if (data.url) return <img className="mf-photo" src={data.url} alt="原图预览" />;
  if (data.sheets)
    return (
      <>
        {data.sheets.map((s, i) => (
          <div key={i}>
            <h4>
              {s.name || '数据表'} · {s.total} 行
            </h4>
            <Columns {...{ config, fileId, sheet: s }} />
            <small>预览前 50 行、前 20 列</small>
            <div className="mf-sheet">
              <table>
                <thead>
                  <tr>
                    <th>行</th>
                    {s.columns.map((c, n) => (
                      <th key={n}>{c}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {s.rows.map((r, n) => (
                    <tr key={n}>
                      <th>{r.number}</th>
                      {r.cells.map((v, k) => (
                        <td key={k}>{v}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ))}
      </>
    );
  return (
    <>
      {data.chars != null && <small>共 {data.chars} 字 · 节选</small>}
      <pre>{data.text}</pre>
    </>
  );
}

export function ReadFile({
  file,
  source,
  send,
  runId,
  back,
  config,
}: {
  file: Entry;
  source: string;
  send: Request;
  runId?: string;
  back: () => void;
  config: Configure;
}) {
  const [data, setData] = useState<FileContent>();
  useEffect(() => {
    let current = true;
    setData(undefined);
    void send<FileContent>('read', { fileId: file.id, source, runId })
      .then((value) => current && setData(value))
      .catch((e) => current && setData({ text: reason(e) }));
    return () => {
      current = false;
    };
  }, [send, source, file.id, runId]);
  return (
    <div className="mf-read">
      <button onClick={back} className="mf-back">
        <ArrowLeft />
        文件清单
      </button>
      <h3>{nameOf(file.path)}</h3>
      <small>
        {file.path} · {humanSize(file.size)}
      </small>
      {data ? <Contents data={data} config={config} fileId={file.id} /> : <p>正在核对文件版本…</p>}
      <details>
        <summary>文件指纹</summary>
        <code>SHA-256 · {file.hash}</code>
      </details>
    </div>
  );
}

function FileRow({ entry, open }: { entry: Entry; open: () => void }) {
  const Icon =
    entry.kind === 'image' ? Image : entry.kind === 'table' ? SheetIcon : entry.kind === 'text' ? FileText : File;
  return (
    <button className="mf-file" onClick={open} title={entry.path}>
      <Icon className={'mf-' + entry.kind} />
      <span>{nameOf(entry.path)}</span>
      <small>{humanSize(entry.size)}</small>
    </button>
  );
}

export function Sources({
  scan,
  send,
  runId,
  fileId,
  select,
  config,
}: {
  scan: Inventory;
  send: Request;
  runId?: string;
  fileId?: string;
  select: (id?: string) => void;
  config: Configure;
}) {
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState('');
  const [limit, setLimit] = useState(80);
  const filtered = useMemo(
    () =>
      scan.entries.filter(
        (f) => (!kind || f.kind === kind) && f.path.toLowerCase().includes(query.trim().toLowerCase()),
      ),
    [scan, kind, query],
  );
  const file = scan.entries.find((v) => v.id === fileId);
  if (file)
    return (
      <ReadFile file={file} source={scan.digest} send={send} runId={runId} back={() => select()} config={config} />
    );
  return (
    <div className="mf-sources">
      <div className="mf-search">
        <Search />
        <input
          placeholder="搜索文件或子目录"
          aria-label="搜索资料"
          type="search"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setLimit(80);
          }}
        />
        <select
          aria-label="资料类型"
          value={kind}
          onChange={(e) => {
            setKind(e.target.value);
            setLimit(80);
          }}
        >
          <option value="">全部类型</option>
          {Object.entries(kinds).map(([id, label]) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </select>
      </div>
      <div className="mf-row mf-count">
        <span>
          {filtered.length} / {scan.entries.length} 份
        </span>
        <span>{humanSize(scan.bytes)}</span>
      </div>
      <details className="mf-excluded">
        <summary>
          跳过 {scan.ignored.length + scan.protectedCount} 项 · {scan.digest.slice(0, 10)}
        </summary>
        {scan.protectedCount > 0 && <p>另有 {scan.protectedCount} 项受保护或临时文件，未读取内容。</p>}
        {scan.ignored.slice(0, 80).map((f, i) => (
          <p key={i}>
            {f.path} · {f.reason}
          </p>
        ))}
        <code>资料版本 · {scan.digest}</code>
      </details>
      {filtered.slice(0, limit).map((entry) => (
        <FileRow key={entry.id} entry={entry} open={() => select(entry.id)} />
      ))}
      {filtered.length === 0 && <p>没有符合条件的文件。</p>}
      {filtered.length > limit && (
        <button className="mf-more" onClick={() => setLimit((v) => v + 80)}>
          加载更多 · 还剩 {filtered.length - limit} 份
        </button>
      )}
    </div>
  );
}
