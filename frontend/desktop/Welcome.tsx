import { useState } from 'react';
import {
  ArrowUpRight,
  BookOpen,
  FileSearch,
  ChartNoAxesCombined,
  FolderGit2,
  Code2,
  ListFilter,
  RefreshCw,
  Images,
} from 'lucide-react';
import { HanserMark } from './HanserMark';

const ideas = [
  {
    icon: Code2,
    label: '全栈构建',
    text: '从零设计并交付一个带前后端和实测的 Web 应用',
    prompt:
      '帮我设计并实现一个简洁实用的团队周报与待办协作 Web 应用，先和我确认核心需求，再自动拆解开发并实测验收。',
  },
  {
    icon: FileSearch,
    label: '代码诊断',
    text: '阅读当前项目目录，定位问题并给出可验证修复',
    prompt:
      '检查所选项目，先理清运行入口与核心模块，定位影响使用的具体问题。说明证据和修复方案，涉及仓库修改时提交开发提案。',
  },
  {
    icon: ChartNoAxesCombined,
    label: '数据核对',
    text: '分析目录里的表格资料，找出异常并导出清单',
    prompt:
      '检查目录内的表格，找出疑似重复记录，把原文件、行号、重复依据整理成 CSV。保留原始数据，核对输出行数。',
  },
  {
    icon: ListFilter,
    label: '交互页面',
    text: '制作一页可勾选筛选的离线交互工具页',
    prompt:
      '做一个离线可用的七天学习计划页，支持添加任务、勾选完成、按日期筛选并显示进度。请实测交互。',
  },
  {
    icon: Images,
    label: '离线展览',
    text: '把现有图文资料编排成可溯源的离线展览',
    prompt:
      '阅读目录中的原始资料，使用离线展览工具，制作能按时间查找、浏览作品和追溯来源的展览。',
  },
  {
    icon: BookOpen,
    label: '知识提纲',
    text: '从文档笔记中提炼核心脉络并生成自测题',
    prompt:
      '把课程笔记整理成一份复习提纲，给出原文位置，再用单独一个 Markdown 文件出五道自测题，答案放在文末。',
  },
];

export function Welcome({ loading, repo }: { loading: boolean; repo?: string }) {
  return (
    <div className="welcome hanserWelcome">
      <div className="hanserHeroBadge" aria-hidden="true">
        <div className="hanserHeroGlow" />
        <HanserMark variant="hero" size={76} />
      </div>
      <div className="hanserHeroWordmark" aria-hidden="true">
        <strong>HANSER</strong>
        <span>Agent-Native Software Engineering &amp; Release</span>
      </div>
      <h1>{loading ? '正在连接本机工作台…' : repo ? '想在这个目录里做什么？' : '今天想完成什么？'}</h1>
      <p className="hanserHeroSub">
        {repo
          ? '直接对话即可分析代码、编排任务、实测验证并查看文件与改动。'
          : '用自然语言描述想法，在对话中完成规划、协作开发、实测与交付。'}
      </p>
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
  const [offset, setOffset] = useState(0);
  return (
    <div className="ideas hanserIdeas">
      <div className="ideasHead">
        <span>试试直接说</span>
        <button type="button" onClick={() => setOffset((offset + 3) % ideas.length)}>
          <RefreshCw />
          换一组
        </button>
      </div>
      <div className="ideaGrid">
        {ideas.slice(offset, offset + 3).map(({ icon: Icon, label, text, prompt }, i) => (
          <button
            key={label}
            className={'idea ideaCard idea' + i}
            type="button"
            title={prompt}
            onClick={() => onPick(prompt)}
          >
            <div className="ideaCardTop">
              <span className="ideaIconWrap">
                <Icon />
              </span>
              <strong>{label}</strong>
              <ArrowUpRight className="ideaArrow" />
            </div>
            <span className="ideaCardText">{text}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
