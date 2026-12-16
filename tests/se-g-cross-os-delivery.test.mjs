import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createZip } from '../lib/core/zip.mjs';
import { readWebArchiveEntries } from '../lib/runtime/web-archive.mjs';
import {
  getTrustedWebShellVariants,
  getWebShellFiles,
  installWebShell,
  verifyWebShell,
} from '../lib/runtime/web-delivery.mjs';
import {
  convertLfToCrlf,
  normalizeLineEndingsToLf,
} from '../lib/runtime/web-shell-variants.mjs';
import {
  sealAgenticDeliveryArchive,
  verifyAgenticDeliveryArchive,
} from '../lib/agentic/delivery/archive.mjs';
import { computeSourceHash } from '../lib/agentic/coder/workspace.mjs';
import { invalidMetricOutputs } from '../lib/agentic/display-integrity.mjs';
import { observeSessionReads } from '../lib/agentic/session-observer.mjs';

const RUNTIME_DIR = new URL('../lib/runtime/', import.meta.url);
const RUNTIME_NAMES = [
  'managed-process.mjs',
  'sandbox-platform.mjs',
  'web-protocol.mjs',
  'web-runtime.mjs',
  'web-worker.cjs',
  'windows-sandbox.mjs',
];

const sha256 = value => createHash('sha256').update(value).digest('hex');
const jsonPretty = value => `${JSON.stringify(value, null, 2)}\n`;
const CANDIDATE_COMMIT = '1234567890abcdef1234567890abcdef12345678';

const CANDIDATE_FILES = [
  {
    path: 'src/app.mjs',
    content: [
      'export async function createApp() {',
      '  return {',
      '    async handle(req) {',
      '      if (req.method === "GET" && req.path === "/api/ping") {',
      '        return { status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ ok: true }) };',
      '      }',
      '      return { status: 200, headers: { "content-type": "text/html" }, body: "<main>ok</main>" };',
      '    },',
      '    close() {},',
      '  };',
      '}',
      '',
    ].join('\n'),
  },
  {
    path: 'public/index.html',
    content: '<!doctype html><html><body><main>ok</main></body></html>\n',
  },
];

const HTTP_TEST_CODE = [
  'import test from "node:test";',
  'import assert from "node:assert/strict";',
  'import { requestJson } from "./harness.mjs";',
  'test("[REQ-001] health endpoint returns ok", async () => {',
  '  const res = await requestJson("/api/ping");',
  '  assert.equal(res.status, 200);',
  '  assert.equal(res.json.ok, true);',
  '});',
  '',
].join('\n');

const BROWSER_TEST_CODE = [
  'import { test, expect } from "./fixtures.mjs";',
  'test("[REQ-001] homepage renders ok", async ({ page }) => {',
  '  await expect(page.locator("main")).toHaveText("ok");',
  '});',
  '',
].join('\n');

function createMockRuntime(onStart = null) {
  return async function startRuntime({ workspace }) {
    if (onStart) await onStart(workspace);
    const appPath = path.join(workspace, 'src', 'app.mjs');
    const mod = await import(`${pathToFileURL(appPath).href}?t=${Date.now()}-${Math.random()}`);
    const tmpDir = path.join(workspace, '.platform', 'tmp');
    await mkdir(tmpDir, { recursive: true });
    const app = await mod.createApp({ databasePath: path.join(tmpDir, 'app.sqlite') });
    const server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const out = await app.handle({
        method: req.method,
        path: req.url,
        headers: {},
        body: Buffer.concat(chunks).toString('utf8'),
      });
      res.writeHead(out.status, out.headers || {});
      res.end(out.body);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    return {
      url: `http://127.0.0.1:${port}`,
      pid: process.pid,
      async stop() {
        server.closeAllConnections?.();
        await new Promise(resolve => server.close(resolve));
        if (typeof app.close === 'function') await app.close();
        return {
          status: 'stopped',
          exitCode: 0,
          stopAcknowledged: true,
          sourceUnchanged: true,
          terminationConfirmed: true,
        };
      },
    };
  };
}

