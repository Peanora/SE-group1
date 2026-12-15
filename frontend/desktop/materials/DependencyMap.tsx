import { useEffect, useMemo, useRef } from 'react';
import { Check, CircleAlert, Hand, LoaderCircle } from 'lucide-react';
import { states, type Ticket } from './types';

function position(tasks: Ticket[]) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const levels = new Map<string, number>();
  function rank(t: Ticket): number {
    const saved = levels.get(t.id);
    if (saved !== undefined) return saved;
    const prior = t.deps.map((id) => byId.get(id)).filter((v): v is Ticket => !!v);
    const value = prior.length ? 1 + Math.max(...prior.map(rank)) : 0;
    levels.set(t.id, value);
    return value;
  }
  const rows = new Map<number, Ticket[]>();
  for (const t of tasks) {
    const row = rank(t);
    rows.set(row, [...(rows.get(row) ?? []), t]);
  }
  const width = 172 * Math.max(...Array.from(rows.values(), (row) => row.length)) + 40;
  const points = new Map<string, { x: number; y: number }>();
  for (const [level, tickets] of rows) {
    tickets.forEach((t, i) =>
      points.set(t.id, { x: width / 2 + 172 * (i - (tickets.length - 1) / 2), y: level * 106 + 52 }),
    );
  }
  const edges = tasks.flatMap((t) =>
    t.deps.map((from, i) => {
      const a = points.get(from)!,
        b = points.get(t.id)!;
      const path =
        b.y - a.y > 108
          ? 'M' +
            a.x +
            ' ' +
            (a.y + 30) +
            ' V' +
            (a.y + 44) +
            ' H' +
            (12 + (i % 3) * 5) +
            ' V' +
            (b.y - 44) +
            ' H' +
            b.x +
            ' V' +
            (b.y - 30)
          : 'M' +
            a.x +
            ' ' +
            (a.y + 30) +
            ' C' +
            a.x +
            ' ' +
            (a.y + 64) +
            ' ' +
            b.x +
            ' ' +
            (b.y - 64) +
            ' ' +
            b.x +
            ' ' +
            (b.y - 30);
      return { from, to: t.id, path };
    }),
  );
  return { width, height: rows.size * 106, points, edges };
}

export function DependencyMap({
  tasks,
  active,
  inspect,
}: {
  tasks: Ticket[];
  active: string;
  inspect: (id: string) => void;
}) {
  const { width, height, points, edges } = useMemo(() => position(tasks), [tasks]);
  const view = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = view.current;
    if (node) node.scrollLeft = (node.scrollWidth - node.clientWidth) / 2;
  }, [width]);
  return (
    <>
      <p className="mf-map-note">由上到下查看依赖，同层任务可以独立处理。点一步，查看它的输入和验收依据。</p>
      <div ref={view} className="mf-map" tabIndex={0} aria-label="任务依赖图">
        <div style={{ width, height }}>
          <svg aria-hidden="true" viewBox={'0 0 ' + width + ' ' + height} width={width} height={height}>
            {edges.map((edge) => (
              <path
                key={edge.from + ':' + edge.to}
                d={edge.path}
                className={[edge.from, edge.to].includes(active) ? 'mf-highlight' : ''}
              />
            ))}
          </svg>
          {tasks.map((t) => {
            const { x, y } = points.get(t.id)!;
            const Icon =
              t.status === 'completed'
                ? Check
                : t.status === 'failed'
                  ? CircleAlert
                  : t.status === 'waiting'
                    ? Hand
                    : t.status === 'running'
                      ? LoaderCircle
                      : null;
            return (
              <button
                key={t.id}
                data-state={t.status}
                aria-pressed={active === t.id}
                title={t.title + ' · ' + states[t.status]}
                style={{ left: x - 78, top: y - 30 }}
                onClick={() => inspect(t.id)}
              >
                <b>
                  {Icon && <Icon className={t.status === 'running' ? 'spin' : ''} />}
                  {t.title}
                </b>
                <small>
                  {t.owner} · {states[t.status]}
                </small>
              </button>
            );
          })}
        </div>
      </div>
    </>
  );
}
