import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { minimalEnv } from './managed-process.mjs';
import { applyProjectFiles, readProjectFiles, validateProjectFiles } from './project-files.mjs';
import { assertCompiledManifest, compiledManifestDefinition } from './verification-contract.mjs';
import { startWebRuntime } from './web-runtime.mjs';
import { runBrowserCreateRace } from './browser-create-race.mjs';
import { createBrowserNetworkDiagnostics } from './browser-network-diagnostics.mjs';
import { browserExpectedRejections } from './verification-behavior-witnesses.mjs';
import { normalizeBrowserScenario, copyBrowserScenarioData, browserScenarioChecks, browserScenarioPolicyHash, browserScenarioGroups,
  browserScenarioGuardId, browserScenarioExpectedProcesses, expectedBrowserOutcome, scopedClickEvidence, dragEvidence } from './browser-scenario-contract.mjs';
export { browserScenarioChecks, browserScenarioPolicyHash } from './browser-scenario-contract.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail = code => { throw Object.assign(new Error('浏览器清单、来源、执行或停止证据未满足。'), { code }); };
const need = (condition, code = 'browser_assertion') => { if (!condition) fail(code); };
const views = [{ id: 'DESKTOP', width: 1365, height: 900 }, { id: 'MOBILE', width: 390, height: 844 }];
const bindingKeys = ['projectId', 'runId', 'taskId', 'attemptId', 'specRevision', 'planRevision', 'candidateCommit', 'sourceHash', 'manifestHash', 'browserPolicyHash', 'reviewPolicyHash'];
const redirectStatuses = new Set([301, 302, 303, 307, 308]);
const membershipEvidence = step => ({ container: step.testId, item: step.itemTestId, label: step.value });
const orderEvidence = step => ({ container: step.testId, item: step.itemTestId, values: step.values });
const replacedObserverContext = /^(?:cdpSession\.send: )?Protocol error \(Runtime\.callFunctionOn\): Cannot find context with specified id$/u;

function visibleLabeledItem(page, testId, sourceText) {
  const item = page.getByTestId(testId), label = page.getByText(sourceText, { exact: true }).filter({ visible: true });
  return item.filter({ has: label }).or(item.and(label)).filter({ visible: true });
}

function visibleBox(box, view) {
  if (!box) return null;
  const left = Math.max(0, box.x), right = Math.min(view.width, box.x + box.width);
  const top = Math.max(0, box.y), bottom = Math.min(view.height, box.y + box.height);
  return left < right && top < bottom ? { x: (left + right) / 2, y: (top + bottom) / 2, width: right - left, height: bottom - top } : null;
}

async function confirmedRedirect(response, origin, requested, expected, waitForResponse) {
  if (response.url() !== expected) return false;
  let request = response.request();
  if (request.url() !== expected) return false;
  // Chromium bounds redirect chains at 20 hops. Require a server response
  // for every hop and trace the final navigation back to the declared URL.
  for (let hops = 0; hops <= 20; hops++) {
    const prior = request.redirectedFrom();
    if (!prior) return hops > 0 && request.url() === requested;
    if (hops === 20) return false;
    const target = new URL(prior.url());
    if (target.origin !== origin || target.username || target.password) return false;
    const redirect = await waitForResponse(prior.response());
    if (!redirect || redirect.url() !== prior.url() || !redirectStatuses.has(redirect.status())) return false;
    request = prior;
  }
  return false;
}

