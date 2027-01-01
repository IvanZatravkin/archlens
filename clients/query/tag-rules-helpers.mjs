// @feature code-tags-and-map-linking

import { createRequire } from 'node:module';
import { relative, resolve } from 'node:path';

const require = createRequire(import.meta.url);
let snapshotsMod;
let yamlMod;

function snapshots() {
    return (snapshotsMod ??= require('../../dist/core/snapshots.js'));
}

function parseYaml(raw) {
    return (yamlMod ??= require('yaml')).parse(raw);
}
const EXCLUDED_DIRS =
    /(^|\/)(__tests__|__mocks__|fixtures|snapshots|__snapshots__|generated|dist|node_modules|tests|test)\//;
const EXCLUDED_FILES = /(\.(test|spec)\.[cm]?[jt]sx?|\.d\.[cm]?ts|_tests?\.rs)$/;
const EXCLUDED_TEST_HELPERS = /(?:^|\/).*[-_.]test[-_.]helpers?\./i;
const MEMBER_FN_SUBKINDS = new Set(['method', 'function', 'constructor', 'getter', 'setter']);
const CALLABLE_INIT_RE =
    /^(?:async\s+)?(?:\(|<|[A-Za-z_$][\w$]*\s*=>|function\b|(?:React\.)?(?:memo|forwardRef)\s*(?:<|\())/;

// @topic source-classification
export const defaultExcludePaths = (file) => {
    const normalized = String(file ?? '').replace(/\\/g, '/');
    return EXCLUDED_DIRS.test(normalized) || EXCLUDED_FILES.test(normalized) || EXCLUDED_TEST_HELPERS.test(normalized);
};
// @topic source-classification
export const languageForFile = (file) =>
    file.endsWith('.rs')
        ? 'rust'
        : file.endsWith('.wgsl')
          ? 'wgsl'
          : /\.[cm]?[jt]sx?$/.test(file)
            ? 'typescript'
            : 'unknown';
const isTsVar = (entity) => {
    const subkind = String(entity.subkind ?? '').toLowerCase();
    return (
        (subkind === 'variable' || subkind === 'const') && languageForFile(entity.location?.file ?? '') === 'typescript'
    );
};
const entityIdentity = (entity, callable) =>
    [
        entity.location?.file ?? '',
        entity.qualifiedName || entity.name || '',
        entity.kind ?? '',
        String(entity.subkind ?? '').toLowerCase(),
        String(Boolean(entity.exported)),
        String(Boolean(callable)),
    ].join('\0');
// @topic code-tag-registry
export const isNonEmptySubset = (sub, sup) => sub.size > 0 && [...sub].every((item) => sup.has(item));
// @topic code-tag-registry
export const isBaseSkipped = (file, baseGaps) => baseGaps.allIncomplete || baseGaps.files.has(file);

function pushMapList(map, key, row) {
    const list = map.get(key);
    if (list) list.push(row);
    else map.set(key, [row]);
}

// @topic code-tag-registry
export function buildTagIndex(tags) {
    const byJoinKey = new Map();
    const byFile = new Map();
    const taggedFeatures = new Set();
    for (const tag of tags) {
        if (tag.targetKind === 'unattached') continue;
        if (tag.dimension === 'feature' && tag.value) taggedFeatures.add(tag.value);
        if (tag.targetKind === 'file') {
            if (tag.file) pushMapList(byFile, tag.file, tag);
        } else if (tag.joinKey) {
            pushMapList(byJoinKey, tag.joinKey, tag);
        }
    }
    return { byJoinKey, byFile, taggedFeatures };
}

// @topic code-tag-registry
export function valuesForDim(list, dimension) {
    const values = new Set();
    for (const tag of list) if (tag.dimension === dimension && tag.value) values.add(tag.value);
    return values;
}

function gitRead(repo, args) {
    try {
        return snapshots().git(repo, args).toString('utf8');
    } catch {
        return null;
    }
}

// @topic git-revision-capture
export function resolveGitCommit(repo, ref) {
    if (typeof ref !== 'string') return null;
    try {
        return snapshots().resolveRevision(repo, ref);
    } catch {
        return null;
    }
}

function normalizeRelDir(dir) {
    const clean = String(dir ?? '')
        .replace(/\\/g, '/')
        .replace(/^\.\//, '')
        .replace(/\/+$/, '');
    if (!clean || clean.startsWith('/') || clean.split('/').includes('..') || clean.includes('\0')) return null;
    return clean;
}

// @topic git-revision-capture
export function readAddedFeatureIds(repo, baseSha, headSha, mapDir, registry, limits) {
    if (baseSha === headSha) return new Set();
    const fail = (detail) => {
        limits.push({ provider: 'code-tags', kind: 'base-map-unavailable', detail });
        return null;
    };
    const cleanDir = normalizeRelDir(relative(resolve(repo), resolve(repo, mapDir)));
    if (!cleanDir) return fail(`Map directory "${mapDir}" is not inside the repository; no version at ${baseSha}.`);
    const listing = gitRead(repo, ['ls-tree', '-z', '--name-only', baseSha, '--', `${cleanDir}/`]);
    if (listing === null) return fail(`Could not list project map "${cleanDir}" at base revision ${baseSha}.`);
    const baseIds = new Set();
    for (const entry of listing.split('\0')) {
        if (!entry || !/\.ya?ml$/.test(entry)) continue;
        const text = gitRead(repo, ['show', `${baseSha}:${entry}`]);
        if (text === null) return fail(`Could not read map file "${entry}" at base revision ${baseSha}.`);
        let doc;
        try {
            doc = parseYaml(text);
        } catch (err) {
            return fail(`Could not parse map file "${entry}" at base revision ${baseSha}: ${err.message}`);
        }
        const id = doc && typeof doc === 'object' && typeof doc.id === 'string' ? doc.id.trim() : null;
        if (id) baseIds.add(id);
    }
    return new Set(registry.dimensions.feature.entries.map((e) => e.id).filter((id) => !baseIds.has(id)));
}

// Source comes from the pinned revision only; files on disk may have moved on.
function readSourceLines(file, ctx) {
    if (ctx.sourceCache.has(file)) return ctx.sourceCache.get(file);
    const norm = file.replace(/\\/g, '/');
    const inside = norm && !norm.startsWith('/') && !norm.split('/').includes('..') && !norm.includes('\0');
    const text = inside ? gitRead(ctx.repo, ['show', `${ctx.sha}:${norm}`]) : null;
    const lines = text !== null ? text.split(/\r?\n/) : null;
    ctx.sourceCache.set(file, lines);
    return lines;
}

function declarationSnippet(lines, location) {
    const start = location.line - 1;
    const end = Math.min(lines.length, location.endLine ?? start + 8, start + 8);
    const collected = [];
    for (let i = start; i < end; i++) {
        const line = lines[i];
        if (i > start && /^\s*(?:export\s+|function\s+|class\s+|const\s+|let\s+|var\s+)/.test(line)) break;
        collected.push(line);
        if (!location.endLine && /;\s*$/.test(line)) break;
    }
    return collected.join(' ');
}

function findInitializerStart(text, varName) {
    let start = 0;
    if (varName) {
        const escaped = varName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const m = new RegExp(`(?<![\\w$])${escaped}(?![\\w$])`).exec(text);
        if (m) start = m.index + m[0].length;
    }
    let paren = 0;
    let angle = 0;
    let bracket = 0;
    let brace = 0;
    for (let i = start; i < text.length; i++) {
        const ch = text[i];
        if (ch === '(') paren++;
        else if (ch === ')') paren = Math.max(0, paren - 1);
        else if (ch === '<') angle++;
        else if (ch === '>' && text[i - 1] !== '=') angle = Math.max(0, angle - 1);
        else if (ch === '[') bracket++;
        else if (ch === ']') bracket = Math.max(0, bracket - 1);
        else if (ch === '{') brace++;
        else if (ch === '}') brace = Math.max(0, brace - 1);
        else if (ch === '=' && !paren && !angle && !bracket && !brace) {
            if (text[i + 1] === '=' || text[i + 1] === '>') {
                i++;
                continue;
            }
            return text.slice(i + 1).trimStart();
        }
    }
    return null;
}

function isCallableVar(decl, exportInfo, sourceCtx) {
    const file = decl.location?.file ?? '';
    const sig = typeof decl.attrs?.signature === 'string' ? decl.attrs.signature : exportInfo?.attrs?.signature;
    const text =
        typeof sig === 'string' ? sig : sourceCtx && decl.location?.line > 0 ? readSourceLines(file, sourceCtx) : null;
    const snippet = typeof text === 'string' ? text : text ? declarationSnippet(text, decl.location) : null;
    const init = snippet ? findInitializerStart(snippet, decl.name) : null;
    return Boolean(init && CALLABLE_INIT_RE.test(init));
}

// @topic code-tag-registry
export const entityKey = (entity, exportInfo, sourceCtx) =>
    entityIdentity(entity, isTsVar(entity) ? isCallableVar(entity, exportInfo, sourceCtx) : false);

// @topic code-tag-registry
export function isCallableOrComponent(decl, exportInfo, includeClass, sourceCtx) {
    const file = decl.location?.file ?? '';
    const lang = languageForFile(file);
    if (lang === 'unknown') return false;
    const subkind = String(decl.subkind ?? '').toLowerCase();
    if (decl.kind === 'member') return !includeClass && MEMBER_FN_SUBKINDS.has(subkind);
    if (subkind === 'function' || subkind === 'component') return true;
    if (subkind === 'class') return includeClass;
    if (subkind === 'method') return !includeClass;
    if (isTsVar(decl)) return isCallableVar(decl, exportInfo, sourceCtx);
    return false;
}
