'use strict';
function termNetwork({ create, div, button, byId, detail, filterBy }, terms, tag, select) {
  const svgNS = 'http://www.w3.org/2000/svg';
  const svgPart = (name, fields) => {
    const item = document.createElementNS(svgNS, name);
    for (const [k, v] of Object.entries(fields)) item.setAttribute(k, String(v));
    return item;
  };

  const frame = div('network');
  const graph = svgPart('svg', {
    viewBox: '0 0 500 340',
    role: 'group',
    'aria-label': '同一记录内的关键词联系',
  });
  const ids = new Set(tag.refs);
  const neighbors = terms
    .map((t) => ({ ...t, both: t.refs.filter((id) => ids.has(id)) }))
    .filter((t) => t.both.length && t.value !== tag.value)
    .sort((a, b) => b.both.length - a.both.length)
    .slice(0, 8);
  const points = neighbors.length
    ? neighbors
    : tag.refs.slice(0, 6).map((id) => {
        const r = byId.get(id);
        return { value: r.year || r.title, both: [id], record: r };
      });
  const node = (x, y, label, run, cls, title) => {
    const holder = svgPart('foreignObject', { x: x - 60, y: y - 30, width: 120, height: 60 });
    const b = button(label, run, cls);
    b.title = title;
    holder.append(b);
    return holder;
  };
  const labels = [];
  points.forEach((other, i) => {
    const angle = (2 * Math.PI * i) / points.length + (points.length > 3 ? Math.PI / points.length : 0);
    const x = 250 + 186 * Math.cos(angle),
      y = 170 + 126 * Math.sin(angle);
    const d =
      'M250 170 Q' +
      (250 + 115 * Math.cos(angle - 0.16)) +
      ' ' +
      (170 + 62 * Math.sin(angle - 0.16)) +
      ' ' +
      x +
      ' ' +
      y;
    const edge = svgPart('path', { d, 'stroke-width': Math.min(5, 1 + other.both.length * 0.7) });
    graph.append(edge);
    const desc = other.record
      ? other.record.title
      : '与「' + tag.value + '」同见于 ' + other.both.length + ' 条记录';
    labels.push(
      node(x, y, other.value, () => (other.record ? detail(other.record) : select(other)), 'neighbor', desc),
    );
  });
  graph.append(
    ...labels,
    node(250, 170, tag.value, () => filterBy(tag), 'center-node', '在明细中查看这些记录'),
  );
  frame.append(
    graph,
    create(
      'small',
      'graph-help',
      neighbors.length
        ? '连线表示同一条记录中出现过两个词。点词切换，点中心看明细。'
        : '点年份查出处，点中心查看全部相关记录。',
    ),
  );
  return frame;
}

