import { Command, Search } from 'lucide-react';

export interface PaletteCommand {
  group: string;
  label: string;
  hint?: string;
  run: () => void;
}

export function CommandPalette({
  open,
  query,
  commands,
  onQueryChange,
  onClose,
}: {
  open: boolean;
  query: string;
  commands: PaletteCommand[];
  onQueryChange: (val: string) => void;
  onClose: () => void;
}) {
  if (!open) return null;

  return (
    <div className="st-modal-backdrop" role="presentation" onClick={onClose}>
      <div className="st-palette" role="dialog" aria-modal="true" aria-label="全局快速检索" onClick={e => e.stopPropagation()}>
        <div className="st-palette-input-row">
          <Search size={15} />
          <input
            autoFocus
            type="text"
            value={query}
            onChange={e => onQueryChange(e.target.value)}
            placeholder="检索项目、任务节点、运行记录或切换视图…"
          />
          <kbd>ESC</kbd>
        </div>
        <div className="st-palette-list">
          {commands.length === 0 ? (
            <div className="st-palette-empty">未找到匹配项</div>
          ) : commands.map((cmd, idx) => (
            <button
              key={`${cmd.group}-${idx}`}
              type="button"
              className="st-palette-item"
              onClick={() => {
                cmd.run();
                onClose();
              }}
            >
              <span className="st-palette-group">{cmd.group}</span>
              <span className="st-palette-label">{cmd.label}</span>
              {cmd.hint && <span className="st-palette-hint">{cmd.hint}</span>}
            </button>
          ))}
        </div>
        <div className="st-palette-foot">
          <span><Command size={11} /> Ctrl+K 随时唤起</span>
          <span>点击条目立即跳转</span>
        </div>
      </div>
    </div>
  );
}