async function trustedDirectory(raw) {
  need(typeof raw === 'string' && path.isAbsolute(raw) && !raw.includes('\0') && path.resolve(raw) !== path.parse(raw).root, 'invalid_options');
  let current = path.parse(path.resolve(raw)).root;
  for (const segment of path.resolve(raw).slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment); try { await mkdir(current, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    const info = await lstat(current), canonical = await realpath(current);
    need(info.isDirectory() && !info.isSymbolicLink() && (process.platform === 'win32' ? canonical.toLowerCase() === current.toLowerCase() : canonical === current), 'invalid_options');
  }
  return path.resolve(raw);
}
async function launchEdge({ signal, timeoutMs }) {
  const { chromium } = await import('playwright-core'); need(!signal.aborted, 'cancelled');
  const server = await chromium.launchServer({ channel: 'msedge', headless: true, chromiumSandbox: true, env: minimalEnv(), timeout: Math.min(10000, timeoutMs),
    args: ['--disable-background-networking', '--disable-component-update', '--disable-sync', '--disable-extensions', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'] });
  const child = server.process(); let exited = child.exitCode !== null || child.signalCode !== null, resolveExit, browser, closing;
  const exit = new Promise(resolve => { resolveExit = resolve; }); if (exited) resolveExit(); child.once('close', () => { exited = true; resolveExit(); });
  const close = () => closing ??= (async () => {
    const settle = async (pending, ms) => { let timer; try { await Promise.race([pending, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('close timeout')), ms); })]); } finally { clearTimeout(timer); } };
    try { await settle((async () => { try { await browser?.close(); } finally { await server.close(); } await exit; })(), 5000); }
    catch { try { await settle(server.kill().then(() => exit), 3000); } catch { /* Confirmation below remains false. */ } }
    return { kind: 'browser', pid: child.pid ?? null, status: exited ? 'stopped' : 'reconciliation_required', exitCode: child.exitCode, terminationConfirmed: exited };
  })();
  try { need(!signal.aborted, 'cancelled'); browser = await chromium.connect(server.wsEndpoint(), { timeout: Math.min(5000, timeoutMs) }); need(!signal.aborted, 'cancelled'); return { browser, pid: child.pid, version: browser.version(), close }; }
  catch (cause) { const processRecord = await close(); throw Object.assign(cause, { processRecord }); }
}
function optionsData(raw) {
  need(raw && Object.getPrototypeOf(raw) === Object.prototype, 'invalid_options');
  const own = Object.getOwnPropertyDescriptors(raw), allowed = ['rootDir', 'files', 'manifest', 'binding', 'signal', 'executable', 'timeoutMs', 'datasetSeed'];
  need(Reflect.ownKeys(raw).every(key => typeof key === 'string' && allowed.includes(key) && own[key].enumerable && Object.hasOwn(own[key], 'value')), 'invalid_options');
  return Object.fromEntries(Object.keys(own).map(key => [key, own[key].value]));
}
/** Adapters exist only on this trusted factory; the production function accepts none. */
export function createBrowserScenarioService(adapters = {}) {
  need(adapters && Object.getPrototypeOf(adapters) === Object.prototype, 'invalid_options');
  const own = Object.getOwnPropertyDescriptors(adapters);
  need(Reflect.ownKeys(adapters).every(key => typeof key === 'string' && ['startRuntime', 'launchBrowser'].includes(key) && Object.hasOwn(own[key], 'value') && typeof own[key].value === 'function'), 'invalid_options');
  const startRuntime = own.startRuntime?.value ?? startWebRuntime, launchBrowser = own.launchBrowser?.value ?? launchEdge;
  return async function run(raw = {}) {
    const report = { status: 'error', binding: null, sourceHash: null, manifestHash: null, browserPolicyHash: browserScenarioPolicyHash, checks: [], processes: [], terminationConfirmed: false, browser: { version: null, closed: true }, coverage: 'structural_only', error: null, workspace: null };
    const controller = new AbortController(), resources = new Set(), contexts = new Set(), pending = new Set(), stops = new Map(), processes = [];
    let options, binding, definition, canonicalFiles, session, timer, deadline, datasetMethods, rejections, timedOut = false, diagnosticExceeded = false, uncertain = false, finishing = false, finished = false, browserStarted = false;
    const checks = new Map(), snapshots = [], abort = () => controller.abort();
    const remember = record => { if (record && !finished && !processes.includes(record)) processes.push(record); };
    const guard = () => {
      need(!uncertain, 'reconciliation_required');
      if (deadline && Date.now() >= deadline) { timedOut = true; controller.abort(); }
      need(!controller.signal.aborted, timedOut ? 'timed_out' : 'cancelled');
      assertCompiledManifest(options.manifest, Object.fromEntries(['projectId', 'runId', 'specRevision', 'planRevision'].map(key => [key, binding[key]])));
    };
    const remaining = () => Math.max(1, deadline - Date.now());
    const bounded = async (promise, actionEnd = null) => {
      const work = Promise.resolve(promise); work.catch(() => {}); let listener, actionTimer;
      try {
        guard(); const waits = [work, new Promise((_, reject) => { listener = () => reject(Object.assign(new Error('interrupted'), { code: timedOut ? 'timed_out' : 'cancelled' })); controller.signal.addEventListener('abort', listener, { once: true }); if (controller.signal.aborted) listener(); })];
        if (actionEnd !== null) waits.push(new Promise((_, reject) => { actionTimer = setTimeout(() => reject(Object.assign(new Error('browser action timed out'), { code: 'browser_assertion' })), Math.max(0, actionEnd - Date.now())); }));
        return await Promise.race(waits);
      } finally { clearTimeout(actionTimer); controller.signal.removeEventListener('abort', listener); }
    };
    const cleanupBound = async (promise, ms = 2500) => { let timer; try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('cleanup unconfirmed')), ms); })]); } finally { clearTimeout(timer); } };
    const stop = (resource, kind) => {
      if (!stops.has(resource)) stops.set(resource, (async () => {
        try { const record = await cleanupBound(Promise.resolve().then(() => kind === 'browser' ? resource.close() : resource.stop()), kind === 'browser' ? 9000 : 3500);
          uncertain ||= record?.terminationConfirmed !== true; remember({ ...record, pid: record?.pid ?? resource.pid ?? null, kind });
          if (kind === 'browser' && !finished) report.browser.closed = record?.terminationConfirmed === true; return record; }
        catch (cause) { uncertain = true; const result = cause?.result ?? cause?.processRecord;
          remember({ ...result, pid: result?.pid ?? resource.pid ?? null, kind, status: 'reconciliation_required', terminationConfirmed: false }); return null; }
      })()); return stops.get(resource);
    };
    const acquire = async (promise, kind) => {
      const work = Promise.resolve(promise); pending.add(work);
      work.then(resource => { pending.delete(work); resources.add(resource); if (finishing) void stop(resource, kind); }, cause => { pending.delete(work); remember(cause?.processRecord ?? cause?.result); });
      const value = await bounded(work); guard(); return value;
    };
    const startBrowser = async () => {
      session = await acquire(launchBrowser({ signal: controller.signal, timeoutMs: remaining() }), 'browser');
      browserStarted = true; report.browser.closed = false;
      need(typeof session.version === 'string' && session.version && session.browser.isConnected());
      report.browser.version = session.version;
    };
    const prepareDataset = async (workspace, phase) => {
      if (options.datasetSeed === undefined) return;
      const work = Promise.resolve().then(() => datasetMethods.preparePlannedVerificationDataset(options.datasetSeed, { workspace, manifest: options.manifest, binding, phase, signal: controller.signal }));
      pending.add(work);
      work.then(receipt => { pending.delete(work); if (!finished) report.dataset.push(receipt); }, cause => {
        pending.delete(work); uncertain ||= cause?.reconciliationRequired === true || cause?.result?.terminationConfirmed === false || cause?.code === 'migration_stop_unknown';
      });
      await bounded(work); guard();
    };
    const mark = (id, passed, actual) => { const item = checks.get(id); if (item) { item.passed = passed; item.actual = actual; } };
    async function inspect(context, page, testId = null, actionEnd = null, sourceText = null, targetTestId = null, order = null, nestedTestId = null, point = null, dragPhase = null) {
      const acquiring = Promise.resolve().then(() => context.newCDPSession(page)); let cdp;
      const detach = resource => cleanupBound(Promise.resolve().then(() => resource.detach()), 500).catch(() => {});
      try {
        cdp = await bounded(acquiring, actionEnd);
        const { frameTree } = await bounded(cdp.send('Page.getFrameTree'), actionEnd);
        const { executionContextId } = await bounded(cdp.send('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: 'taskflow-browser-observer' }), actionEnd);
        const response = await bounded(cdp.send('Runtime.callFunctionOn', { executionContextId, returnByValue: true, arguments: [{ value: testId }, { value: sourceText }, { value: targetTestId }, { value: order }, { value: nestedTestId }, { value: point }, { value: dragPhase }], functionDeclaration: `function(id, exactText, targetId, expectedOrder, nestedId, point, dragPhase) {
          const visible = node => {
            if (!node || !node.getClientRects().length) return false;
            const style = getComputedStyle(node);
            return style.visibility !== 'hidden' && style.visibility !== 'collapse' && style.display !== 'none';
          };
          const normalizeLabel = text => String(text ?? '').replace(/[\\u200b\\u00ad]/gu, '').trim().replace(/\\s+/gu, ' ');
          const labelElements = node => [node, ...node.querySelectorAll('*')].filter(candidate => candidate instanceof HTMLElement && visible(candidate));
          const expected = normalizeLabel(exactText);
          const elements = Array.from(document.querySelectorAll('[data-testid]'));
          const targets = targetId === null ? [] : elements.filter(node => node.getAttribute('data-testid') === targetId);
          const target = targets.length === 1 ? targets[0] : null;
          if (expectedOrder !== null) {
            const items = !visible(target) ? [] : elements.filter(node => node !== target && node.getAttribute('data-testid') === id && target.contains(node) && visible(node));
            const valuesByLabel = new Map(expectedOrder.map(value => [normalizeLabel(value), value]));
            const observedValues = items.slice(0, expectedOrder.length).map(item => {
              const labels = new Set(labelElements(item).map(node => valuesByLabel.get(normalizeLabel(node.innerText))).filter(value => value !== undefined));
              return labels.size === 1 ? labels.values().next().value : null;
            });
            return { count: Math.min(items.length,1001), targetCount: Math.min(targets.length,1001), targetVisible: visible(target), values: observedValues };
          }
          const matches = id === null ? [] : elements.filter(node => node.getAttribute('data-testid') === id
            && (exactText === null || visible(node) && !!expected && labelElements(node).some(candidate => normalizeLabel(candidate.innerText) === expected)));
          const element = matches.length === 1 ? matches[0] : null;
          if (dragPhase !== null) {
            const key = Symbol.for('taskflow-browser-drag-witness'), previous = globalThis[key];
            previous?.controller.abort();
            delete globalThis[key];
            if (dragPhase === 'finished') return { dragStarted: previous?.started === true, dragEnded: previous?.ended === true };
            if (!visible(element)) return { ready: false };
            const controller = new AbortController(), witness = { controller, started: false, ended: false };
            const options = { capture: true, signal: controller.signal };
            element.addEventListener('dragstart', event => { if (event.isTrusted) witness.started = true; }, options);
            element.addEventListener('dragend', event => { if (event.isTrusted && witness.started) witness.ended = true; }, options);
            globalThis[key] = witness;
            return { ready: true };
          }
          if (point !== null) return { hit: visible(element) && element.contains(document.elementFromPoint(point.x, point.y)) };
          if (nestedId !== null) {
            const controls = !visible(element) ? [] : elements.filter(node => node !== element && node.getAttribute('data-testid') === nestedId && element.contains(node) && visible(node));
            return { itemCount: Math.min(matches.length,1001), itemVisible: visible(element), controlCount: Math.min(controls.length,1001) };
          }
          const box = element?.getBoundingClientRect();
          return { count: Math.min(matches.length,1001), visible: visible(element),
            text: element ? String(element.innerText ?? '').slice(0,4097) : null, value: element && typeof element.value === 'string' ? element.value.slice(0,4097) : null,
            width: innerWidth, scroll: Math.max(document.documentElement.scrollWidth,document.body?.scrollWidth||0),
            left: box?.left ?? null, right: box?.right ?? null, top: box?.top ?? null, bottom: box?.bottom ?? null, boxWidth: box?.width ?? null,
            targetCount: Math.min(targets.length,1001), targetVisible: visible(target),
            withinTarget: visible(target) && target.contains(element) };
        }` }), actionEnd);
        need(!response.exceptionDetails && response.result?.value && typeof response.result.value === 'object'); return response.result.value;
      } finally { if (cdp) await detach(cdp); else void acquiring.then(detach).catch(() => {}); }
    }
    async function runView(view, group, workspace) {
      let runtime, violation = false, eventCount = 0, bytes = 0; const local = new Map(), diagnostics = new Map(), pageLogs = new WeakMap(), guardFailures = {};
      const authorizedSessions = new Set(group.steps.filter(step => rejections.has(step.id)).map(step => step.session));
      const reason = code => { guardFailures[code] = Math.min(257, (guardFailures[code] ?? 0) + 1); };
      const security = code => { reason(code); violation = true; if (++eventCount > 256) { diagnosticExceeded = true; controller.abort(); } };
      const observed = value => { bytes += Math.min(100000, String(value).length); if (++eventCount > 256 || bytes > 32768) { reason('diagnostic_limit'); violation = true; diagnosticExceeded = true; controller.abort(); } };
      const observe = expectedOrigin => async (context, page, testId = null, actionEnd = Math.min(deadline, Date.now() + definition.limits.actionTimeoutMs), sourceText = null, targetTestId = null, order = null, nestedTestId = null, point = null, dragPhase = null) => {
        const current = () => !violation && !page.isClosed() && new URL(page.url()).origin === expectedOrigin.origin;
        for (;;) {
          try { return await inspect(context, page, testId, actionEnd, sourceText, targetTestId, order, nestedTestId, point, dragPhase); }
          catch (cause) {
            guard();
            // A same-origin document can replace the isolated world between
            // its creation and the read. Retry only that read, never an action.
            if (!replacedObserverContext.test(cause?.message ?? '') || !current() || Date.now() >= actionEnd) throw cause;
            await bounded(new Promise(resolve => setTimeout(resolve, Math.min(25, Math.max(0, actionEnd - Date.now())))), actionEnd);
            guard(); need(current() && Date.now() < actionEnd);
          }
        }
      };
      async function newContext(origin) {
        guard(); const context = await bounded(session.browser.newContext({ viewport: { width: view.width, height: view.height }, serviceWorkers: 'block', acceptDownloads: false, permissions: [] })); contexts.add(context);
        context.setDefaultTimeout(Math.min(definition.limits.actionTimeoutMs, remaining())); context.setDefaultNavigationTimeout(Math.min(definition.limits.actionTimeoutMs, remaining()));
        await bounded(context.route('**/*', async route => {
          let allowed = false; try { const target = new URL(route.request().url()); allowed = target.origin === origin.origin && !target.username && !target.password; } catch { /* Deny malformed URLs. */ }
          if (allowed) await route.continue().catch(() => { security('route_failure'); }); else { security('external_request'); await route.abort().catch(() => {}); }
        }));
        await bounded(context.routeWebSocket(/.*/, async socket => { security('websocket'); await socket.close({ code: 1008, reason: 'Only declared HTTP browser actions are allowed' }).catch(() => {}); }));
        let pageSeen = false;
        context.on('page', page => {
          if (pageSeen) { security('unexpected_page'); void page.close().catch(() => {}); return; } pageSeen = true;
          const logs = { pageErrors: [], consoleErrors: [] };
          pageLogs.set(page, logs);
          page.on('pageerror', cause => {
            observed(cause.message);
            if (logs.pageErrors.length < 4) logs.pageErrors.push(String(cause.message ?? '').replace(/[\r\n]+/gu, ' ').trim().slice(0, 180));
            security('page_error');
          });
          page.on('console', message => {
            observed(message.text());
            if (message.type() !== 'error') return;
            const network = diagnostics.get(page);
            if (network) network.consoleError(message);
            else {
              if (logs.consoleErrors.length < 4) logs.consoleErrors.push(String(message.text() ?? '').replace(/[\r\n]+/gu, ' ').trim().slice(0, 180));
              security('console_error');
            }
          });
          page.on('download', download => { security('download'); void download.cancel().catch(() => {}); });
          page.on('dialog', dialog => { security('dialog'); void dialog.dismiss().catch(() => {}); });
          page.on('framenavigated', frame => { try { if (frame.url() !== 'about:blank' && new URL(frame.url()).origin !== origin.origin) security('navigation'); } catch { security('navigation'); } });
        });
        return context;
      }
      async function openSessions(origin) {
        for (const id of group.sessions) {
          const context = await newContext(origin);
          const page = await bounded(context.newPage());
          const recentApi = [];
          page.on('response', res => {
            try {
              const target = new URL(res.url());
              if (target.origin !== origin.origin) return;
              const req = res.request();
              if (req.resourceType() === 'fetch' || req.resourceType() === 'xhr' || target.pathname.startsWith('/api')) {
                recentApi.push({ method: req.method(), path: target.pathname.slice(0, 120), status: res.status() });
                if (recentApi.length > 6) recentApi.shift();
              }
            } catch {}
          });
          local.set(id, { context, page, recentApi }); guard();
          if (authorizedSessions.has(id)) {
            const network = await bounded(createBrowserNetworkDiagnostics({ context, page, origin: origin.origin,
              onDenied: () => security('console_error'),
              onExpected: witness => (report.expectedNetworkRejections ??= []).push({ checkId: `BROWSER-${view.id}-${witness.stepId}`, ...witness }),
            }));
            diagnostics.set(page, network);
          }
        }
      }
      async function closeSessions() {
        for (const { context, page } of local.values()) {
          const network = diagnostics.get(page);
          if (network) {
            try { await cleanupBound(network.close(), 1500); }
            catch { security('context_close'); }
            diagnostics.delete(page);
          }
          try { await cleanupBound(Promise.resolve().then(() => context.close()), 1500); contexts.delete(context); }
          catch { security('context_close'); }
        }
        local.clear();
      }
      async function checkNetwork() {
        for (const network of diagnostics.values()) await bounded(network.check());
      }
      async function click(step, page, control, timeout, actionEnd) {
        const expected = rejections.get(step.id);
        if (!expected) return bounded(control.click({ timeout }), actionEnd);
        const network = diagnostics.get(page); need(network);
        network.begin(step.id, expected);
        try { return await bounded(control.click({ timeout }), actionEnd); }
        finally { await bounded(network.end(), actionEnd); }
      }
      async function assertViewports(observePage) {
        for (const { context, page } of local.values()) {
          const state = await observePage(context, page);
          need(state.width === view.width && state.scroll <= state.width + 1);
        }
      }
      try {
        const phase = group.id === null ? `browser-${view.id}` : `browser-${view.id}-${group.id}`;
        await prepareDataset(workspace, phase); guard();
        guard(); runtime = await acquire(startRuntime({ workspace, executable: options.executable, signal: controller.signal, timeoutMs: remaining(), requestTimeoutMs: Math.min(definition.limits.actionTimeoutMs, remaining()), maxOutputBytes: 262144 }), 'runtime');
        guard(); const origin = new URL(runtime.url); need(origin.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname) && !origin.username && !origin.password && runtime.url === origin.origin);
        const observePage = observe(origin);

        async function nativeDrag(context, page, step, source, target, actionEnd) {
          const timeout = () => { guard(); const value = Math.min(actionEnd - Date.now(), remaining()); need(!violation && value > 0); return value; };
          // A partly visible destination can scroll even if its center is in view. Start the
          // Chromium drag on the exact source before the destination can shift the document.
          await bounded(source.hover({ timeout: timeout() }), actionEnd);
          const start = visibleBox(await bounded(source.boundingBox({ timeout: timeout() }), actionEnd), view);
          need(start);
          const direction = (position, extent) => position + 15 < extent ? 15 : -15;
          const nudge = start.width >= start.height ? { x: start.x + direction(start.x, view.width), y: start.y }
            : { x: start.x, y: start.y + direction(start.y, view.height) };
          timeout(); await bounded(page.mouse.move(start.x, start.y), actionEnd);
          const sourceHit = await observePage(context, page, step.testId, actionEnd, step.sourceText ?? null, null, null, null, { x: start.x, y: start.y });
          need(sourceHit.hit === true);
          const staying = step.expect === 'stay';
          if (staying) {
            const witness = await observePage(context, page, step.testId, actionEnd, step.sourceText, null, null, null, null, 'prepare');
            need(witness.ready === true);
          }
          timeout(); await bounded(page.mouse.down(), actionEnd);
          timeout(); await bounded(page.mouse.move(nudge.x, nudge.y, { steps: 3 }), actionEnd);
          await bounded(target.scrollIntoViewIfNeeded({ timeout: timeout() }), actionEnd);
          const end = visibleBox(await bounded(target.boundingBox({ timeout: timeout() }), actionEnd), view);
          need(end);
          timeout(); await bounded(page.mouse.move(end.x, end.y, { steps: 4 }), actionEnd);
          const deltaX = end.width > 2 ? 1 : 0, deltaY = !deltaX && end.height > 2 ? 1 : 0;
          const release = { x: end.x + deltaX, y: end.y + deltaY };
          timeout(); await bounded(page.mouse.move(release.x, release.y), actionEnd);
          if (staying) {
            const targetHit = await observePage(context, page, step.targetTestId, actionEnd, null, null, null, null, release);
            need(targetHit.hit === true);
          }
          timeout(); await bounded(page.mouse.up(), actionEnd);
          if (staying) return observePage(context, page, null, actionEnd, null, null, null, null, null, 'finished');
        }
        await openSessions(origin);
        for (const step of group.steps) {
          const checkId = `BROWSER-${view.id}-${step.id}`;
          let observation = null;
          try {
            await checkNetwork();
            guard(); need(!violation); let { context, page } = local.get(step.session);
            let previousBrowserPid = null;
            if (step.op === 'relaunchBrowser') {
              await assertViewports(observePage);
              await closeSessions();
              const stopped = await stop(session, 'browser');
              previousBrowserPid = stopped?.pid;
              observation = { previousBrowserPid, terminationConfirmed: stopped?.terminationConfirmed === true };
              guard();
              need(!violation && Number.isSafeInteger(previousBrowserPid) && previousBrowserPid > 0 &&
                previousBrowserPid === session.pid && stopped.status === 'stopped' && stopped.exitCode === 0);
              await startBrowser();
              observation.browserPid = session.pid ?? null;
              need(Number.isSafeInteger(session.pid) && session.pid > 0 && session.pid !== previousBrowserPid);
              await openSessions(origin);
              ({ context, page } = local.get(step.session));
            }
            if (step.op === 'createWithDelayedLoad') {
              let isolatedRuntime, isolatedContext, isolatedStop;
              try {
                guard(); const target = await bounded(mkdtemp(path.join(report.workspace, `race-${view.id.toLowerCase()}-`))); snapshots.push(target);
                need((await bounded(applyProjectFiles({ workspace: target, files: canonicalFiles }))).sourceHash === report.sourceHash); guard();
                await prepareDataset(target, `race-${view.id}-${step.id}`); guard();
                isolatedRuntime = await acquire(startRuntime({ workspace: target, executable: options.executable, signal: controller.signal, timeoutMs: remaining(), requestTimeoutMs: Math.min(definition.limits.actionTimeoutMs, remaining()), maxOutputBytes: 262144 }), 'runtime');
                const isolatedOrigin = new URL(isolatedRuntime.url); need(isolatedOrigin.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(isolatedOrigin.hostname) && !isolatedOrigin.username && !isolatedOrigin.password && isolatedRuntime.url === isolatedOrigin.origin);
                isolatedContext = await newContext(isolatedOrigin);
                observation = await runBrowserCreateRace({ step, context: isolatedContext, origin: isolatedOrigin.origin, actionTimeoutMs: definition.limits.actionTimeoutMs, remaining, guard, bounded, inspect: observe(isolatedOrigin), violated: () => violation });
              } catch (cause) { observation = cause?.observation ?? observation; throw cause; }
              finally {
                if (isolatedContext) {
                  try { await cleanupBound(Promise.resolve().then(() => isolatedContext.close()), 1500); }
                  catch { security('context_close'); }
                  contexts.delete(isolatedContext);
                }
                if (isolatedRuntime) isolatedStop = await stop(isolatedRuntime, 'runtime');
              }
              guard(); need(!violation && isolatedStop?.terminationConfirmed === true && isolatedStop.status === 'stopped' && isolatedStop.exitCode === 0 && isolatedStop.stopAcknowledged === true && isolatedStop.sourceUnchanged === true);
              mark(checkId, true, JSON.stringify(observation));
            } else if (step.op === 'goto' || step.op === 'relaunchBrowser') {
              const expectedPath = step.expectedPath ?? step.path, requested = `${origin.origin}${step.path}`;
              const expected = `${origin.origin}${expectedPath}`, redirectExpected = expected !== requested;
              const timeout = Math.min(definition.limits.actionTimeoutMs, remaining()), actionEnd = Date.now() + timeout;
              const response = await bounded(page.goto(requested, { waitUntil: 'domcontentloaded', timeout }), actionEnd);
              observation = { ...observation, status: response?.status() ?? null, sameTarget: page.url() === expected };
              need(response && response.status() < 400 && observation.sameTarget);
              if (redirectExpected) {
                observation.redirectConfirmed = await confirmedRedirect(response, origin.origin, requested, expected, pendingResponse => bounded(pendingResponse, actionEnd));
                need(observation.redirectConfirmed && page.url() === expected);
              }
              guard(); need(!violation);
              mark(checkId, true, step.op === 'goto' ? expectedPath : JSON.stringify({
                ...expectedBrowserOutcome(step), previousBrowserPid, browserPid: session.pid, terminationConfirmed: true,
              }));
            } else if (step.op === 'drag') {
              const actionEnd = Math.min(deadline, Date.now() + definition.limits.actionTimeoutMs);
              const staying = step.expect === 'stay';
              let sourceState, targetState;
              for (;;) {
                sourceState = await observePage(context, page, step.testId, actionEnd, step.sourceText, step.sourceText === undefined ? null : step.targetTestId);
                targetState = await observePage(context, page, step.targetTestId, actionEnd);
                observation = { sourceCount: sourceState.count, sourceVisible: sourceState.visible, targetCount: targetState.count, targetVisible: targetState.visible };
                guard(); need(!violation && sourceState.count <= 1 && targetState.count <= 1 && Date.now() < actionEnd);
                if (sourceState.count === 1 && sourceState.visible && targetState.count === 1 && targetState.visible) {
                  if (staying) { observation.startedInTarget = sourceState.withinTarget; need(sourceState.withinTarget === true); }
                  else if (step.sourceText !== undefined) need(!sourceState.withinTarget);
                  break;
                }
                await bounded(new Promise(resolve => setTimeout(resolve, Math.min(25, Math.max(0, actionEnd - Date.now())))), actionEnd);
              }
              const target = page.getByTestId(step.targetTestId);
              const source = step.sourceText === undefined ? page.getByTestId(step.testId) : visibleLabeledItem(page, step.testId, step.sourceText);
              const witness = await nativeDrag(context, page, step, source, target, actionEnd);
              if (staying) {
                observation = { ...observation, ...witness };
                need(witness.dragStarted && witness.dragEnded);
              }
              if (step.sourceText !== undefined) {
                for (;;) {
                  const moved = await observePage(context, page, step.testId, actionEnd, step.sourceText, step.targetTestId);
                  observation = { ...observation, [staying ? 'remainedInTarget' : 'movedIntoTarget']: moved.withinTarget };
                  guard(); need(!violation && moved.count <= 1 && Date.now() < actionEnd);
                  if (moved.count === 1 && moved.visible && moved.withinTarget) break;
                  await bounded(new Promise(resolve => setTimeout(resolve, Math.min(25, Math.max(0, actionEnd - Date.now())))), actionEnd);
                }
              }
              guard(); need(!violation && Date.now() <= actionEnd);
              mark(checkId, true, JSON.stringify(dragEvidence(step)));
            } else if (step.op === 'click' && step.itemTestId !== undefined) {
              const actionEnd = Math.min(deadline, Date.now() + definition.limits.actionTimeoutMs);
              for (;;) {
                observation = await observePage(context, page, step.itemTestId, actionEnd, step.sourceText, null, null, step.testId);
                guard(); need(!violation && observation.itemCount <= 1 && observation.controlCount <= 1 && Date.now() < actionEnd);
                if (observation.itemCount === 1 && observation.itemVisible && observation.controlCount === 1) break;
                await bounded(new Promise(resolve => setTimeout(resolve, Math.min(25, Math.max(0, actionEnd - Date.now())))), actionEnd);
              }
              // Keep one strict card handle so a re-render cannot retarget the click to another row.
              let card, controls = [];
              try {
                const cardTimeout = Math.min(actionEnd - Date.now(), remaining()); need(cardTimeout > 0);
                card = await bounded(visibleLabeledItem(page, step.itemTestId, step.sourceText).elementHandle({ timeout: cardTimeout }), actionEnd);
                controls = await bounded(card.$$(`[data-testid="${step.testId}"]:visible`), actionEnd);
                const timeout = Math.min(actionEnd - Date.now(), remaining()); guard(); need(!violation && controls.length === 1 && timeout > 0);
                await click(step, page, controls[0], timeout, actionEnd);
              } finally {
                void Promise.allSettled([...controls, ...(card ? [card] : [])].map(handle => Promise.resolve().then(() => handle.dispose())));
              }
              guard(); need(!violation && Date.now() <= actionEnd);
              mark(checkId, true, JSON.stringify(scopedClickEvidence(step)));
            } else if (step.op === 'containsItem') {
              const actionEnd = Math.min(deadline, Date.now() + definition.limits.actionTimeoutMs);
              for (;;) {
                const observed = await observePage(context, page, step.itemTestId, actionEnd, step.value, step.testId);
                observation = { itemCount: observed.count, itemVisible: observed.visible, targetCount: observed.targetCount,
                  targetVisible: observed.targetVisible, withinTarget: observed.withinTarget };
                guard(); need(!violation && observed.count <= 1 && observed.targetCount <= 1 && Date.now() <= actionEnd);
                if (observed.count === 1 && observed.visible && observed.targetCount === 1 && observed.targetVisible && observed.withinTarget) break;
                await bounded(new Promise(resolve => setTimeout(resolve, Math.min(25, Math.max(0, actionEnd - Date.now())))), actionEnd);
              }
              mark(checkId, true, JSON.stringify(membershipEvidence(step)));
            } else if (step.op === 'itemOrder') {
              const actionEnd = Math.min(deadline, Date.now() + definition.limits.actionTimeoutMs);
              for (;;) {
                observation = await observePage(context, page, step.itemTestId, actionEnd, null, step.testId, step.values);
                guard(); need(!violation && observation.targetCount <= 1 && Date.now() <= actionEnd);
                if (observation.targetCount === 1 && observation.targetVisible && observation.count === step.values.length
                  && observation.values.length === step.values.length && observation.values.every((value, index) => value === step.values[index])) break;
                await bounded(new Promise(resolve => setTimeout(resolve, Math.min(25, Math.max(0, actionEnd - Date.now())))), actionEnd);
              }
              mark(checkId, true, JSON.stringify(orderEvidence(step)));
            } else {
              const actionEnd = Math.min(deadline, Date.now() + definition.limits.actionTimeoutMs);
              let actual = await observePage(context, page, step.testId, actionEnd); observation = actual; guard();
              const action = ['fill', 'click', 'select'].includes(step.op);
              if (action) {
                while (actual.count !== 1 || !actual.visible) {
                  need(actual.count <= 1 && Date.now() < actionEnd);
                  await bounded(new Promise(resolve => setTimeout(resolve, Math.min(25, Math.max(0, actionEnd - Date.now())))), actionEnd); guard(); need(!violation);
                  actual = await observePage(context, page, step.testId, actionEnd); observation = actual; guard();
                }
              }
              const fitsViewport = ({ count, visible, width, scroll, left, right, boxWidth }) => count === 1 && visible && width === view.width
                && Number.isFinite(scroll) && scroll <= width + 1 && [left, right, boxWidth].every(Number.isFinite)
                && boxWidth > 0 && left >= -1 && right <= width + 1;
              if (['count', 'visible', 'text', 'value', 'fitsViewport'].includes(step.op)) {
                const matches = state => {
                  if (step.op === 'fitsViewport') return fitsViewport(state);
                  if (step.op === 'count') return state.count === step.value;
                  if (step.op === 'visible') return state.count <= 1 && state.visible === step.value;
                  return state.count === 1 && state[step.op] === step.value;
                };
                while (!matches(actual)) {
                  need(Date.now() < actionEnd && (step.op === 'count' || actual.count <= 1));
                  await bounded(new Promise(resolve => setTimeout(resolve, Math.min(25, Math.max(0, actionEnd - Date.now())))), actionEnd); guard(); need(!violation);
                  actual = await observePage(context, page, step.testId, actionEnd); observation = actual; guard();
                }
              }
              if (step.op === 'count') { need(actual.count === step.value); mark(checkId, true, actual.count); }
              else if (step.op === 'visible') { need(actual.count <= 1 && actual.visible === step.value); mark(checkId, true, actual.visible); }
              else if (step.op === 'fitsViewport') { need(fitsViewport(actual)); mark(checkId, true, true); }
              else {
                need(actual.count === 1);
                if (action) {
                  guard(); need(!violation && actual.visible && Date.now() < actionEnd); const control = page.getByTestId(step.testId), timeout = Math.min(actionEnd - Date.now(), remaining()); need(timeout > 0);
                  if (step.op === 'select') {
                    const selected = await bounded(control.selectOption({ value: step.value }, { timeout }), actionEnd);
                    need(selected.length === 1 && selected[0] === step.value);
                  } else if (step.op === 'click') await click(step, page, control, timeout, actionEnd);
                  else await bounded(control.fill(step.value, { timeout }), actionEnd);
                  guard(); need(!violation && Date.now() <= actionEnd);
                  mark(checkId, true, step.op === 'click' ? '已点击唯一可见控件' : step.value);
                } else { const value = actual[step.op]; need(value === step.value); mark(checkId, true, value); }
              }
            }
            await checkNetwork();
            guard(); need(!violation);
          } catch (cause) {
            const boundedState = observation && Object.fromEntries(Object.entries(observation).map(([key, value]) => [key, typeof value === 'string' ? value.slice(0, 512) : value]));
            const expected = expectedBrowserOutcome(step);
            let pageContext;
            try {
              const sessionState = local.get(step.session);
              if (sessionState?.page && !sessionState.page.isClosed()) {
                const domSnap = await Promise.race([
                  sessionState.page.evaluate(() => {
                    const isVis = el => {
                      const s = getComputedStyle(el);
                      const r = el.getBoundingClientRect();
                      return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0;
                    };
                    const alerts = [...document.querySelectorAll('[role="alert"], [data-testid*="error"], .error')]
                      .filter(isVis).map(el => String(el.innerText ?? '').trim().slice(0, 80)).filter(Boolean).slice(0, 4);
                    const inputs = [...document.querySelectorAll('input, textarea, select')]
                      .filter(isVis)
                      .map(el => ({
                        testId: el.getAttribute('data-testid') || null,
                        type: el.tagName === 'INPUT' ? el.type : el.tagName.toLowerCase(),
                        value: String(el.value ?? '').slice(0, 40),
                        validationMessage: String(el.validationMessage ?? '').slice(0, 80),
                      }))
                      .filter(item => item.validationMessage || (item.testId && item.value === '' && ['date', 'datetime-local', 'number', 'email', 'time'].includes(item.type)))
                      .slice(0, 4);
                    return { alerts, inputs };
                  }),
                  new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 400)),
                ]);
                const api = (sessionState.recentApi || []).slice(-5);
                const logs = pageLogs.get(sessionState.page) ?? { pageErrors: [], consoleErrors: [] };
                if (domSnap.alerts.length || domSnap.inputs.length || api.length || logs.pageErrors.length || logs.consoleErrors.length) {
                  pageContext = {
                    ...(logs.pageErrors.length ? { pageErrors: logs.pageErrors } : {}),
                    ...(logs.consoleErrors.length ? { consoleErrors: logs.consoleErrors } : {}),
                    ...(domSnap.alerts.length ? { visibleAlerts: domSnap.alerts } : {}),
                    ...(domSnap.inputs.length ? { formInputs: domSnap.inputs } : {}),
                    ...(api.length ? { recentApi: api } : {}),
                  };
                }
              }
            } catch {}
            mark(checkId, false, JSON.stringify({
              operation: step.op,
              testId: step.testId ?? null,
              expected,
              observed: boundedState,
              ...(pageContext ? { pageContext } : {}),
              currentGuardSatisfied: !controller.signal.aborted && !violation,
              guardFailures: { ...guardFailures },
            }));
            throw cause;
          }
        }
        await assertViewports(observePage);
        await checkNetwork();
        await closeSessions();
        need(!violation); mark(browserScenarioGuardId(view.id, group), true, '精确同源、无错误与溢出');
      } finally {
        await closeSessions();
        if (runtime) await stop(runtime, 'runtime');
      }
    }
    try {
      options = optionsData(raw); binding = copyBrowserScenarioData(options.binding, 8192);
      need(binding && Object.keys(binding).length === bindingKeys.length && bindingKeys.every(key => typeof binding[key] === 'string'), 'invalid_binding');
      for (const key of ['projectId', 'runId', 'taskId', 'attemptId']) need(/^[A-Za-z0-9_-]{1,128}$/u.test(binding[key]), 'invalid_binding');
      for (const key of ['specRevision', 'planRevision', 'sourceHash', 'manifestHash', 'browserPolicyHash', 'reviewPolicyHash']) need(/^[a-f0-9]{64}$/u.test(binding[key]), 'invalid_binding');
      need(/^[a-f0-9]{40}$/u.test(binding.candidateCommit), 'invalid_binding');
      need(options.signal === undefined || options.signal instanceof AbortSignal, 'invalid_options');
      need(options.executable === undefined || typeof options.executable === 'string' && path.isAbsolute(options.executable) && !options.executable.includes('\0'), 'invalid_options');
      const manifest = compiledManifestDefinition(options.manifest);
      definition = normalizeBrowserScenario(manifest.browser, manifest.requirements);
      rejections = browserExpectedRejections(manifest);
      need(binding.manifestHash === manifest.manifestHash && binding.browserPolicyHash === browserScenarioPolicyHash, 'invalid_binding');
      canonicalFiles = validateProjectFiles(copyBrowserScenarioData(options.files, 4 * 1024 * 1024));
      need(canonicalFiles.some(file => file.path === 'src/app.mjs') && binding.sourceHash === hash(canonicalFiles), 'invalid_binding');
      const budget = options.timeoutMs ?? definition.limits.timeoutMs;
      need(Number.isSafeInteger(budget) && budget >= 1 && budget <= 120000, 'invalid_options');
      deadline = Date.now() + Math.min(budget, definition.limits.timeoutMs);
      timer = setTimeout(() => { timedOut = true; controller.abort(); }, Math.max(1, deadline - Date.now()));
      options.signal?.addEventListener('abort', abort, { once: true }); if (options.signal?.aborted) abort();
      report.binding = binding; report.sourceHash = binding.sourceHash; report.manifestHash = manifest.manifestHash;
      if (options.datasetSeed !== undefined) { report.dataset = []; datasetMethods = await bounded(import('./planned-verification-dataset.mjs')); guard(); }
      report.checks = browserScenarioChecks(definition).map(item => ({ ...item, actual: '未执行，未获得通过结论', passed: false })); report.checks.forEach(item => checks.set(item.id, item));
      guard();
      const root = await bounded(trustedDirectory(options.rootDir)); report.workspace = await bounded(mkdtemp(path.join(root, 'browser-scenario-'))); guard();
      const groups = browserScenarioGroups(definition), runs = [];
      for (const view of views) for (const [index, group] of groups.entries()) {
        const target = path.join(report.workspace, group.id === null ? view.id.toLowerCase() : `${view.id.toLowerCase()}-${index + 1}`);
        await bounded(mkdir(target));
        need((await bounded(applyProjectFiles({ workspace: target, files: canonicalFiles }))).sourceHash === report.sourceHash);
        snapshots.push(target); runs.push({ view, group, target }); guard();
      }
      mark('BROWSER-SNAPSHOT', true, report.sourceHash);
      await startBrowser(); mark('BROWSER-ENGINE', true, session.version);
      for (const { view, group, target } of runs) {
        guard();
        try { await runView(view, group, target); }
        catch { if (controller.signal.aborted || uncertain || !session.browser.isConnected()) throw new Error('interrupted'); }
      }
    } catch (cause) { uncertain ||= cause?.reconciliationRequired === true || cause?.result?.terminationConfirmed === false || cause?.code === 'migration_stop_unknown'; remember(cause?.processRecord ?? cause?.result); report.error = '浏览器执行未获得完整有效结论；请核对批准、来源、预算及停止证据。'; }
    finally {
      finishing = true;
      if (options?.datasetSeed !== undefined && pending.size > 0) controller.abort();
      await cleanupBound(Promise.allSettled([...pending]), 500).catch(() => { uncertain = true; });
      await Promise.allSettled([...contexts].map(context => cleanupBound(Promise.resolve().then(() => context.close()), 1500)));
      await Promise.allSettled([...resources].map(resource => stop(resource, resource === session || resource?.browser ? 'browser' : 'runtime')));
      try {
        guard();
        const expected = browserScenarioExpectedProcesses(definition);
        need(browserStarted && report.browser.closed && processes.length === expected.runtime + expected.browser);
        need(processes.filter(record => record.kind === 'browser').length === expected.browser && processes.filter(record => record.kind === 'runtime').length === expected.runtime);
        need(processes.every(record => record.terminationConfirmed === true && record.status === 'stopped' && record.exitCode === 0 && (record.kind === 'browser' || record.stopAcknowledged === true && record.sourceUnchanged === true)));
        for (const snapshot of snapshots) { need(hash(await readProjectFiles(snapshot)) === report.sourceHash); guard(); }
        if (options.datasetSeed !== undefined) {
          need(report.dataset.length === expected.runtime);
          for (const receipt of report.dataset) datasetMethods.assertPlannedVerificationDatasetReceipt(options.datasetSeed, receipt, { manifest: options.manifest, binding, phase: receipt.phase });
        }
        need(!uncertain && pending.size === 0); mark('BROWSER-FINAL', true, '同版本与正常停止已确认');
      } catch { mark('BROWSER-FINAL', false, '源码、批准或正常停止证据不完整'); }
      // No await or observer can revoke the manifest between this check and publication.
      try { guard(); if (options?.datasetSeed !== undefined) for (const receipt of report.dataset) datasetMethods.assertPlannedVerificationDatasetReceipt(options.datasetSeed, receipt, { manifest: options.manifest, binding, phase: receipt.phase }); } catch { mark('BROWSER-FINAL', false, '最终发布前批准、时间或取消状态已变化'); }
      clearTimeout(timer); if (options?.signal instanceof AbortSignal) options.signal.removeEventListener('abort', abort);
      report.processes = processes; report.terminationConfirmed = !uncertain && pending.size === 0 && processes.every(record => record.terminationConfirmed === true);
      report.status = !report.terminationConfirmed ? 'reconciliation_required' : diagnosticExceeded ? 'failed' : timedOut ? 'timed_out' : controller.signal.aborted ? 'cancelled' : report.checks.length > 0 && report.checks.every(item => item.passed) && !report.error ? 'passed' : browserStarted ? 'failed' : 'error';
      if (report.status !== 'passed') report.error ??= '浏览器清单未全部通过；结构覆盖不等于业务充分。'; finished = true;
    }
    return report;
  };
}
export const runBrowserScenarios = createBrowserScenarioService();