// The graph only connects two terms when the source records actually overlap.
window.makeExploration = function (context) {
  const { data, create, div, button, byId, detail, filterBy, imageOf } = context;
  const groups = { people: '人名线索', places: '地名与山水', topics: '主题词' };
  const sections = Object.keys(groups).filter((k) => data.links?.[k]?.length);
  const terms = sections.flatMap((k) => data.links[k].map((t) => ({ ...t, group: k })));
  const jump = (target) => target.scrollIntoView({ block: 'start' });
  const yearOrder = (a, b) => (a.year || 9999) - (b.year || 9999);
  function snippet(r, value) {
    const line = button('', () => detail(r), 'excerpt');
    const text = div('excerpt-copy');
    text.append(
      create('small', '', [r.year, r.category].filter(Boolean).join(' · ') || '查阅出处'),
      create('h3', '', r.title),
    );
    const info = r.quote || r.person || r.place || r.source;
    const index = info.indexOf(value);
    const start = Math.max(0, index - 22);
    const body = create('p');
    if (index === -1) body.textContent = info.slice(0, 92);
    else
      body.append(
        (start ? '…' : '') + info.slice(start, index),
        create('mark', '', value),
        info.slice(index + value.length, start + 90),
      );
    text.append(body);
    line.append(text);
    if (r.image) line.append(imageOf(r));
    return line;
  }

  function tracePanel() {
    if (!terms.length) return null;
    const container = create('section', 'trails');
    container.id = 'trails';
    const header = div('trail-top'),
      switches = div('trail-tabs'),
      pool = div('term-pool');
    const stage = div('trail-view');
    const caption = create('p', 'trail-caption');
    const groupButtons = new Map();
    function choose(tag) {
      for (const [k, b] of groupButtons) b.setAttribute('aria-pressed', String(tag.group === k));
      pool.replaceChildren();
      for (const t of terms.filter((t) => t.group === tag.group)) {
        const b = button(t.value, () => choose(t), 'term');
        b.append(create('sup', '', t.refs.length));
        b.setAttribute('aria-pressed', String(t.value === tag.value));
        pool.append(b);
      }
      const sample =
        data.links.analyzed < data.records.length ? '仅分析前 ' + data.links.analyzed + ' 条记录。' : '';
      const intro = {
        people: '人名由字段或书信、题赠等句式提取，须结合原文核对。',
        places: '地名候选来自题名、字段与文字。仅凭提及不能确定到访。',
        topics: '词频按包含这个词的记录数计算。',
      };
      caption.textContent = sample + intro[tag.group];
      const strip = div('trail-excerpts');
      const top = div('trail-top');
      top.append(
        create('h3', '', '「' + tag.value + '」'),
        button('查看 ' + tag.refs.length + ' 条记录  ↗', () => filterBy(tag), 'all-links'),
      );
      strip.append(top);
      const linked = tag.refs.map((id) => byId.get(id)).sort(yearOrder);
      for (const r of linked.slice(0, 3)) strip.append(snippet(r, tag.value));
      stage.replaceChildren(termNetwork(context, terms, tag, choose), strip);
    }
    for (const key of sections) {
      const b = button(groups[key], () => choose(terms.find((t) => t.group === key)));
      groupButtons.set(key, b);
      switches.append(b);
    }
    header.append(create('h2', '', '从原文寻找线索'), switches);
    container.append(header, caption, pool, stage);
    choose(terms[0]);
    return container;
  }

  const collection = [createChart(context), createReader(context), tracePanel()].filter(Boolean);
  const nav = div('chapter-links');
  for (const block of collection) {
    nav.append(
      button({ charts: '比较指标', trails: '原文线索', reader: '分段阅读' }[block.id], () => jump(block)),
    );
  }
  return { nav, collection };
};
function createChart({ data, create, div, button, filterBy }) {
  const fmt = (n) => n.toLocaleString('zh-CN', { maximumFractionDigits: 2 });
  function chartPanel() {
    if (!data.charts.length) return null;
    const section = create('section', 'chart');
    section.id = 'charts';
    const title = div('trail-top'),
      field = create('select');
    field.setAttribute('aria-label', '比较指标');
    data.charts.forEach((t, n) =>
      field.append(new Option(t.metric + ' · ' + t.source.split('/').at(-1) + ' ' + t.sheet, String(n))),
    );
    const summary = div('chart-overview');
    const bars = div('bars');
    function draw() {
      const chart = data.charts[Number(field.value)];
      const measure = (label, value) => {
        const node = div('');
        node.append(create('small', '', label), create('strong', '', value));
        return node;
      };
      const peak = Math.max(...chart.items.map((group) => Math.abs(group.sum)), 1);
      bars.replaceChildren();
      summary.replaceChildren(
        measure(chart.metric + '合计', fmt(chart.total)),
        measure('有效值', chart.count),
        measure('平均值', fmt(chart.total / chart.count)),
        measure('按' + chart.column + '分组', chart.items.length),
      );
      for (const item of chart.items) {
        const b = button('', () => filterBy({ value: item.name, chart }), 'bar-line');
        const bar = create('meter');
        bar.min = 0;
        bar.max = peak;
        bar.value = Math.abs(item.sum);
        b.title = '查看' + item.name + '的明细 · ' + item.count + ' 个数值';
        if (item.sum < 0) b.classList.add('negative');
        b.append(create('span', '', item.name), bar, create('b', '', fmt(item.sum)));
        bars.append(b);
      }
    }
    title.append(create('h2', '', '分组比较'), field);
    field.addEventListener('change', draw);
    section.append(
      title,
      summary,
      bars,
      create('small', 'chart-caption', '按有效数值合计排序，条长表示绝对值。点击一组查看原始明细。'),
    );
    draw();
    return section;
  }
  return chartPanel();
}
function createReader({ data, create, div, button, detail }) {
  function readingPanel() {
    if (data.kind !== 'reader' || !data.records.length) return null;
    const section = create('section', 'reading-desk');
    const index = div('chapters'),
      book = div('book');
    const entries = Map.groupBy(data.records, (r) => r.source);
    const sources = [...entries.keys()];
    let article = 0,
      line = 0;
    function read(i, n) {
      article = i;
      line = n;
      const ref = sources[i],
        pages = entries.get(ref),
        r = pages[n];
      const nav = div('trail-top');
      const next = button('下一段  →', () => read(article, line + 1));
      const prev = button('←  上一段', () => read(article, line - 1));
      prev.disabled = line === 0;
      next.disabled = line === pages.length - 1;
      nav.append(prev, create('small', '', n + 1 + ' / ' + pages.length), next);
      book.replaceChildren(
        create('small', '', ref.split('/').at(-1) + ' · 第 ' + r.row + ' 行'),
        create('p', 'book-text', r.quote || r.title),
        button('查看出处  ↗', () => detail(r), 'all-links'),
        nav,
      );
      for (const [num, b] of Array.from(index.children).entries())
        b.setAttribute('aria-pressed', String(num === i));
    }
    sources.forEach((value, i) => {
      index.append(button(value.split('/').at(-1), () => read(i, 0)));
    });
    section.id = 'reader';
    section.append(index, book);
    read(0, 0);
    return section;
  }
  return readingPanel();
}
