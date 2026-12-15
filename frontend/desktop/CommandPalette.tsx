import { useEffect, useRef, useState } from 'react';
import { CornerDownLeft, Folder, Search, type LucideIcon } from 'lucide-react';
import type { ProjectSummary } from '../studio/types';

export type CommandItem = { label: string; icon: LucideIcon; keys?: string; run: () => void };
type Props = {
  commands: CommandItem[];
  projects: ProjectSummary[];
  onProject: (id: string) => void;
  dismiss: () => void;
};

export function CommandPalette({ commands, projects, onProject, dismiss }: Props) {
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const q = query.trim().toLowerCase();
  const matches = (v: string) => v.toLowerCase().includes(q);
  const folders = projects.filter(p => matches(p.name)).map(p => ({
    label: p.name, icon: Folder, keys: '项目', run: () => onProject(p.id),
  }));
  const actions = commands.filter(c => matches(c.label));
  const items: CommandItem[] = q ? [...folders, ...actions] : [...actions, ...folders];
  const execute = (item?: CommandItem) => {
    if (!item) return;
    dismiss();
    item.run();
  };
  useEffect(() => {
    list.current?.children[selected]?.scrollIntoView({ block: 'nearest' });
  }, [selected]);
  return (
    <div className="shade commandShade" onMouseDown={e => { if (e.target === e.currentTarget) dismiss(); }}>
      <section className="commandPalette" role="dialog" aria-modal="true" aria-label="搜索项目与命令">
        <label>
          <Search />
          <input autoFocus aria-label="筛选项目" placeholder="搜索项目或执行命令…" role="combobox"
            aria-expanded="true" aria-controls="commandItems" aria-activedescendant={items[selected] ? 'cmd-' + selected : undefined}
            value={query} onChange={e => { setQuery(e.target.value); setSelected(0); }}
            onKeyDown={e => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === 'Escape') dismiss();
              if (e.key === 'Enter') execute(items[selected]);
              if (items.length && ['ArrowUp', 'ArrowDown'].includes(e.key)) {
                e.preventDefault();
                setSelected((selected + (e.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length);
              }
              if (e.key === 'Tab') e.preventDefault();
            }}
          />
          <kbd>Esc</kbd>
        </label>
        <div ref={list} role="listbox" id="commandItems" className="commandItems">
          {items.map(({ label, icon: Icon, keys }, i) => (
            <button key={label + i} type="button" role="option" id={'cmd-' + i} tabIndex={-1}
              aria-selected={selected === i} onMouseMove={() => setSelected(i)}
              onMouseDown={e => e.preventDefault()} onClick={() => execute(items[i])}>
              <Icon /><span>{label}</span>{keys && <small>{keys}</small>}
            </button>
          ))}
          {!items.length && <p>没有找到匹配的项目或命令</p>}
        </div>
        <div className="commandHelp"><span>↑ ↓ 选择</span><span><CornerDownLeft /> 确认</span></div>
      </section>
    </div>
  );
}