async function sealFixtureArchive({ runner = 'playwright-test' } = {}) {
  const sourceHash = computeSourceHash(CANDIDATE_FILES);
  const acceptance = {
    status: 'passed',
    routing: 'accepted',
    candidateCommit: CANDIDATE_COMMIT,
    sourceHash,
    evidenceIndex: '# Evidence Index\n',
    scripts: {
      httpTestCode: HTTP_TEST_CODE,
      httpHash: sha256(HTTP_TEST_CODE),
      browserTestCode: BROWSER_TEST_CODE,
      browserHash: sha256(BROWSER_TEST_CODE),
      browserTitles: ['[REQ-001] homepage renders ok'],
    },
    review: {
      verdict: 'pass',
      openBlockingIssues: 0,
      advisories: [],
      summary: 'ok',
    },
    execution: {
      http: { passed: 1, failed: 0, cases: [{ name: '[REQ-001] health endpoint returns ok', passed: true }] },
      browserSuite: {
        runner,
        passed: 1,
        failed: 0,
        cases: [{ title: '[REQ-001] homepage renders ok', line: 2, passed: true }],
      },
      browser: { version: 'mock-edge' },
      terminationConfirmed: true,
      sourceUnchanged: true,
    },
  };
  return sealAgenticDeliveryArchive({
    projectId: 'proj-se-g',
    runId: 'run-se-g-001',
    requirements: 'Build a minimal ping app.',
    spec: { title: 'Ping App', requirements: [{ id: 'REQ-001', title: 'Ping', priority: 'P0' }] },
    files: CANDIDATE_FILES,
    candidateCommit: CANDIDATE_COMMIT,
    acceptance,
  });
}

function repackArchive(baseZipBytes, mutate) {
  const { entries } = readWebArchiveEntries(baseZipBytes);
  const files = new Map([...entries].map(([name, item]) => [name, item.content]));
  const manifest = JSON.parse(files.get('delivery/manifest.json'));
  files.delete('delivery/manifest.json');
  const rebuildFilesList = () => [...files.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([filePath, content]) => ({
      path: filePath,
      sha256: sha256(content),
      bytes: Buffer.byteLength(content, 'utf8'),
    }));
  const customFilesList = mutate({ files, manifest, rebuildFilesList });
  if (customFilesList !== false) {
    manifest.files = Array.isArray(customFilesList) ? customFilesList : rebuildFilesList();
  }
  const ordered = [...files.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([name, content]) => ({ name, content }));
  ordered.push({ name: 'delivery/manifest.json', content: jsonPretty(manifest) });
  const zipBytes = createZip(ordered);
  return { zipBytes, sha256: sha256(zipBytes), manifest };
}

function replaceShellInArchive(baseZipBytes, shellFiles, shellHash = sha256(JSON.stringify(shellFiles))) {
  return repackArchive(baseZipBytes, ({ files, manifest }) => {
    for (const file of shellFiles) {
      files.set(file.path, file.content);
    }
    manifest.shellHash = shellHash;
  });
}

function rebuildServerWithRuntime(baseServerSource, runtimeFiles) {
  const integrity = runtimeFiles.map(file => ({
    path: file.path,
    bytes: Buffer.byteLength(file.content, 'utf8'),
    sha256: sha256(file.content),
  }));
  return baseServerSource.replace(
    /const runtimeIntegrity = \[.*?\];/u,
    `const runtimeIntegrity = ${JSON.stringify(integrity)};`,
  );
}

function passColdStart(onWorkspace = null) {
  return async workspace => {
    if (onWorkspace) await onWorkspace(workspace);
    return {
      command: 'npm start',
      skipped: false,
      passed: true,
      started: true,
      httpStatus: 200,
      stopAcknowledged: true,
      portClosed: true,
      forced: false,
      terminationConfirmed: true,
      exitCode: 0,
      error: null,
    };
  };
}

