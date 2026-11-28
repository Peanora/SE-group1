import { projectWorkflow, reorderWorkflow } from './task-workflow-layout.js';
import { executionVersionEvidence } from './planned-execution.js';
import { projectTaskReview, renderTaskReview } from './task-review-flow.js';
import { renderExpandedFlow, bindExpandedFlow } from './task-expanded-flow.js';

const ORDER_KEY = 'taskflow.workflow.lanes.v2';
const POSITION_KEY = 'taskflow.workflow.positions.v2';
const zoomLabel = zoom => `${Number((zoom * 100).toFixed(zoom < .01 ? 2 : zoom < .1 ? 1 : 0))}%`;
const sizerStyle = (width, height, zoom) => `width:${Math.ceil(width * zoom)}px;height:${Math.ceil(height * zoom)}px`;

function buildGraph(tasks) {
  const dependencies = new Map(tasks.map(task => [task.id, []]));
  const dependants = new Map(tasks.map(task => [task.id, []]));
  for (const task of tasks) {
    for (const id of new Set(task.dependsOn ?? [])) {
      if (!dependants.has(id)) continue;
      dependencies.get(task.id).push(id);
      dependants.get(id).push(task.id);
    }
  }
  return { dependencies, dependants };
}

function reached(graph, root) {
  const queue = [root];
  const ids = new Set(queue);
  for (let index = 0; index < queue.length; index++) {
    for (const id of graph.get(queue[index]) ?? []) {
      if (ids.has(id)) continue;
      ids.add(id);
      queue.push(id);
    }
  }
  return ids;
}

function fallbackCanvas(model, escape) {
  const byId = new Map(model.nodes.map(node => [node.id, node]));
  const frames = model.groups.map(phase => `
    <div class="task-flow-group" data-phase-frame="${escape(phase.id)}" data-flow-group="${escape(phase.id)}"
      data-phase-expanded="${phase.expanded}" data-header-side="${phase.headerSide || 'top'}"
      style="left:${phase.left}px;top:${phase.top}px;width:${phase.width}px;height:${phase.height}px">
      <div class="task-flow-group-heading"><i aria-hidden="true">${String(phase.rank + 1).padStart(2, '0')}</i>
        <strong>${escape(phase.title)}</strong><span>${phase.count} 个${escape(model.groupUnit || '任务')}</span>
      </div>
    </div>`);
  function port(node, side) {
    const { x, y } = node.position, { width: w, height: h } = node;
    if (side === 'top' || side === 'bottom') return [x + w / 2, y + (side === 'bottom' ? h : 0)];
    return [x + (side === 'right' ? w : 0), y + h / 2];
  }
  const paths = model.edges.map(edge => {
    const from = byId.get(edge.source), to = byId.get(edge.target);
    const [x1, y1] = port(from, edge.sourceSide), [x2, y2] = port(to, edge.targetSide);
    const route = edge.viaX != null ? `V${edge.channel} H${edge.viaX} V${edge.targetChannel} H${x2}`
      : edge.channel != null ? `V${edge.channel} H${x2}` : `H${(x1+x2)/2} V${y2}`;
    return `<path d="M${x1} ${y1} ${route} L${x2} ${y2}" fill="none" stroke="currentColor" marker-end="url(#taskflow-end)"/>`;
  });
  const cards = model.nodes.map(node => {
    const { x, y } = node.position;
    const agent = node.kind === 'agent';
    const id = escape(node.taskId);
    return `<button type="button" class="task-fallback-card ${agent ? 'dev-task' : ''} ${escape(node.className)}" style="left:${x}px;top:${y}px;width:${node.width}px;height:${node.height}px" data-focus-key="task-${escape(node.id)}" data-flow-node="${escape(node.id)}" data-phase-id="${escape(node.phaseId)}" data-flow-part="${node.kind}" data-owner-task="${id}" data-task="${id}"${node.card ? ` data-collaboration-node="${id}"` : ''} aria-pressed="${node.selected}" aria-expanded="${node.expanded}"><small>${node.card ? escape(node.card.label) : `${id} · 编码任务`}</small><strong>${escape(node.title)}</strong></button>`;
  });
  return `<div class="task-graph task-flow-surface" data-plan-canvas style="width:${model.width}px;height:${model.height}px;transform:scale(${model.zoom})">${frames.join('')}<svg class="task-edges" width="${model.width}" height="${model.height}" aria-hidden="true"><defs><marker id="taskflow-end" viewBox="0 0 8 8" refX="7" refY="4" orient="auto" markerWidth="6" markerHeight="6"><path d="M0 0L8 4L0 8Z" fill="currentColor"/></marker></defs>${paths.join('')}</svg>${cards.join('')}</div>`;
}

