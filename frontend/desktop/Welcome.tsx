import { useState } from 'react';
import { ArrowUpRight, BookOpen, FileSearch, ChartNoAxesCombined, FolderGit2, Code2, ListFilter, RefreshCw, Images } from 'lucide-react';
import { BrandMark } from '../studio/Sidebar';

const ideas = [
  {icon:FileSearch,label:'资料梳理',text:'阅读一个文件夹，理清它的内容和关联',prompt:'先看看我选的文件夹，说明主要内容、文件之间的关系和需要核对的地方。只做分析，附上引用的相对路径。'},
  {icon:ChartNoAxesCombined,label:'数据核对',text:'找出表格里的重复记录，导出核对清单',prompt:'检查目录内的表格，找出疑似重复记录，把原文件、行号、重复依据整理成 CSV。保留原始数据，核对输出行数。'},
  {icon:Code2,label:'项目改进',text:'帮我定位一个项目问题，给出可验证的修复',prompt:'检查所选项目，先理清运行入口，定位影响使用的具体问题。说明证据和修复方案，涉及仓库修改时提交开发提案。'},
  {icon:Images,label:'整理展览',text:'用现有图文资料制作可浏览的离线展览',prompt:'阅读目录中的原始资料，使用离线展览工具，制作能按时间查找、浏览作品和追溯来源的展览。'},
  {icon:BookOpen,label:'课程笔记',text:'从课程笔记中提取知识点，编一份自测题',prompt:'把课程笔记整理成一份复习提纲，给出原文位置，再用单独一个 Markdown 文件出五道自测题，答案放在文末。'},
  {icon:ListFilter,label:'交互页面',text:'为我的计划制作一页能勾选的交互清单',prompt:'做一个离线可用的七天学习计划页，支持添加任务、勾选完成、按日期筛选并显示进度。请实测交互。'},
];

export function Welcome({ loading, repo }: { loading: boolean; repo?: string }) {
  return (
    <div className="welcome">
      <div className="mark" aria-hidden="true">
        <svg viewBox="0 0 104 44" className="routeArt">
          <path d="M0 6h38c16 0 15 16 31 16h35M20 22h32M0 38h42c14 0 14-16 27-16" />
          <circle cx="28" cy="6" r="3" /><circle cx="15" cy="22" r="3" /><circle cx="36" cy="38" r="3" />
        </svg>
        <BrandMark />
        <svg viewBox="0 0 104 44" className="routeArt">
          <path d="M0 22h104" /><circle cx="37" cy="22" r="3" /><circle cx="64" cy="22" r="3" /><circle cx="90" cy="22" r="3" />
        </svg>
      </div>
      <h1>{loading ? '正在连接本机工作台…' : repo ? '想在这个目录里做什么？' : '今天想完成什么？'}</h1>
      {repo && <span className="repoHint"><FolderGit2 />{repo}</span>}
    </div>
  );
}

export function Ideas({ onPick }: { onPick: (prompt: string) => void }) {
  const [offset, setOffset] = useState(0);
  return (
    <div className="ideas">
      <div className="ideasHead">
        <span>试试这些想法</span>
        <button onClick={() => setOffset((offset + 3) % ideas.length)}><RefreshCw />换一组</button>
      </div>
      {ideas.slice(offset, offset + 3).map(({ icon: Icon, label, text, prompt }, i) => (
        <button key={label} className={'idea idea' + i} type="button" title={prompt} onClick={() => onPick(prompt)}>
          <Icon /><span>{text}</span><ArrowUpRight />
        </button>
      ))}
    </div>
  );
}