test('getWebShellFiles and getTrustedWebShellVariants are deterministic across LF, CRLF, and mixed Git autocrlf checkouts', async () => {
  const rawSources = new Map(await Promise.all(
    RUNTIME_NAMES.map(async name => [name, await readFile(new URL(name, RUNTIME_DIR), 'utf8')]),
  ));
  const readers = {
    allLf: async name => normalizeLineEndingsToLf(rawSources.get(name)),
    allCrlf: async name => convertLfToCrlf(rawSources.get(name)),
    winSandboxLf: async name => (name === 'sandbox-platform.mjs'
      ? normalizeLineEndingsToLf(rawSources.get(name))
      : convertLfToCrlf(rawSources.get(name))),
    arbitraryMixed: async name => {
      const lf = normalizeLineEndingsToLf(rawSources.get(name));
      if (name === 'web-runtime.mjs') return lf;
      if (name === 'web-worker.cjs') return lf.replace('\n', '\r\n');
      return convertLfToCrlf(lf);
    },
  };

  const baselineShell = await getWebShellFiles({ readRuntimeFile: readers.allLf });
  const baselineHash = sha256(JSON.stringify(baselineShell));
  const baselineVariants = await getTrustedWebShellVariants({ readRuntimeFile: readers.allLf });

  for (const [label, readRuntimeFile] of Object.entries(readers)) {
    const shell = await getWebShellFiles({ readRuntimeFile });
    assert.equal(sha256(JSON.stringify(shell)), baselineHash, `${label} shellHash must match canonical LF`);
    assert.deepEqual(shell, baselineShell, `${label} shell files must match byte-for-byte`);
    for (const file of shell) {
      assert.equal(file.content.includes('\r\n'), false, `${label} ${file.path} must not contain CRLF`);
    }
    const variants = await getTrustedWebShellVariants({ readRuntimeFile });
    assert.deepEqual(
      variants.map(v => ({ id: v.id, legacy: v.legacy, shellHash: v.shellHash })),
      baselineVariants.map(v => ({ id: v.id, legacy: v.legacy, shellHash: v.shellHash })),
      `${label} variants must be checkout-invariant`,
    );
  }

  assert.deepEqual(
    baselineVariants.map(v => v.id),
    ['canonical-lf', 'legacy-crlf', 'legacy-windows-sandbox-lf'],
  );
  assert.equal(new Set(baselineVariants.map(v => v.shellHash)).size, 3);

  for (const variant of baselineVariants) {
    const server = variant.files.find(f => f.path === 'server.mjs');
    const match = /const runtimeIntegrity = (\[.*?\]);/u.exec(server.content);
    assert.ok(match, `${variant.id} server.mjs must embed runtimeIntegrity`);
    const integrity = JSON.parse(match[1]);
    assert.equal(integrity.length, RUNTIME_NAMES.length);
    for (const item of integrity) {
      const runtimeFile = variant.files.find(f => f.path === item.path);
      assert.equal(item.bytes, Buffer.byteLength(runtimeFile.content, 'utf8'));
      assert.equal(item.sha256, sha256(runtimeFile.content));
    }
  }
});

test('installWebShell writes canonical LF shell and verifyWebShell rejects CRLF replacement in workspace', async t => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'se-g-shell-ws-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));

  const installed = await installWebShell({ workspace });
  const verified = await verifyWebShell({ workspace });
  assert.equal(verified.hash, installed.hash);

  const runtimePath = path.join(workspace, 'runtime', 'web-runtime.mjs');
  const installedText = await readFile(runtimePath, 'utf8');
  assert.equal(installedText.includes('\r\n'), false);

  await writeFile(runtimePath, convertLfToCrlf(installedText), 'utf8');
  await assert.rejects(() => verifyWebShell({ workspace }), /平台保护文件内容发生变化/u);
});

