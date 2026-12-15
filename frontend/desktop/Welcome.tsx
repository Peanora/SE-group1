import { useState } from 'react';
import { ArrowUpRight, BookOpen, CalendarDays, ChartNoAxesCombined, FolderGit2, KanbanSquare, ListFilter, RefreshCw, Tags } from 'lucide-react';
import { BrandMark } from '../studio/Sidebar';

const ideas = [
  { icon: CalendarDays, label: '活动报名', text: '开发校园活动报名系统，支持名额限制和候补',
    prompt: '做一个校园活动报名系统。管理员可发布活动、设置名额和导出名单。学生能报名、取消和进入候补，取消时名额按候补顺序递补。' },
  { icon: KanbanSquare, label: '工单看板', text: '搭建研发看板，按进度、负责人和优先级管理工单',
    prompt: '做一个研发工单看板，按待处理、开发中、待验收、已完成分列。允许拖动工单、指派处理人、按优先级筛选，记录每次状态变更。' },
  { icon: ChartNoAxesCombined, label: '数据分析', text: '导入 CSV 账单，按月和消费类别展示支出趋势',
    prompt: '帮我做一个个人账单分析工具，支持导入 CSV，校验日期和金额，展示每月支出趋势、类别占比和可筛选明细。' },
  { icon: BookOpen, label: '投稿系统', text: '制作期刊投稿平台，记录每次退修、重投和回执',
    prompt: '做一个校园期刊投稿系统，支持初稿提交、编辑退修意见、修改稿重投，每次提交生成独立回执。' },
  { icon: Tags, label: '书签收藏', text: '创建带标签和全文搜索的个人书签库',
    prompt: '做一个本地个人书签库，可添加链接和备注，标记收藏，按标签组合筛选，搜索标题与备注，支持导出 JSON。' },
  { icon: ListFilter, label: '库存管理', text: '跟踪设备的借出归还，筛选逾期和待维护记录',
    prompt: '制作实验室设备管理工具。登记设备，按编号借出和归还，展示当前借用人和借用历史，按类别、逾期、待维护状态筛选。' },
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
      <h1>{loading ? '正在连接本机工作台…' : repo ? '这个项目接下来做什么？' : '想做个什么项目？'}</h1>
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
