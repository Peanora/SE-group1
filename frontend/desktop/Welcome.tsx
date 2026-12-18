import { Code2, FileSearch, FolderGit2, Globe, Table2 } from 'lucide-react';
import { HanserMark } from './HanserMark';

const quickPrompts = [
  {
    icon: Code2,
    label: '构建全栈 Web 应用',
    prompt: '帮我设计并实现一个团队周报与待办协作 Web 应用，先确认核心需求，再自动拆解开发并实测验收。',
  },
  {
    icon: FileSearch,
    label: '诊断当前目录代码',
    prompt: '检查所选项目，理清运行入口与核心模块，定位具体问题并给出可验证的修复方案。',
  },
  {
    icon: Globe,
    label: '制作交互网页',
    prompt: '做一个七天学习计划交互网页，支持添加任务、勾选完成、按日期筛选并实测交互。',
  },
  {
    icon: Table2,
    label: '分析表格并导出清单',
    prompt: '检查目录内的表格，找出异常或重复记录，整理成 CSV 并核对输出行数。',
  },
];

export function Welcome({ loading, repo }: { loading: boolean; repo?: string }) {
  return (
    <div className="welcome harnessWelcome">
      <HanserMark size={40} />
      <h1>{loading ? '正在连接…' : repo ? '想在这个目录里做什么？' : '今天想完成什么？'}</h1>
      {repo && (
        <span className="repoHint">
          <FolderGit2 />
          {repo}
        </span>
      )}
    </div>
  );
}

export function Ideas({ onPick }: { onPick: (prompt: string) => void }) {
  return (
    <div className="harnessQuickRow" aria-label="快捷示例">
      {quickPrompts.map(({ icon: Icon, label, prompt }) => (
        <button key={label} type="button" className="harnessQuickChip" onClick={() => onPick(prompt)}>
          <Icon />
          <span>{label}</span>
        </button>
      ))}
    </div>
  );
}