test('sealed archive uses canonical LF across shell and playwright support files and verifies end-to-end', async t => {
  const outDir = await mkdtemp(path.join(os.tmpdir(), 'se-g-verify-canon-'));
  t.after(() => rm(outDir, { recursive: true, force: true }));

  const sealed = await sealFixtureArchive();
  const { entries } = readWebArchiveEntries(sealed.zipBytes);
  const canonicalShell = await getWebShellFiles();

  assert.equal(sealed.manifest.shellHash, sha256(JSON.stringify(canonicalShell)));
  for (const file of canonicalShell) {
    assert.equal(entries.get(file.path)?.content, file.content);
    assert.equal(entries.get(file.path)?.content.includes('\r\n'), false);
  }
  assert.equal(entries.get('delivery/acceptance/fixtures.mjs')?.content.includes('\r\n'), false);
  assert.equal(entries.get('delivery/acceptance/playwright.config.cjs')?.content.includes('\r\n'), false);

  const verified = await verifyAgenticDeliveryArchive({
    zipBytes: sealed.zipBytes,
    expectedSha256: sealed.sha256,
    outputDir: outDir,
    startRuntime: createMockRuntime(),
    runBrowser: false,
    coldStartCheck: passColdStart(),
  });
  assert.equal(verified.status, 'checks_passed');
  assert.equal(verified.shellVariant, 'canonical-lf');
  assert.equal(verified.sourceUnchanged, true);
  assert.equal(verified.terminationConfirmed, true);
  assert.equal(verified.http.passed, 1);
});

test('known historical line-ending variants verify strictly while execution always uses trusted canonical LF platform shell', async t => {
  const outDir = await mkdtemp(path.join(os.tmpdir(), 'se-g-verify-legacy-'));
  t.after(() => rm(outDir, { recursive: true, force: true }));

  const sealed = await sealFixtureArchive();
  const variants = await getTrustedWebShellVariants();
  const canonicalShell = variants.find(v => v.id === 'canonical-lf');
  const legacyVariants = variants.filter(v => v.legacy);
  assert.equal(legacyVariants.length, 2);

  for (const variant of legacyVariants) {
    const legacyArchive = replaceShellInArchive(sealed.zipBytes, variant.files, variant.shellHash);
    let inspectedWorkspaceShell = false;

    const assertWorkspaceUsesTrustedCanonicalShell = async workspace => {
      for (const file of canonicalShell.files) {
        const diskContent = await readFile(path.join(workspace, ...file.path.split('/')), 'utf8');
        assert.equal(diskContent, file.content, `${variant.id} execution workspace must use canonical LF ${file.path}`);
      }
      inspectedWorkspaceShell = true;
    };

    const verified = await verifyAgenticDeliveryArchive({
      zipBytes: legacyArchive.zipBytes,
      expectedSha256: legacyArchive.sha256,
      outputDir: outDir,
      startRuntime: createMockRuntime(assertWorkspaceUsesTrustedCanonicalShell),
      runBrowser: false,
      coldStartCheck: passColdStart(assertWorkspaceUsesTrustedCanonicalShell),
    });
    assert.equal(inspectedWorkspaceShell, true);
    assert.equal(verified.status, 'checks_passed', variant.id);
    assert.equal(verified.shellVariant, variant.id);
    assert.equal(verified.sourceUnchanged, true);
    assert.equal(verified.terminationConfirmed, true);
  }
});

