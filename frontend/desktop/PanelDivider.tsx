import { useRef } from 'react';

type Props = { width?: number; onChange: (width?: number) => void };

export function PanelDivider({ width, onChange }: Props) {
  const drag = useRef<{ x: number; start: number } | null>(null);
  const adjust = (target: HTMLElement, value: number) => {
    const available = target.parentElement!.getBoundingClientRect().width - 412;
    onChange(Math.max(320, Math.min(available, Math.round(value))));
  };
  return <div role="separator" aria-orientation="vertical" tabIndex={0}
    aria-label="调整工程面板宽度" aria-valuemin={320} aria-valuemax={window.innerWidth}
    aria-valuenow={width || Math.round(window.innerWidth * 0.35)}
    title="拖动调整宽度，双击恢复默认"
    className="panelDivider"
    onPointerDown={e => {
      if (e.button !== 0) return;
      e.currentTarget.setPointerCapture(e.pointerId);
      drag.current = { x: e.clientX, start: e.currentTarget.nextElementSibling!.getBoundingClientRect().width };
    }}
    onPointerMove={e => {
      if (drag.current) adjust(e.currentTarget, drag.current.start + drag.current.x - e.clientX);
    }}
    onLostPointerCapture={() => { drag.current = null; }}
    onDoubleClick={() => onChange()}
    onKeyDown={e => {
      if (e.key === 'Home') onChange();
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        adjust(e.currentTarget, e.currentTarget.nextElementSibling!.getBoundingClientRect().width + (e.key === 'ArrowLeft' ? 24 : -24));
      }
    }} />;
}