function loadViews(storageKey) {
  try { return new Map(JSON.parse(sessionStorage.getItem(storageKey)) ?? []); }
  catch { return new Map(); }
}

function persistViews(storageKey, views) {
  while (views.size > 12) views.delete(views.keys().next().value);
  try { sessionStorage.setItem(storageKey, JSON.stringify([...views])); } catch { /* Local layout remains usable. */ }
}

export function createTaskOrchestration(host, { escape, onLayoutChange, onChangeDependency, onSaveGraph, onError, specification = false }) {
  const narrow = matchMedia('(max-width: 850px)');
  narrow.addEventListener('change', onLayoutChange);
  let contextKey = '';
  let zoom = 1;
  let focusRelations = false;
  let manualZoom = false;
  let centerPending = false;
  let editingKey = '', editing = false;
  let orderKey;
  let model, focusedTaskKey;
  const orderStorage = specification ? `${ORDER_KEY}.specification` : ORDER_KEY;
  const positionStorage = specification ? `${POSITION_KEY}.specification` : POSITION_KEY;
  const savedOrder = loadViews(orderStorage), savedPositions = loadViews(positionStorage);
  let expandedId = null;
  let surface, canvas, observedViewport;
  let navigatorFrame, navigatorMap, navigatorNodes;
  const viewportObserver = typeof ResizeObserver === 'function'
    ? new ResizeObserver(() => {
      if (!observedViewport?.isConnected) return;
      fitWidth(observedViewport);
      scheduleNavigator();
    }) : null;

  function beginLayout(key, selectedId, preview, editingGraph = false) {
    const layoutKey = `${key}/${narrow.matches ? 'narrow' : 'wide'}/${preview ? 'draft' : 'saved'}`;
    const nextOrderKey = `${key}/${preview ? 'draft' : 'saved'}`;
    if (nextOrderKey !== orderKey || expandedId !== selectedId || editingGraph) expandedId = null;
    orderKey = nextOrderKey;
    const activeElement = document.activeElement;
    focusedTaskKey = layoutKey === contextKey && host.contains(activeElement) && activeElement.matches('[data-flow-node]')
      ? activeElement.dataset.focusKey : null;
    if (layoutKey !== contextKey) {
      contextKey = layoutKey;
      zoom = 1;
      manualZoom = false;
      focusRelations = false;
      centerPending = true;
    }
    return layoutKey;
  }

  function render({ key, tasks, selected, simulation, preview, statusNames, execution, editable, dependencyExecution, engineeringReady }) {
    if (key !== editingKey) { editingKey = key; editing = false; }
    const editingGraph = editable && editing;
    const graph = buildGraph(tasks);
    const layoutKey = beginLayout(key, selected.id, preview, editingGraph);
    const upstream = reached(graph.dependencies, selected.id);
    const downstream = reached(graph.dependants, selected.id);
    const changed = new Set(preview?.changedIds);
    const affected = new Set(preview?.downstreamIds);
    const simulated = new Map((simulation?.tasks ?? []).map(task => [task.id, task.status]));
    const activeTasks = new Map((execution?.tasks ?? []).map(task => [task.id, task]));
    const reviews = new Map(tasks.map(task => [task.id, projectTaskReview(execution, task)]));
    const edges = tasks.flatMap(task => graph.dependencies.get(task.id).map(id => ({
      source: id,
      target: task.id,
      relation: upstream.has(id) && upstream.has(task.id) ? 'upstream'
        : downstream.has(id) && downstream.has(task.id) ? 'downstream' : 'muted',
    })));
    const nodes = tasks.map(task => {
      const active = task.id === selected.id;
      const relation = active ? '' : upstream.has(task.id) ? 'relation-upstream' : downstream.has(task.id) ? 'relation-downstream' : 'relation-muted';
      const simulationStatus = simulated.get(task.id);
      const draftStatus = changed.has(task.id) ? 'draft-changed' : affected.has(task.id) ? 'draft-downstream' : '';
      const label = simulationStatus ? statusNames[simulationStatus] : changed.has(task.id) ? '未保存改动' : affected.has(task.id) ? '下游待核对' : '';
      const style = simulationStatus ? `sim-${simulationStatus}` : draftStatus;
      const parents = graph.dependencies.get(task.id).length, children = graph.dependants.get(task.id).length;
      const topology = parents > 1 ? 'join' : parents === 0 ? 'root' : children === 0 ? 'finish' : 'task';
      const refs = task.requirementIds ?? [];
      const requirementLabel = refs.length ? refs.slice(0, 2).join(' / ') + (refs.length > 2 ? ` +${refs.length - 2}` : '') : '';
      const meta = requirementLabel || (parents > 1 ? `汇合 ${parents} 条依赖` : children > 1 ? `分出 ${children} 条路径` : parents ? '1 项前置任务' : '起始任务');
      const observed = activeTasks.get(task.id);
      const status = observed?.status;
      const blocked = graph.dependencies.get(task.id).filter(id => activeTasks.get(id)?.status !== 'completed');
      const gateState = !execution ? 'planned' : status === 'completed' ? 'passed'
        : ['failed', 'stopped', 'timed_out', 'integration_rework'].includes(status) ? 'failed'
          : !status || ['pending', 'blocked', 'reconciliation_required'].includes(status) ? 'waiting' : 'checking';
      const gateLabel = gateState === 'passed' ? '已验收并集成'
        : gateState === 'failed' ? '未通过 · 后续阻断'
          : status === 'reconciliation_required' ? '停止或证据待核对'
            : status === 'verified' || status === 'accepted' ? '已有候选 · 待集成'
              : gateState === 'checking' ? '任务执行或验收中'
                : gateState === 'waiting' ? blocked.length ? `等待 ${blocked.join('、')} 通过` : '等待派发' : '验收通过后放行';
      const reviewFlow = reviews.get(task.id);
      const releasedWithoutEvidence = gateState === 'passed' && reviewFlow.release.state !== 'passed';
      return { id: task.id, title: task.title, label, meta, topology, selected: active, observed, reviewFlow,
        gateState: releasedWithoutEvidence ? 'waiting' : gateState, gateLabel: releasedWithoutEvidence ? reviewFlow.release.label : gateLabel,
        className: [style, relation].filter(Boolean).join(' ') };
    });
    const positions = savedPositions.get(orderKey);
    const layout = projectWorkflow({ tasks, graph, nodes, edges, narrow: narrow.matches, order: savedOrder.get(orderKey),
      positions: positions?.cards, expandedId });
    const inspected = layout.nodes.find(node => node.id === selected.id);
    const expanded = layout.detailBounds && expandedId ? renderExpandedFlow({
      task: { ...selected, title: inspected.title }, flow: reviews.get(expandedId), offsets: positions?.steps?.[expandedId] ?? {}, escape,
    }) : '';
    const reviewContext = JSON.stringify([key, selected.id, execution?.id, Boolean(preview)]);
    const previousReview = host.querySelector('#task-review-flow');
    const historyOpen = previousReview?.dataset.reviewContext === reviewContext && previousReview.querySelector('[data-review-history]')?.open;
    return {
      inspected, expanded: Boolean(expanded), observed: activeTasks.get(selected.id), nextIds: graph.dependants.get(selected.id),
      reviewChecks: reviews.get(selected.id).checks,
      reviewHtml: renderTaskReview(reviews.get(selected.id), { downstream: graph.dependants.get(selected.id),
        versions: execution ? executionVersionEvidence(execution) : [], escape, simulation, preview, contextKey: reviewContext, historyOpen }),
      html: renderFrame({ layout, layoutKey, selectedId: selected.id, expanded, editable, editingGraph,
        summary: `${layout.groups.length} 个阶段 · ${tasks.length} 个模块 · ${edges.length} 条依赖${simulation ? ' · 模拟运行' : execution ? ' · 正在查看执行记录' : dependencyExecution ? engineeringReady ? ' · 按图运行' : ' · 按图计划，待工程契约' : ' · 编排设计'}`,
        editor: editingGraph ? graphEditor(tasks, selected, graph.dependencies.get(selected.id), preview, dependencyExecution) : '' }),
    };
  }

  function renderReadOnly({ key, tasks, nodes, edges, selectedId, renderDetail }) {
    const layoutKey = beginLayout(key, selectedId, false);
    const graph = buildGraph(tasks);
    const upstream = reached(graph.dependencies, selectedId), downstream = reached(graph.dependants, selectedId);
    const bases = nodes.map(node => ({ ...node, selected: node.id === selectedId,
      className: node.id === selectedId ? '' : upstream.has(node.id) ? 'relation-upstream' : downstream.has(node.id) ? 'relation-downstream' : 'relation-muted' }));
    const dependencies = edges.map(edge => ({ ...edge,
      relation: upstream.has(edge.source) && upstream.has(edge.target) ? 'upstream'
        : downstream.has(edge.source) && downstream.has(edge.target) ? 'downstream' : 'muted' }));
    const layout = projectWorkflow({ tasks, graph, nodes: bases, edges: dependencies, narrow: narrow.matches, expandedId,
      order: savedOrder.get(orderKey), positions: savedPositions.get(orderKey)?.cards, detailSize: { width: narrow.matches ? 348 : 660, height: 240 } });
    return renderFrame({ layout, layoutKey, selectedId,
      expanded: layout.detailBounds && expandedId ? renderDetail(expandedId) : '',
      summary: `${layout.groups.length} 个阶段 · ${nodes.length} 个节点 · ${edges.length} 条连线` });
  }

  function renderFrame({ layout, layoutKey, selectedId, expanded, editable, editingGraph = false, summary, editor = '' }) {
    for (const node of layout.nodes) {
      node.selected = node.id === selectedId;
      node.expanded = node.id === expandedId;
      if (node.selected) node.className += ' selected';
    }
    const inspected = layout.nodes.find(node => node.selected);
    const { width, height } = layout;
    model = { ...layout, key: layoutKey, vertical: false, zoom, groupUnit: specification ? '节点' : undefined,
      editing: editingGraph, onNodeMove: (id, position) => saveNodePosition(layoutKey, id, position),
      onConnect: (from, to) => { if (layoutKey === contextKey) changeLink(from, to); } };
    const enhanced = typeof window.taskflowTaskCanvas === 'function';
    const diagram = enhanced ? '<div class="task-flow-slot"></div>' : fallbackCanvas(model, escape);
    return `<div class="task-graph-zone" data-focus-relations="${focusRelations}">
        <div class="task-orchestration-bar">
          <div class="task-orchestration-heading"><h3>${specification ? '规格评审工作流' : '模块工作流'}</h3><p>${summary}</p></div>
          ${editable ? `<button type="button" class="task-canvas-relations" data-task-canvas="edit-links" data-focus-key="task-canvas-edit-links" aria-pressed="${editingGraph}">编辑连线</button>` : ''}
          <button type="button" class="task-canvas-relations" data-task-canvas="relations" data-focus-key="task-canvas-relations" aria-pressed="${focusRelations}">突出关联</button>
          <div class="task-orchestration-tools" role="group" aria-label="画布缩放">
            <button type="button" data-task-canvas="out" data-focus-key="task-canvas-out" aria-label="缩小">−</button>
            <span data-task-zoom-value>${zoomLabel(zoom)}</span>
            <button type="button" data-task-canvas="in" data-focus-key="task-canvas-in" aria-label="放大">+</button>
            <button type="button" data-task-canvas="fit" data-focus-key="task-canvas-fit">适应画布</button>
            ${enhanced ? '<button type="button" data-task-canvas="reset" data-focus-key="task-canvas-reset">恢复节点位置</button>' : ''}
          </div>
        </div>
        ${editor}
        <div class="task-canvas-window">
          <div class="task-graph-scroll" data-plan-canvas role="region" aria-label="${specification ? '规格评审协作画布' : '开发任务依赖画布'}" tabindex="0" data-focus-key="task-canvas" data-graph-context="${escape(layoutKey)}" data-graph-width="${width}" data-graph-height="${height}">
            <div class="task-graph-sizer" style="${sizerStyle(width, height, zoom)}">${diagram}${expanded ? `<div class="task-expanded-slot" data-phase-id="${escape(inspected.phaseId)}" style="${expandedStyle()}">${expanded}</div>` : ''}</div>
          </div>
        </div>
        <div class="task-canvas-dock">
          <div>
            <div class="task-canvas-legend" aria-label="${specification ? '协作图图例' : '任务图图例'}">
              <span class="task-legend-selected">${specification ? '当前节点' : '当前模块'}</span><span class="task-legend-upstream">前置路径</span><span class="task-legend-downstream">${specification ? '后续路径' : '集成后核对后继'}</span><span class="task-legend-repair">${specification ? '阻塞时进入裁决或返工' : 'Review 阻塞时退回编码'}</span>
            </div>
            <span class="task-canvas-note">滚轮缩放，拖动空白处平移。${specification ? '单击节点展开评审证据' : '单击编码任务展开流程'}${enhanced ? '，拖动节点调整位置' : ''}。</span>
          </div>
          <button type="button" class="task-navigator" data-focus-key="task-canvas-navigator" aria-label="${specification ? '协作图' : '任务图'}小地图，方向键平移，回车居中" title="点击定位，方向键平移，回车居中">
            <svg class="task-navigator-map" viewBox="0 0 ${width} ${height}" aria-hidden="true">
              <g class="task-navigator-phases"></g>
              <g class="task-navigator-nodes"></g>
              <path class="task-navigator-shade" fill-rule="evenodd"></path>
              <rect class="task-navigator-viewport" vector-effect="non-scaling-stroke"></rect>
            </svg>
          </button>
        </div>
      </div>`;
  }

  function graphEditor(tasks, selected, parents, preview, dependencyExecution) {
    const options = (items, current) => items.map(task => `<option value="${escape(task.id)}" ${task.id === current ? 'selected' : ''}>${escape(task.id)} · ${escape(task.title)}</option>`).join('');
    const canEnableExecution = tasks.length >= 2 && tasks.length <= 8;
    return `<section class="task-link-editor" aria-label="编辑任务流程">
      <p>从模块右侧的出口拖到后继模块左侧的入口，或在下方选择两个模块。保存后重新确认计划和验收清单。</p>
      <form data-task-link-form class="task-link-fields">
        <label>起点<select name="source" data-focus-key="task-link-source">${options(tasks, selected.id)}</select></label>
        <label>后继<select name="target" data-focus-key="task-link-target">${options(tasks, tasks.find(task => task.id !== selected.id)?.id)}</select></label>
        <button type="submit" class="button button-outline">添加连线</button>
      </form>
      ${parents.length ? `<div class="task-link-parents"><span>${escape(selected.id)} 的前置</span>${parents.map(id =>
        `<button type="button" class="button button-outline" data-link-from="${escape(id)}" data-link-to="${escape(selected.id)}" aria-label="移除 ${escape(id)} 到 ${escape(selected.id)} 的连线">${escape(id)} ×</button>`).join('')}</div>` : ''}
      <div class="task-link-actions">
        <button type="button" class="button ${dependencyExecution ? 'button-primary' : 'button-outline'}" data-task-canvas="save-design" data-focus-key="task-canvas-save-design" ${!preview?.graphEdited ? 'disabled' : ''}>保存连线</button>
        ${canEnableExecution && !dependencyExecution ? '<button type="button" class="button button-primary" data-task-canvas="save-links" data-focus-key="task-canvas-save-links">保存为按图运行</button>' : ''}
        ${!canEnableExecution ? '<span>逐任务开发支持 2 至 8 个模块。当前图可以继续保存连线。</span>' : ''}
      </div>
      ${preview?.error ? `<p class="inline-error" role="alert">${escape(preview.error)}</p>` : ''}
    </section>`;
  }

  function changeLink(source, target, remove = false) {
    try { onChangeDependency(source, target, remove); } catch (error) { onError(error); }
  }

  host.addEventListener('submit', event => {
    if (!event.target.matches('[data-task-link-form]')) return;
    event.preventDefault();
    const form = new FormData(event.target);
    changeLink(form.get('source'), form.get('target'));
  });

  function expandedStyle() {
    const { x, y, width, height } = model.detailBounds;
    return `left:${x * zoom}px;top:${y * zoom}px;width:${width}px;height:${height}px;transform:scale(${zoom})`;
  }

  function storePositions(values) {
    savedPositions.delete(orderKey);
    savedPositions.set(orderKey, values);
    persistViews(positionStorage, savedPositions);
  }

  function moveToSlot(id, targetIndex) {
    if (!model.nodes.some(node => node.id === id && node.movable)) return;
    const rank = model.ranks.get(id), slots = model.orders[rank];
    const next = reorderWorkflow(model, id, slots?.[targetIndex]);
    if (!next) return;
    savedOrder.delete(orderKey);
    savedOrder.set(orderKey, next);
    persistViews(orderStorage, savedOrder);
  }

  function saveNodePosition(key, id, position) {
    if (key !== contextKey || !Number.isFinite(position?.x) || !Number.isFinite(position?.y)) return;
    const node = model.nodes.find(n => n.id === id);
    if (!node) return;
    const values = savedPositions.get(orderKey) ?? {};
    const offset = { x: position.x - node.basePosition.x, y: position.y - node.basePosition.y };
    storePositions({ ...values, cards: { ...values.cards, [id]: offset } });
    onLayoutChange();
  }

  function viewportGeometry(viewport) {
    const bounds = viewport.getBoundingClientRect();
    const graph = viewport.firstElementChild.getBoundingClientRect();
    return { x: bounds.left + viewport.clientLeft - graph.left, y: bounds.top + viewport.clientTop - graph.top };
  }

  function drawNavigator() {
    const viewport = observedViewport;
    if (!viewport?.isConnected || !viewport.clientWidth) return;
    const map = viewport.closest('.task-graph-zone').querySelector('.task-navigator-map');
    const { width, height, nodes, groups } = model;
    if (map !== navigatorMap || nodes !== navigatorNodes) {
      navigatorMap = map;
      navigatorNodes = nodes;
      map.querySelector('.task-navigator-phases').innerHTML = groups.map(phase =>
        `<rect x="${phase.left}" y="${phase.top}" width="${phase.width}" height="${phase.height}" rx="12" vector-effect="non-scaling-stroke"></rect>`
      ).join('');
      map.querySelector('.task-navigator-nodes').innerHTML = nodes.map(node => {
        const { x, y } = node.position;
        const state = node.selected ? 'selected' : node.className.includes('relation-upstream') ? 'upstream'
          : node.className.includes('relation-downstream') ? 'downstream' : 'other';
        return `<rect ${node.kind === 'agent' ? 'data-map-task' : 'data-map-flow'}="${escape(node.id)}" data-kind="${node.kind}" data-relation="${state}" x="${x}" y="${y}" width="${node.width}" height="${node.height}" rx="5"></rect>`;
      }).join('');
    }
    const visible = viewportGeometry(viewport);
    // Lane headings live in the scaled graph. Keep them readable while panning right.
    viewport.style.setProperty('--task-lane-scroll-x', `${Math.max(0, visible.x / zoom)}px`);
    const clamp = (value, max) => Math.min(max, Math.max(0, value));
    const left = clamp(visible.x / zoom, width);
    const top = clamp(visible.y / zoom, height);
    const right = clamp((visible.x + viewport.clientWidth) / zoom, width);
    const bottom = clamp((visible.y + viewport.clientHeight) / zoom, height);
    map.querySelector('.task-navigator-shade').setAttribute('d', `M0 0H${width}V${height}H0Z M${left} ${top}H${right}V${bottom}H${left}Z`);
    const outline = map.querySelector('.task-navigator-viewport');
    outline.setAttribute('x', left);
    outline.setAttribute('y', top);
    outline.setAttribute('width', right - left);
    outline.setAttribute('height', bottom - top);
  }

  function scheduleNavigator() {
    if (navigatorFrame !== undefined) return;
    navigatorFrame = requestAnimationFrame(() => {
      navigatorFrame = undefined;
      drawNavigator();
    });
  }

  function sync() {
    const viewport = host.querySelector('.task-graph-scroll');
    if (viewport !== observedViewport) {
      if (observedViewport) viewportObserver?.unobserve(observedViewport);
      observedViewport = viewport;
      if (viewport) viewportObserver?.observe(viewport);
    }
    if (viewport) scheduleNavigator();
    const detail = specification ? null : viewport?.querySelector('.task-expanded-flow');
    if (detail) {
      const id = expandedId, key = orderKey;
      bindExpandedFlow(detail, (step, offset) => {
        if (key !== orderKey || id !== expandedId || !detail.isConnected) return;
        const values = savedPositions.get(orderKey) ?? {};
        storePositions({ ...values, steps: { ...values.steps, [id]: { ...values.steps?.[id], [step]: offset } } });
      });
    }
    const slot = host.querySelector('.task-flow-slot');
    if (!slot) {
      canvas?.destroy();
      surface = canvas = null;
      if (viewport) fitWidth(viewport);
      return;
    }
    if (!canvas) {
      surface = document.createElement('div');
      surface.className = 'task-flow-surface';
      surface.dataset.planCanvas = '';
      canvas = window.taskflowTaskCanvas(surface);
    }
    if (surface.parentElement !== slot) slot.append(surface);
    canvas.render(model);
    fitWidth(viewport);
    if (focusedTaskKey) {
      Array.from(surface.querySelectorAll('[data-flow-node]')).find(node => node.dataset.focusKey === focusedTaskKey)?.focus({ preventScroll: true });
      focusedTaskKey = null;
    }
  }

  function fitWidth(viewport) {
    if (viewport.clientWidth < 3) return;
    if (!manualZoom && !narrow.matches) {
      const compactOverview = !expandedId && model.groups.length <= 3 && model.height <= 820;
      const fitHeight = compactOverview ? (viewport.clientHeight - 2) / model.height : 1;
      const fit = Math.max(.76, Math.min(1, (viewport.clientWidth - 2) / model.width, fitHeight));
      if (Math.abs(fit - zoom) > .0005) setZoom(viewport, fit, { fit: true });
    }
    if (centerPending) {
      centerPending = false;
      const key = contextKey;
      // The workspace restores its previous scroll position after sync has returned.
      requestAnimationFrame(() => {
        const current = observedViewport;
        if (key !== contextKey || !current?.clientWidth) return;
        current.scrollLeft = 0;
        scheduleNavigator();
      });
    }
  }

  function setZoom(viewport, requested, { fit = false, anchor } = {}) {
    const oldZoom = zoom;
    zoom = Math.max(.001, Math.min(2, requested));
    if (zoom === oldZoom && !fit) return;
    const sizer = viewport.querySelector('.task-graph-sizer');
    const previousBounds = anchor && sizer.getBoundingClientRect();
    const centerX = (viewport.scrollLeft + Math.min(viewport.clientWidth, sizer.offsetWidth) / 2) / oldZoom;
    const centerY = (viewport.scrollTop + Math.min(viewport.clientHeight, sizer.offsetHeight) / 2) / oldZoom;
    sizer.style.cssText = sizerStyle(model.width, model.height, zoom);
    model = { ...model, zoom };
    const panel = sizer.querySelector('.task-expanded-slot');
    if (panel) panel.style.cssText = expandedStyle();
    if (canvas) canvas.render(model);
    else sizer.firstElementChild.style.transform = `scale(${zoom})`;
    host.querySelector('[data-task-zoom-value]').textContent = zoomLabel(zoom);
    if (anchor) {
      // The sizer's auto margins change when the graph starts or stops overflowing.
      const bounds = sizer.getBoundingClientRect();
      const ratio = zoom / oldZoom;
      viewport.scrollLeft += (anchor.x - previousBounds.left) * ratio + bounds.left - anchor.x;
      viewport.scrollTop += (anchor.y - previousBounds.top) * ratio + bounds.top - anchor.y;
    } else {
      viewport.scrollLeft = fit ? (viewport.scrollWidth - viewport.clientWidth) / 2 : centerX * zoom - Math.min(viewport.clientWidth, sizer.offsetWidth) / 2;
      viewport.scrollTop = fit ? 0 : centerY * zoom - Math.min(viewport.clientHeight, sizer.offsetHeight) / 2;
    }
    scheduleNavigator();
  }

  host.addEventListener('wheel', event => {
    const viewport = event.target.closest('.task-graph-scroll');
    if (!viewport || viewport !== observedViewport) return;
    const evidence = event.target.closest('.sm-canvas-detail-body');
    if (evidence && evidence.scrollHeight > evidence.clientHeight) return;
    event.preventDefault();
    if (!event.deltaY || viewport.classList.contains('is-panning')) return;
    const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16
      : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? viewport.clientHeight : 1;
    const delta = Math.max(-240, Math.min(240, event.deltaY * unit));
    manualZoom = true;
    setZoom(viewport, zoom * 1.25 ** (-delta / 120), { anchor: { x: event.clientX, y: event.clientY } });
  }, { passive: false });

  host.addEventListener('click', event => {
    if (event.target.closest('[data-collapse-module]')) {
      expandedId = null;
      onLayoutChange();
      revealSelected();
      return;
    }
    const removeLink = event.target.closest('[data-link-from]');
    if (removeLink) {
      changeLink(removeLink.dataset.linkFrom, removeLink.dataset.linkTo, true);
      return;
    }
    const navigator = event.target.closest('.task-navigator');
    if (navigator) {
      const viewport = observedViewport;
      const { width, height } = model;
      const bounds = navigator.firstElementChild.getBoundingClientRect();
      const scale = Math.min(bounds.width / width, bounds.height / height);
      if (!scale) return;
      const x = event.detail ? (event.clientX - bounds.left - (bounds.width - width * scale) / 2) / scale : width / 2;
      const y = event.detail ? (event.clientY - bounds.top - (bounds.height - height * scale) / 2) / scale : height / 2;
      const visible = viewportGeometry(viewport);
      viewport.scrollBy(x * zoom - visible.x - viewport.clientWidth / 2, y * zoom - visible.y - viewport.clientHeight / 2);
      scheduleNavigator();
      return;
    }
    const action = event.target.closest('[data-task-canvas]');
    if (!action) return;
    const viewport = host.querySelector('.task-graph-scroll');
    if (!viewport) return;
    if (action.dataset.taskCanvas === 'edit-links') {
      editing = !editing;
      onLayoutChange();
    } else if (action.dataset.taskCanvas === 'save-links' || action.dataset.taskCanvas === 'save-design') {
      void onSaveGraph(action.dataset.taskCanvas === 'save-links').catch(onError);
    } else if (action.dataset.taskCanvas === 'relations') {
      focusRelations = !focusRelations;
      viewport.closest('.task-graph-zone').dataset.focusRelations = String(focusRelations);
      action.setAttribute('aria-pressed', String(focusRelations));
    } else if (action.dataset.taskCanvas === 'reset') {
      savedOrder.delete(orderKey);
      savedPositions.delete(orderKey);
      persistViews(orderStorage, savedOrder);
      persistViews(positionStorage, savedPositions);
      onLayoutChange();
    } else if (action.dataset.taskCanvas === 'fit') {
      manualZoom = true;
      const fit = Math.min(viewport.clientWidth / Number(viewport.dataset.graphWidth), viewport.clientHeight / Number(viewport.dataset.graphHeight), 1);
      setZoom(viewport, fit, { fit: true });
    } else {
      manualZoom = true;
      setZoom(viewport, zoom * (action.dataset.taskCanvas === 'in' ? 1.25 : .8));
    }
  });

  host.addEventListener('pointerdown', event => {
    const viewport = event.target.closest('.task-graph-scroll');
    if (!viewport || viewport !== observedViewport || !event.isPrimary || event.button !== 0
        || event.target.closest('button,[data-task-connector],.task-expanded-flow')) return;
    const bounds = viewport.getBoundingClientRect();
    if (event.clientX >= bounds.left + viewport.clientWidth || event.clientY >= bounds.top + viewport.clientHeight) return;
    const { clientX, clientY, pointerId } = event;
    const { scrollLeft, scrollTop } = viewport;
    const drag = new AbortController();
    viewport.setPointerCapture(pointerId);
    viewport.classList.add('is-panning');
    viewport.addEventListener('pointermove', move => {
      if (move.pointerId !== pointerId) return;
      viewport.scrollLeft = scrollLeft + clientX - move.clientX;
      viewport.scrollTop = scrollTop + clientY - move.clientY;
    }, { signal: drag.signal });
    viewport.addEventListener('lostpointercapture', () => {
      viewport.classList.remove('is-panning');
      drag.abort();
    }, { once: true, signal: drag.signal });
  });

  host.addEventListener('scroll', event => {
    if (event.target === observedViewport) scheduleNavigator();
  }, true);

  host.addEventListener('keydown', event => {
    const navigator = event.target.closest('.task-navigator');
    if (navigator && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      const direction = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
      if (!direction) return;
      event.preventDefault();
      const viewport = observedViewport;
      viewport.scrollBy(direction[0] * viewport.clientWidth / 3, direction[1] * viewport.clientHeight / 3);
      return;
    }
    const node = event.target.closest('.dev-task');
    if (node && event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && ['ArrowUp', 'ArrowDown'].includes(event.key)) {
      event.preventDefault();
      const id = node.dataset.task;
      const index = model.orders[model.ranks.get(id)].indexOf(id);
      moveToSlot(id, index + (event.key === 'ArrowUp' ? -1 : 1));
      onLayoutChange();
      return;
    }
    if (!node || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const nodes = Array.from(node.closest('.task-graph-scroll').querySelectorAll('.dev-task'));
    let index = nodes.indexOf(node);
    if (event.key === 'Home') index = 0;
    else if (event.key === 'End') index = nodes.length - 1;
    else if (event.key === 'ArrowRight' || event.key === 'ArrowDown') index = Math.min(index + 1, nodes.length - 1);
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') index = Math.max(index - 1, 0);
    else return;
    event.preventDefault();
    nodes[index].click();
    revealSelected();
  });

  function revealSelected() {
    const viewport = host.querySelector('.task-graph-scroll');
    const node = viewport?.querySelector('.dev-task.selected');
    if (!node) return;
    const view = viewport.getBoundingClientRect(), selected = node.getBoundingClientRect();
    if (selected.left < view.left || selected.right > view.left + viewport.clientWidth) {
      viewport.scrollLeft += selected.left - view.left - (viewport.clientWidth - selected.width) / 2;
    }
    if (selected.top < view.top || selected.bottom > view.top + viewport.clientHeight) {
      viewport.scrollTop += selected.top - view.top - (viewport.clientHeight - selected.height) / 2;
    }
    node.focus({ preventScroll: true });
  }

  function showModule(id, toggle = false) {
    if (!model?.editing) expandedId = toggle && expandedId === id ? null : id;
  }

  function revealFlow() {
    const panel = host.querySelector('.task-expanded-slot');
    const viewport = observedViewport;
    if (!panel || !viewport) return;
    const box = panel.getBoundingClientRect(), view = viewport.getBoundingClientRect();
    const card = viewport.querySelector('.dev-task[aria-expanded="true"]')?.getBoundingClientRect();
    const top = Math.min(card?.top ?? box.top, box.top);
    if (top < view.top + 8 || box.bottom > view.top + viewport.clientHeight - 8)
      viewport.scrollTop += top - view.top - Math.max(8, (viewport.clientHeight - (box.bottom - top)) / 2);
    if (box.left < view.left || box.right > view.left + viewport.clientWidth)
      viewport.scrollLeft += box.left - view.left - Math.max(8, (viewport.clientWidth - box.width) / 2);
  }

  return { render, renderReadOnly, revealSelected, showModule, revealFlow, sync };
}