test('rejects arbitrary EOL mixing, single-file mixed EOL, cross-variant mismatch, and runtime/root tampering', async t => {
  const outDir = await mkdtemp(path.join(os.tmpdir(), 'se-g-reject-shell-'));
  t.after(() => rm(outDir, { recursive: true, force: true }));

  const sealed = await sealFixtureArchive();
  const variants = await getTrustedWebShellVariants();
  const canonical = variants.find(v => v.id === 'canonical-lf');
  const legacyCrlf = variants.find(v => v.id === 'legacy-crlf');
  const baseServer = canonical.files.find(f => f.path === 'server.mjs').content;

  const buildCustomShell = runtimeTransform => {
    const runtimeFiles = canonical.files
      .filter(f => f.path.startsWith('runtime/'))
      .map(file => ({ path: file.path, content: runtimeTransform(file) }));
    const serverContent = rebuildServerWithRuntime(baseServer, runtimeFiles);
    const files = canonical.files.map(file => {
      if (file.path === 'server.mjs') return { path: file.path, content: serverContent };
      const replacement = runtimeFiles.find(r => r.path === file.path);
      return replacement ?? file;
    });
    return { files, shellHash: sha256(JSON.stringify(files)) };
  };

  // 1. Arbitrary per-file EOL mix (managed-process.mjs LF, rest CRLF) even with recomputed server.mjs & manifest
  const arbitraryMix = buildCustomShell(f => (f.path === 'runtime/managed-process.mjs' ? f.content : convertLfToCrlf(f.content)));
  const arbitraryArchive = replaceShellInArchive(sealed.zipBytes, arbitraryMix.files, arbitraryMix.shellHash);
  await assert.rejects(
    () => verifyAgenticDeliveryArchive({ zipBytes: arbitraryArchive.zipBytes, outputDir: outDir, runBrowser: false, coldStartCheck: false }),
    /trusted platform shell/u,
  );

  // 2. Single runtime file mixing LF and CRLF internally
  const singleFileMix = buildCustomShell(f => (f.path === 'runtime/web-runtime.mjs' ? f.content.replace('\n', '\r\n') : f.content));
  const singleFileArchive = replaceShellInArchive(sealed.zipBytes, singleFileMix.files, singleFileMix.shellHash);
  await assert.rejects(
    () => verifyAgenticDeliveryArchive({ zipBytes: singleFileArchive.zipBytes, outputDir: outDir, runBrowser: false, coldStartCheck: false }),
    /trusted platform shell/u,
  );

  // 3. Cross-variant mismatch: legacy-crlf runtime files with canonical-lf server.mjs
  const crossVariantFiles = legacyCrlf.files.map(file => (file.path === 'server.mjs' ? { path: 'server.mjs', content: baseServer } : file));
  const crossVariantArchive = replaceShellInArchive(sealed.zipBytes, crossVariantFiles, legacyCrlf.shellHash);
  await assert.rejects(
    () => verifyAgenticDeliveryArchive({ zipBytes: crossVariantArchive.zipBytes, outputDir: outDir, runBrowser: false, coldStartCheck: false }),
    /trusted platform shell/u,
  );

  // 4. Valid legacy-crlf files paired with canonical-lf manifest.shellHash
  const wrongHashArchive = replaceShellInArchive(sealed.zipBytes, legacyCrlf.files, canonical.shellHash);
  await assert.rejects(
    () => verifyAgenticDeliveryArchive({ zipBytes: wrongHashArchive.zipBytes, outputDir: outDir, runBrowser: false, coldStartCheck: false }),
    /trusted platform shell/u,
  );

  // 5. Runtime code tampering even with consistently recomputed server.mjs and manifest
  const tamperedRuntime = buildCustomShell(f => (f.path === 'runtime/web-runtime.mjs' ? `${f.content}// tampered\n` : f.content));
  const tamperedRuntimeArchive = replaceShellInArchive(sealed.zipBytes, tamperedRuntime.files, tamperedRuntime.shellHash);
  await assert.rejects(
    () => verifyAgenticDeliveryArchive({ zipBytes: tamperedRuntimeArchive.zipBytes, outputDir: outDir, runBrowser: false, coldStartCheck: false }),
    /trusted platform shell/u,
  );

  // 6. Root file CRLF tampering (server.mjs converted to CRLF)
  const crlfServerFiles = canonical.files.map(file => (file.path === 'server.mjs' ? { path: file.path, content: convertLfToCrlf(file.content) } : file));
  const crlfServerArchive = replaceShellInArchive(sealed.zipBytes, crlfServerFiles, sha256(JSON.stringify(crlfServerFiles)));
  await assert.rejects(
    () => verifyAgenticDeliveryArchive({ zipBytes: crlfServerArchive.zipBytes, outputDir: outDir, runBrowser: false, coldStartCheck: false }),
    /trusted platform shell/u,
  );

  // 7. Foreign extra file under runtime/
  const extraRuntimeArchive = repackArchive(sealed.zipBytes, ({ files }) => {
    files.set('runtime/evil.mjs', 'export const evil = true;\n');
  });
  await assert.rejects(
    () => verifyAgenticDeliveryArchive({ zipBytes: extraRuntimeArchive.zipBytes, outputDir: outDir, runBrowser: false, coldStartCheck: false }),
    /src、public、migrations、tests、docs/u,
  );
});

