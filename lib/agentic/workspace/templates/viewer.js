'use strict';
(() => {
  const data = window.collectionData;
  const app = document.querySelector('#collection');
  const dialog = document.querySelector('#detail');
  const images = new Map(data.images.map((i) => [i.id, i]));
  const byId = new Map(data.records.map((r) => [r.id, r]));
  const rows = [...data.records].sort((a, b) => (a.year || 9999) - (b.year || 9999));
  const loose = data.images.map((i) => ({
    title: i.title,
    source: i.path,
    image: i.id,
    id: i.id,
    category: '图片素材',
  }));
  const picks = data.order.length ? data.order.map((id) => byId.get(id)) : loose;
  const documents = data.documents.flatMap((d) =>
    d.parts.map((p, i) => ({
      id: d.path + '-' + i,
      title: p.text.slice(0, 45),
      quote: p.text,
      source: d.path,
      row: p.line,
      category: '原文',
    })),
  );
  const panes = { records: rows, images: loose, text: documents };
  const labels = {
    records: data.kind === 'reader' ? '阅读' : '记录',
    images: '图像',
    text: '原文',
  };
  let pane = rows.length ? 'records' : loose.length ? 'images' : 'text';
  const state = {
    filter: '',
    year: '',
    category: '',
    limit: 24,
    link: null,
    withImage: false,
    withText: false,
    withNotice: false,
  };
  let current = 0;
  const create = (tag, cls = '', txt = '') => {
    const n = document.createElement(tag);
    n.className = cls;
    n.textContent = txt;
    return n;
  };
  const div = (cls) => create('div', cls);
  const button = (name, run, cls = '') => {
    const b = create('button', cls, name);
    b.type = 'button';
    b.addEventListener('click', run);
    return b;
  };
  function imageOf(record, loading = 'lazy') {
    const image = images.get(record.image);
    const img = create('img', 'art');
    img.alt = image.title;
    img.loading = loading;
    img.src = image.src;
    return img;
  }
  const rowLabel = (r) =>
    r.row
      ? '第 ' +
        r.row +
        (/\.json$/iu.test(r.source) ? ' 条' : /\.docx$/iu.test(r.source) ? ' 行（解析正文）' : ' 行')
      : '';
  const position = (r) => [r.source, r.sheet, rowLabel(r)].filter(Boolean).join('  /  ');
  const meta = (r) => [r.year || r.date, r.category, r.person, r.place].filter(Boolean).join('  ·  ');
  function show(node) {
    const close = button('关闭  ×', () => dialog.close(), 'close');
    dialog.replaceChildren(close, node);
    if (!dialog.open) dialog.showModal();
    dialog.scrollTop = 0;
    close.focus();
  }
  function zoom(record) {
    const pane = div('zoom');
    const img = imageOf(record, 'eager');
    img.addEventListener('click', () => pane.classList.toggle('natural'));
    pane.append(
      img,
      button('←  返回记录', () => detail(record), 'back-to-detail'),
    );
    show(pane);
  }
  function sourceData(record) {
    const box = div('where');
    box.dataset.source = record.id;
    box.append(create('h3', '', '资料出处'), create('p', 'citation', position(record)));
    if (record.event) box.append(create('p', 'citation', '事件编号  ' + record.event));
    if (record.match)
      box.append(
        create('p', 'citation', '图片关联依据为' + record.match + '，归属待核。'),
        create('p', 'citation', images.get(record.image).path),
      );
    if (record.extracted?.length)
      box.append(create('p', 'citation', '人物或地名由模型在原文中标出，含义待考证。'));
    if (record.uncertain) box.append(create('p', 'citation', '同一事件的年份有差异，未纳入编年。'));
    return box;
  }
  const tableIndex = new Map(
    data.tables.map((t) => [
      t.source + '|' + t.sheet,
      { ...t, lines: new Map(t.rows.map((r) => [r.number, r.cells])) },
    ]),
  );
  function detail(record) {
    const box = div('details' + (record.image ? ' illustrated' : ''));
    if (record.image) {
      const see = button('', () => zoom(record), 'art-detail');
      see.title = '查看大图，再次点击可切换原始尺寸';
      see.append(imageOf(record, 'eager'), create('span', '', '查看原图 ⤢'));
      box.append(see);
    }
    const text = div('information');
    text.append(create('small', '', meta(record)), create('h2', '', record.title));
    if (record.notice) {
      const n = record.notice;
      text.append(create('p', 'notice-detail', n.label + ' · ' + (n.column ? n.column + ' · ' : '') + n.text));
    }
    if (record.quote) text.append(create('p', 'quote', record.quote));
    const t = tableIndex.get(record.source + '|' + record.sheet);
    const cells = t?.lines.get(record.row);
    if (cells) {
      const list = create('dl', 'facts');
      t.columns.forEach((k, i) => {
        const v = cells[i];
        if (v && v !== record.title && v !== record.quote && v !== record.event)
          list.append(create('dt', '', k), create('dd', '', v));
      });
      text.append(list);
    }
    const others = rows.filter((r) => r.image === record.image && r.id !== record.id && record.image).slice(0, 5);
    for (const related of others)
      text.append(button('关联记录  ' + related.title, () => detail(related), 'related'));
    text.append(sourceData(record));
    const selected = panes[pane].filter(matches);
    const at = selected.findIndex((r) => r.id === record.id);
    if (at >= 0 && selected.length > 1) {
      const turn = div('detail-turn');
      if (at > 0) turn.append(button('← 上一条', () => detail(selected[at - 1])));
      turn.append(create('small', '', at + 1 + ' / ' + selected.length));
      if (at < selected.length - 1) turn.append(button('下一条 →', () => detail(selected[at + 1])));
      text.append(turn);
    }
    box.append(text);
    show(box);
  }
  function quality() {
    const box = div('information audit');
    const { stats, images, records, issues } = data;
    box.append(
      create('h2', '', '资料说明'),
      create(
        'p',
        'quote',
        '本次读到 ' +
          stats.entries +
          ' 份资料，整理出 ' +
          records.length +
          ' 条记录和 ' +
          images.length +
          ' 张不同图片。其中 ' +
          stats.indexed +
          ' 条记录有候选配图。',
      ),
    );
    if (records.some((r) => r.notice))
      box.append(
        button(
          '查看待核记录  ↗',
          () => {
            dialog.close();
            only('withNotice');
          },
          'down',
        ),
      );
    if (images.length)
      box.append(create('p', '', '配图依据路径、文件名或题名整理。重名与图像内容都需要结合原始材料核实。'));
    if (records.some((r) => r.year))
      box.append(create('p', '', '年份取自对应字段或文档中的日期，段落可能沿用上文的年份。具体时间请核对来源。'));
    for (const t of data.tables)
      box.append(create('p', 'citation', t.source + ' ' + t.sheet + ' · ' + t.rows.length + ' 行'));
    for (const i of issues) {
      const line = div('advisory');
      line.append(
        create('h3', '', i.title),
        create('p', '', i.result),
        create('p', 'citation', i.paths.join('\n')),
      );
      box.append(line);
    }
    box.append(create('p', 'citation', '输入快照  ' + data.source));
    show(box);
  }

  function navigation(links) {
    const nav = create('nav');
    const home = button(data.title, () => window.scrollTo(0, 0), 'identity');
    const scope = button(
      '资料说明' + (data.issues.length ? '  (' + data.issues.length + ')' : ''),
      quality,
      'scope',
    );
    scope.id = 'scope';
    nav.append(home, create('span', 'format', data.label), links, scope);
    app.append(nav);
  }

  function pictureStage() {
    const hero = create('section', 'hero');
    const paper = button('', () => detail(picks[current]), 'picture');
    const caption = div('caption');
    const counter = create('span', 'counter');
    const note = button('', () => detail(picks[current]), 'note');
    const next = button('→', () => rotate(1));
    const previous = button('←', () => rotate(-1));
    next.setAttribute('aria-label', '下一幅');
    previous.setAttribute('aria-label', '上一幅');
    const controls = div('turn');
    controls.append(previous, counter, next);
    caption.append(note, controls);
    hero.append(paper, caption);
    function rotate(delta) {
      current = (current + delta + picks.length) % picks.length;
      const r = picks[current];
      const img = imageOf(r, 'eager');
      const artwork = images.get(r.image);
      hero.classList.toggle('wide', artwork.width > artwork.height * 3.3);
      hero.classList.toggle('tall', artwork.width < artwork.height * 1.4);
      paper.replaceChildren(img);
      paper.setAttribute('aria-label', '查看 ' + r.title);
      note.replaceChildren(create('h2', '', r.title), create('span', '', meta(r) || '图片素材'));
      if (r.quote) note.append(create('p', 'hero-excerpt', r.quote.slice(0, 175)));
      note.append(create('small', 'hero-link', r.match ? '查看原文与配图依据  ↗' : '查看图像详情  ↗'));
      counter.textContent = String(current + 1).padStart(2, '0') + ' / ' + picks.length;
      controls.hidden = picks.length < 2;
    }
    rotate(0);
    return hero;
  }

  function overview() {
    const intro = create('header', 'introduction');
    const title = div('headline');
    title.append(create('h1', '', data.title));
    if (data.span) title.append(create('span', 'period', data.span + '   /   资料记年'));
    const note = div('description');
    const shortcuts = div('quick-jump');
    shortcuts.append(button('浏览全部  ↓', () => document.querySelector('#browse').scrollIntoView(), 'down'));
    if (data.stats.quotes && data.kind === 'gallery')
      shortcuts.append(button('阅读 ' + data.stats.quotes + ' 条摘录', () => only('withText'), 'down'));
    if (data.images.length)
      shortcuts.append(
        button(
          '图像 ' + data.images.length,
          () => {
            setPane('images');
            jumpToList();
          },
          'down',
        ),
      );
    note.append(create('p', '', data.intro), shortcuts);
    intro.append(title, note);
    app.append(intro);
    if (data.kind === 'gallery' && picks.length && data.variant === 'A') app.append(pictureStage());
  }

  function card(r) {
    const item = button('', () => detail(r), 'record' + (r.image ? ' illustrated' : ''));
    item.dataset.record = r.id;
    if (r.image) item.append(imageOf(r));
    const text = div('record-copy');
    if (r.notice) text.append(create('strong', 'notice-label', r.notice.label));
    text.append(create('small', '', meta(r) || '资料'), create('h3', '', r.title));
    if (r.quote) text.append(create('p', '', r.quote.slice(0, 96)));
    if (data.kind === 'report') {
      const t = tableIndex.get(r.source + '|' + r.sheet),
        cells = t?.lines.get(r.row);
      if (cells)
        text.append(
          create(
            'p',
            '',
            t.columns
              .slice(0, 5)
              .map((k, i) => k + ' ' + cells[i])
              .join('  /  '),
          ),
        );
    }
    text.append(
      create('span', 'origin', [r.source.split('/').at(-1), r.sheet, rowLabel(r)].filter(Boolean).join(' · ')),
    );
    item.append(text);
    return item;
  }

  function metrics() {
    const panel = create('section', 'statistics');
    const fmt = (n) => n.toLocaleString('zh-CN', { maximumFractionDigits: 2 });
    for (const sheet of data.tables) {
      const part = div('stats');
      part.append(
        create('h2', '', sheet.source.split('/').at(-1) + '  ' + sheet.sheet),
        create('small', '', sheet.rows.length + ' 条记录'),
      );
      for (const m of sheet.metrics.slice(0, 8)) {
        const d = div('metric');
        d.append(
          create('strong', '', m.name),
          create('span', '', '均值 ' + fmt(m.average) + '   ·   合计 ' + fmt(m.total)),
          create('small', '', '范围 ' + fmt(m.min) + ' 至 ' + fmt(m.max)),
        );
        part.append(d);
      }
      panel.append(part);
    }
    if (panel.childElementCount) app.append(panel);
  }

  function recordKeys(r) {
    const t = tableIndex.get(r.source + '|' + r.sheet);
    return [
      r.title,
      r.quote,
      r.source,
      r.category,
      r.date,
      r.event,
      r.person,
      r.place,
      ...(r.aliases ?? []),
      ...(t?.lines.get(r.row) ?? []),
    ]
      .join(' ')
      .toLowerCase();
  }
  const keyCache = new Map();
  const main = create('section', 'browse');
  main.id = 'browse';
  const tabs = div('tabs');
  const input = create('input', 'search');
  input.type = 'search';
  input.setAttribute('aria-label', '搜索资料');
  input.placeholder = '搜索题名、内容或来源';
  const years = create('select');
  years.setAttribute('aria-label', '选择年份');
  const categories = create('select');
  categories.setAttribute('aria-label', '选择类别');
  const answer = div('matches');
  const extras = div('extra-filters');
  const linked = div('pinned-query');
  function jumpToList() {
    shelf.scrollIntoView({ block: 'start' });
  }
  function filterBy(term) {
    setPane('records');
    state.link = term.chart ? term : { ...term, ids: new Set(term.refs) };
    search();
    jumpToList();
  }
  function only(name) {
    setPane('records');
    state[name] = true;
    search();
    jumpToList();
  }
  function matchesLink(r, item) {
    if (!item.chart) return item.ids.has(r.id);
    const chart = item.chart;
    if (r.source !== chart.source || r.sheet !== chart.sheet) return false;
    const table = tableIndex.get(r.source + '|' + r.sheet);
    const cells = table.lines.get(r.row);
    return (
      Boolean(cells[table.columns.indexOf(chart.metric)]) &&
      (cells[table.columns.indexOf(chart.column)].slice(0, 60) || '未分类') === item.value
    );
  }
  const list = div('records');
  const more = button(
    '展示更多',
    () => {
      state.limit += 24;
      render();
    },
    'more',
  );

  function matches(r) {
    if (state.link && !matchesLink(r, state.link)) return false;
    if (state.withImage && !r.image) return false;
    if (state.withText && !r.quote) return false;
    if (state.withNotice && !r.notice) return false;
    if (state.year && String(r.year) !== state.year) return false;
    if (state.category && r.category !== state.category) return false;
    if (!state.filter) return true;
    if (!keyCache.has(r.id)) keyCache.set(r.id, recordKeys(r));
    return keyCache.get(r.id).includes(state.filter);
  }

  function render() {
    linked.replaceChildren();
    if (state.link)
      linked.append(
        button('限定「' + state.link.value + '」 ×', () => {
          state.link = null;
          search();
        }),
      );
    for (const b of extras.children) b.setAttribute('aria-pressed', String(!!state[b.dataset.flag]));
    for (const b of main.querySelectorAll('.timeline button'))
      b.setAttribute('aria-pressed', String(b.dataset.year === state.year));
    const visible = panes[pane].filter(matches);
    list.className =
      'records ' + (pane === 'images' ? 'tiles' : pane === 'text' || data.kind === 'reader' ? 'reading' : '');
    list.replaceChildren(...visible.slice(0, state.limit).map(card));
    answer.textContent = visible.length
      ? '显示 ' + Math.min(state.limit, visible.length) + ' / ' + visible.length + ' 条'
      : '没有匹配项，换个关键词或清除筛选。';
    more.hidden = visible.length <= state.limit;
    answer.dataset.count = String(visible.length);
  }
  function search() {
    state.filter = input.value.trim().toLowerCase();
    state.year = years.value;
    state.category = categories.value;
    state.limit = 24;
    render();
  }
  function selectOptions(select, label, values) {
    select.replaceChildren(new Option(label, ''));
    for (const v of values) select.append(new Option(String(v), String(v)));
    select.hidden = values.length < 2;
  }
  function setPane(key) {
    pane = key;
    state.link = null;
    state.withImage = false;
    state.withText = false;
    state.withNotice = false;
    extras.hidden = key !== 'records';
    for (const b of tabs.children) b.setAttribute('aria-pressed', String(b.dataset.pane === key));
    const vals = (k) => [...new Set(panes[key].map((r) => r[k]).filter(Boolean))].sort();
    selectOptions(years, '全部年份', vals('year'));
    selectOptions(categories, '全部类别', vals('category'));
    input.value = '';
    search();
  }

  function timeline() {
    const groups = new Map(data.timeline.map((item) => [item.year, item.ids]));
    if (groups.size < 2) return;
    const strip = div('timeline');
    const peak = Math.max(...Array.from(groups.values(), (g) => g.length));
    for (const [year, group] of groups) {
      const b = button('', () => {
        const next = state.year === String(year) ? '' : String(year);
        if (pane !== 'records') setPane('records');
        years.value = next;
        search();
      });
      b.dataset.year = String(year);
      const bar = create('meter');
      bar.min = 0;
      bar.max = peak;
      bar.value = group.length;
      b.title = year + ' 年 · ' + group.length + ' 条';
      b.append(create('small', '', String(group.length)), bar, create('span', '', year));
      strip.append(b);
    }
    main.append(create('h2', 'distribution', '按年浏览'), strip);
  }
  const shelf = div('shelf');
  function setup() {
    const panels = window.makeExploration({
      data,
      create,
      div,
      button,
      byId,
      detail,
      filterBy,
      imageOf,
    });
    navigation(panels.nav);
    overview();
    if (data.variant === 'A') app.append(...panels.collection);
    if (data.kind === 'report' && !data.charts.length) metrics();
    timeline();
    for (const [key, values] of Object.entries(panes)) {
      if (!values.length) continue;
      const tab = button(labels[key] + ' ' + values.length, () => setPane(key));
      tab.dataset.pane = key;
      tabs.append(tab);
    }
    const filters = div('filters');
    filters.append(
      input,
      years,
      categories,
      button('重置', () => setPane(pane), 'reset'),
    );
    shelf.append(tabs, filters);
    const toggle = (name, label) => {
      const b = button(label, () => {
        state[name] = !state[name];
        search();
      });
      b.dataset.flag = name;
      extras.append(b);
    };
    if (rows.some((r) => r.image)) toggle('withImage', '只看有图');
    if (rows.some((r) => r.quote)) toggle('withText', '只看有摘录');
    if (rows.some((r) => r.notice)) toggle('withNotice', '只看待核');
    input.addEventListener('input', search);
    years.addEventListener('change', search);
    categories.addEventListener('change', search);
    const results = div('result-bar');
    results.append(answer, linked, extras);
    main.append(shelf, results, list, more);
    app.append(main);
    if (data.variant === 'B') app.append(...panels.collection);
    if (data.kind === 'gallery' && picks.length && data.variant === 'B') app.append(pictureStage());
    dialog.addEventListener('click', (e) => {
      if (e.target === dialog) dialog.close();
    });
    setPane(pane);
    if (data.issues.some((i) => i.kind === 'missing')) {
      const missing = button('原件有缺失，查看本次收录范围  ↗', quality, 'scope-note');
      app.querySelector('nav').after(missing);
    }
    app.append(create('footer', '', '整理自本地资料   /   ' + data.title));
    app.dataset.ready = String(data.records.length);
  }
  setup();
})();
