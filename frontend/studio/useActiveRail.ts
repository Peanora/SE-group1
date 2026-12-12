import { useEffect, useRef } from 'react';

// Keep the current step visible when the viewport or the selected view changes.
// Scroll only this navigation strip so the main document keeps its position.
export function useActiveRail(selection: string, enabled = true) {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    const rail = ref.current;
    const item = rail?.querySelector<HTMLElement>('[aria-current]');
    if (!enabled || !rail || !item) return;
    const center = () => {
      const { width, left } = rail.getBoundingClientRect();
      if (!width || rail.scrollWidth <= rail.clientWidth) return;
      const child = item.getBoundingClientRect();
      rail.scrollLeft += child.left - left - (width - child.width) / 2;
    };
    center();
    const observer = new ResizeObserver(center);
    observer.observe(rail);
    observer.observe(item);
    return () => observer.disconnect();
  }, [selection, enabled]);
  return ref;
}
