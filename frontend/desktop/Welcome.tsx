import { Code2, FileSearch, FolderGit2, Globe, Wrench } from 'lucide-react';
import { HanserMark } from './HanserMark';

const quickPrompts = [
  {
    icon: FileSearch,
    label: '理清项目结构',
    prompt: '帮我阅读当前目录的代码结构，说明主要入口和核心模块。',
  },
  {
    icon: Code2,
    label: '实现一个功能',
    prompt: '帮我写一个简洁的待办与笔记 Web 应用，支持本地持久化。',
  },
  {
    icon: Wrench,
    label: '排查并修复问题',
    prompt: '检查项目里的报错或失败测试，定位原因并直接给出修复方案。',
  },
  {
    icon: Globe,
    label: '制作交互页面',
    prompt: '帮我做一个七天学习计划单页应用，支持添加、勾选完成和筛选。',
  },
];

export function Welcome({ loading, repo }: { loading: boolean; repo?: string }) {
  return (
    <div className="welcome harnessWelcome">
      <HanserMark size={38} />
      <h1>{loading ? '正在连接…' : repo ? `在 ${repo} 里做点什么？` : '今天想完成什么？'}</h1>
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
