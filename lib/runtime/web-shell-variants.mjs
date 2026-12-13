import { createHash } from 'node:crypto';

const SHA256 = /^[a-f0-9]{64}$/u;
const hash = value => createHash('sha256').update(value).digest('hex');

/** Normalize CRLF line endings to canonical LF without touching standalone CR. */
export function normalizeLineEndingsToLf(text) {
  return String(text).replace(/\r\n/gu, '\n');
}

/** Convert text to uniform CRLF line endings via canonical LF first. */
export function convertLfToCrlf(text) {
  return normalizeLineEndingsToLf(text).replace(/\n/gu, '\r\n');
}

/**
 * Closed set of known trusted web shell line-ending profiles derived strictly
 * from local platform runtime sources:
 * - canonical-lf: current deterministic cross-OS format (all runtime files LF)
 * - legacy-crlf: historical Windows git autocrlf=true checkout (all runtime files CRLF)
 * - legacy-windows-sandbox-lf: historical Windows repo state where only
 *   sandbox-platform.mjs was LF and all other runtime files were CRLF
 */
export const WEB_SHELL_VARIANT_PROFILES = Object.freeze([
  Object.freeze({
    id: 'canonical-lf',
    legacy: false,
    lineEndingFor: () => 'lf',
  }),
  Object.freeze({
    id: 'legacy-crlf',
    legacy: true,
    lineEndingFor: () => 'crlf',
  }),
  Object.freeze({
    id: 'legacy-windows-sandbox-lf',
    legacy: true,
    lineEndingFor: name => (name === 'sandbox-platform.mjs' ? 'lf' : 'crlf'),
  }),
]);

/**
 * Build one complete trusted web shell variant (including recomputed runtime
 * bytes/sha256, generated server.mjs, and overall shellHash) from canonical LF
 * local runtime sources.
 */
export function buildWebShellVariant({ profile, runtimeSources, buildFiles }) {
  const runtime = runtimeSources.map(source => {
    const canonical = normalizeLineEndingsToLf(source.content);
    const content = profile.lineEndingFor(source.name) === 'crlf'
      ? convertLfToCrlf(canonical)
      : canonical;
    return { path: source.path, content };
  });
  const files = buildFiles(runtime);
  return {
    id: profile.id,
    legacy: Boolean(profile.legacy),
    files,
    shellHash: hash(JSON.stringify(files)),
  };
}

/** Generate all known complete trusted web shell variants from local sources. */
export function buildTrustedWebShellVariants({
  runtimeSources,
  buildFiles,
  profiles = WEB_SHELL_VARIANT_PROFILES,
}) {
  return profiles.map(profile => buildWebShellVariant({ profile, runtimeSources, buildFiles }));
}

function matchesVariantFiles(entries, files) {
  for (const file of files) {
    const entry = entries.get(file.path);
    if (!entry) return false;
    const expectedBytes = Buffer.byteLength(file.content, 'utf8');
    const expectedSha256 = hash(file.content);
    if (entry.content !== file.content || entry.bytes !== expectedBytes || entry.sha256 !== expectedSha256) {
      return false;
    }
  }
  return true;
}

/**
 * Strictly match archive entries and manifest.shellHash against one complete
 * trusted web shell variant. Never normalizes untrusted archive bytes and never
 * accepts cross-variant mixing or partial matches.
 */
export function matchTrustedWebShell(entries, manifestShellHash, variants) {
  if (!SHA256.test(manifestShellHash ?? '')) return null;
  for (const variant of variants) {
    if (variant.shellHash !== manifestShellHash) continue;
    if (matchesVariantFiles(entries, variant.files)) return variant;
  }
  return null;
}