test('strictly verifies canonical and historical Windows playwright fixtures while rejecting tampered fixtures and configs', async t => {
  const outDir = await mkdtemp(path.join(os.tmpdir(), 'se-g-fixtures-'));
  t.after(() => rm(outDir, { recursive: true, force: true }));

  const sealed = await sealFixtureArchive();
  const { entries } = readWebArchiveEntries(sealed.zipBytes);
  const canonicalFixture = entries.get('delivery/acceptance/fixtures.mjs').content;
  const observerLf = normalizeLineEndingsToLf(observeSessionReads.toString());
  const metricsLf = normalizeLineEndingsToLf(invalidMetricOutputs.toString());
  const legacyWindowsFixture = canonicalFixture
    .replace(observerLf, convertLfToCrlf(observerLf))
    .replace(metricsLf, convertLfToCrlf(metricsLf));

  const sentinelLaunchBrowser = async () => {
    throw new Error('MOCK_BROWSER_STAGE_REACHED');
  };

  // Canonical LF fixture passes verification up to browser launch
  await assert.rejects(
    () => verifyAgenticDeliveryArchive({
      zipBytes: sealed.zipBytes,
      outputDir: outDir,
      startRuntime: createMockRuntime(),
      launchBrowser: sentinelLaunchBrowser,
      runBrowser: true,
      coldStartCheck: passColdStart(),
    }),
    /MOCK_BROWSER_STAGE_REACHED/u,
  );

  // Known historical Windows autocrlf fixture (CRLF inside interpolated functions only) passes verification up to browser launch
  const winFixtureArchive = repackArchive(sealed.zipBytes, ({ files }) => {
    files.set('delivery/acceptance/fixtures.mjs', legacyWindowsFixture);
  });
  await assert.rejects(
    () => verifyAgenticDeliveryArchive({
      zipBytes: winFixtureArchive.zipBytes,
      outputDir: outDir,
      startRuntime: createMockRuntime(),
      launchBrowser: sentinelLaunchBrowser,
      runBrowser: true,
      coldStartCheck: passColdStart(),
    }),
    /MOCK_BROWSER_STAGE_REACHED/u,
  );

  // Arbitrary partial fixture EOL mix (only observeSessionReads CRLF, invalidMetricOutputs LF) is rejected before execution
  const partialMixFixture = canonicalFixture.replace(observerLf, convertLfToCrlf(observerLf));
  const partialMixArchive = repackArchive(sealed.zipBytes, ({ files }) => {
    files.set('delivery/acceptance/fixtures.mjs', partialMixFixture);
  });
  await assert.rejects(
    () => verifyAgenticDeliveryArchive({
      zipBytes: partialMixArchive.zipBytes,
      outputDir: outDir,
      launchBrowser: sentinelLaunchBrowser,
      runBrowser: true,
      coldStartCheck: false,
    }),
    /native Playwright fixtures/u,
  );

  // All-CRLF fixture or CRLF playwright.config.cjs is rejected
  const allCrlfFixtureArchive = repackArchive(sealed.zipBytes, ({ files }) => {
    files.set('delivery/acceptance/fixtures.mjs', convertLfToCrlf(canonicalFixture));
  });
  await assert.rejects(
    () => verifyAgenticDeliveryArchive({
      zipBytes: allCrlfFixtureArchive.zipBytes,
      outputDir: outDir,
      launchBrowser: sentinelLaunchBrowser,
      runBrowser: true,
      coldStartCheck: false,
    }),
    /native Playwright fixtures/u,
  );

  const crlfConfigArchive = repackArchive(sealed.zipBytes, ({ files }) => {
    files.set('delivery/acceptance/playwright.config.cjs', convertLfToCrlf(files.get('delivery/acceptance/playwright.config.cjs')));
  });
  await assert.rejects(
    () => verifyAgenticDeliveryArchive({
      zipBytes: crlfConfigArchive.zipBytes,
      outputDir: outDir,
      launchBrowser: sentinelLaunchBrowser,
      runBrowser: true,
      coldStartCheck: false,
    }),
    /native Playwright fixtures/u,
  );
});

