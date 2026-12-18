import { Component, type ReactNode } from 'react';
import { StudioEmbedded } from '../studio/App';
import type { StudioViewId } from '../studio/types';

class StudioBoundary extends Component<{ children: ReactNode; onFallback: () => void }, { error: string }> {
  state = { error: '' };
  static getDerivedStateFromError(err: Error) {
    return { error: err?.message || '工作台视图加载异常' };
  }
  render() {
    if (this.state.error) {
      return (
        <div className="studioFallback">
          <strong>工作台视图暂时无法渲染</strong>
          <p>{this.state.error}</p>
          <button type="button" className="minor" onClick={this.props.onFallback}>
            返回对话模式
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

export function StudioMode({
  initialView = 'overview',
  onFallback,
}: {
  initialView?: StudioViewId;
  onFallback: () => void;
}) {
  return (
    <div className="deskStudioHost" data-testid="desktop-studio-mode">
      <StudioBoundary onFallback={onFallback}>
        <StudioEmbedded initialView={initialView} />
      </StudioBoundary>
    </div>
  );
}