test('enforces manifest completeness, policy/source/test bindings, ZIP safety, and post-cold-start integrity', async t => {
  const outDir = await mkdtemp(path.join(os.tmpdir(), 'se-g-full-chain-'));
  t.after(() => rm(outDir, { recursive: true, force: true }));

  const sealed = await sealFixtureArchive();

  // 1. Unmanifested extra file in ZIP rejected
  const unmanifestedArchive = repackArchive(sealed.zipBytes, ({ files, rebuildFilesList }) => {
    const originalList = rebuildFilesList();
    files.set('delivery/unlisted-note.md', '# sneaky\n');
    return originalList;
  });
  await assert.rejects(
    () => verifyAgenticDeliveryArchive({ zipBytes: unmanifestedArchive.zipBytes, outputDir: outDir, runBrowser: false, coldStartCheck: false }),
    /not listed in delivery\/manifest\.json/u,
  );

  // 2. Manifest bytes mismatch rejected
  const badBytesArchive = repackArchive(sealed.zipBytes, ({ rebuildFilesList }) => {
    const list = rebuildFilesList();
    list[0] = { ...list[0], bytes: list[0].bytes + 1 };
    return list;
  });
  await assert.rejects(
    () => verifyAgenticDeliveryArchive({ zipBytes: badBytesArchive.zipBytes, outputDir: outDir, runBrowser: false, coldStartCheck: false }),
    /Archive integrity mismatch/u,
  );

  // 3. Invalid policyHash format rejected
  const badPolicyArchive = repackArchive(sealed.zipBytes, ({ manifest }) => {
    manifest.policyHash = 'not-a-sha256';
  });
  await assert.rejects(
    () => verifyAgenticDeliveryArchive({ zipBytes: badPolicyArchive.zipBytes, outputDir: outDir, runBrowser: false, coldStartCheck: false }),
    /Delivery manifest format or bindings are invalid/u,
  );

  // 4. Candidate source tampering rejected by sourceHash
  const tamperedSourceArchive = repackArchive(sealed.zipBytes, ({ files }) => {
    files.set('public/index.html', '<!doctype html><html><body><main>tampered</main></body></html>\n');
  });
  await assert.rejects(
    () => verifyAgenticDeliveryArchive({ zipBytes: tamperedSourceArchive.zipBytes, outputDir: outDir, runBrowser: false, coldStartCheck: false }),
    /sourceHash/u,
  );

  // 5. Frozen HTTP test tampering rejected by httpTestHash
  const tamperedHttpTestArchive = repackArchive(sealed.zipBytes, ({ files }) => {
    files.set('delivery/acceptance/http.test.mjs', `${HTTP_TEST_CODE}// changed\n`);
  });
  await assert.rejects(
    () => verifyAgenticDeliveryArchive({ zipBytes: tamperedHttpTestArchive.zipBytes, outputDir: outDir, runBrowser: false, coldStartCheck: false }),
    /acceptance scripts/u,
  );

  // 6. ZIP safety (trailing comment/garbage rejected)
  const trailingBytesZip = Buffer.concat([sealed.zipBytes, Buffer.from('extra')]);
  await assert.rejects(
    () => verifyAgenticDeliveryArchive({ zipBytes: trailingBytesZip, outputDir: outDir, runBrowser: false, coldStartCheck: false }),
    /单卷、无附加注释ZIP/u,
  );

  // 7. Cold-start failure yields checks_failed
  const failedColdStart = await verifyAgenticDeliveryArchive({
    zipBytes: sealed.zipBytes,
    outputDir: outDir,
    startRuntime: createMockRuntime(),
    runBrowser: false,
    coldStartCheck: async () => ({
      command: 'npm start',
      skipped: false,
      passed: false,
      terminationConfirmed: true,
      error: 'Simulated cold start failure',
    }),
  });
  assert.equal(failedColdStart.status, 'checks_failed');

  // 8. Cold-start tampering with runtime shell is caught immediately
  await assert.rejects(
    () => verifyAgenticDeliveryArchive({
      zipBytes: sealed.zipBytes,
      outputDir: outDir,
      startRuntime: createMockRuntime(),
      runBrowser: false,
      coldStartCheck: passColdStart(async workspace => {
        await writeFile(path.join(workspace, 'runtime', 'web-runtime.mjs'), '// hijacked\n', 'utf8');
      }),
    }),
    /平台保护文件内容发生变化/u,
  );

  // 9. Cold-start tampering with candidate source is caught via manifest.sourceHash
  const mutatedSourceResult = await verifyAgenticDeliveryArchive({
    zipBytes: sealed.zipBytes,
    outputDir: outDir,
    startRuntime: createMockRuntime(),
    runBrowser: false,
    coldStartCheck: passColdStart(async workspace => {
      await writeFile(path.join(workspace, 'public', 'index.html'), '<!doctype html><html><body><main>mutated</main></body></html>\n', 'utf8');
    }),
  });
  assert.equal(mutatedSourceResult.sourceUnchanged, false);
  assert.equal(mutatedSourceResult.status, 'checks_failed');
});

test('v8 support is bound to the policy and exact host fixture before restart observations', async t => {
  const outDir = await mkdtemp(path.join(os.tmpdir(), 'se-g-v8-fixtures-'));
  t.after(() => rm(outDir, { recursive: true, force: true }));
  const pathInZip = 'delivery/acceptance/fixtures.mjs';
  const { zipBytes } = await sealFixtureArchive();
  const current = readWebArchiveEntries(zipBytes).entries.get(pathInZip).content;
  const original = current.replace(/  readDelivery: async[\s\S]*?  restartApp: async/u, '  restartApp: async')
    .replace("pw.test.step('Restart application with same database', async () => ", '').replace('    }));', '    });');
  assert.equal(sha256(original), 'f33e58b2bf313cebd4c837c883fe20804d20e2cac69e1f2da722024b5e203adb');
  const check = (fixture, version) => {
    const prior = repackArchive(zipBytes, ({ files, manifest }) => {
      files.set(pathInZip, fixture);
      manifest.policyHash = sha256('agentic-acceptance-playwright-' + version);
    });
    return verifyAgenticDeliveryArchive({
      zipBytes: prior.zipBytes, outputDir: outDir, startRuntime: createMockRuntime(),
      launchBrowser: async () => { throw Error('MOCK_BROWSER_STAGE_REACHED'); },
      runBrowser: true, coldStartCheck: passColdStart(),
    });
  };
  await assert.rejects(check(original, 'v8'), /MOCK_BROWSER_STAGE_REACHED/u);
  await assert.rejects(check(original + ' ', 'v8'), /native Playwright fixtures/u);
  await assert.rejects(check(original, 'v9'), /native Playwright fixtures/u);
});
