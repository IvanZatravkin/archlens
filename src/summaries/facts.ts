// @feature folder-summary-trees

import { posix } from 'node:path';
import type { Analysis, Edge, FileInfo, Location, SourceNode } from '../core/model';
import { isConfig, isDeclaration, isSource } from '../core/util';
import type { ReviewViewsData } from '../review/model';
import { folderOf } from '../workspace/folders';
import {
    DEFAULT_SUMMARY_DEPTH,
    DEFAULT_SUMMARY_MAX_TOKENS,
    SUMMARIES_GENERATOR_VERSION,
    SUMMARIES_SCHEMA_VERSION,
    type EntryPointFact,
    type ExportFact,
    type ModuleSummaryFacts,
    type ReusableHelperFact,
    type SummariesFacts,
    type SummariesInput,
    type WidelyUsedFact,
} from './model';

const ENTRY_BASENAMES = new Set(['index.ts', 'index.tsx', 'index.js', 'index.jsx', 'main.ts', 'main.tsx']);
const TYPE_ONLY_KINDS = new Set<SourceNode['kind']>(['interface', 'type', 'enum']);
export const TEST_PATH_RE = /(^|\/)(testing|test_utils|test-utils|__tests__|__mocks__|tests?|fixtures?)\//i;
export const EXCLUDED_SECTION_SEGMENT_RE = /^(?:\..*|__mocks__|__tests__|tests?|fixtures?)$/i;
const NON_RUNNABLE_TEST_PATH_RE = /(^|\/)(?:fixtures?|__mocks__|test[_-]utils?)(\/|$)/i;
const RUNNABLE_TEST_FILE_RE = /\.(?:test|spec|e2e|pw)\.[^/]+$/i;
const TOP_K_EXCLUDE = 10;
const MAX_WIDELY_USED = 10;
const MAX_PER_SRC_FOLDER = 2;
const MAX_REUSE_POOL = 10;

export const cmpCi = (a: string, b: string): number => {
    const la = a.toLowerCase();
    const lb = b.toLowerCase();
    return la < lb ? -1 : la > lb ? 1 : a < b ? -1 : a > b ? 1 : 0;
};

function normalizePath(file: string): string {
    return file.replace(/\\/g, '/').replace(/^\.\//, '');
}

// @topic source-classification
export function isExcludedSectionPath(filePath: string): boolean {
    const dirSegments = normalizePath(filePath).split('/').slice(0, -1);
    return dirSegments.some((seg) => EXCLUDED_SECTION_SEGMENT_RE.test(seg));
}

function pkgRootOf(filePath: string, roots: readonly string[]): string {
    const norm = normalizePath(filePath);
    return roots.find((r) => norm === r || norm.startsWith(r + '/')) ?? '';
}

// @topic path-safety-normalization
export function physicalDirOf(file: string, roots: readonly string[], depth = DEFAULT_SUMMARY_DEPTH): string {
    const norm = normalizePath(file);
    const pkgRoot = pkgRootOf(norm, roots);
    const inner = pkgRoot ? norm.slice(pkgRoot.length + 1) : norm;
    const hasSrc = inner.startsWith('src/');
    const rel = hasSrc ? inner.slice(4) : inner;
    const sub = rel.split('/').slice(0, -1).slice(0, depth).join('/');
    const parts: string[] = [];
    if (pkgRoot) parts.push(pkgRoot);
    if (hasSrc) parts.push('src');
    if (sub) parts.push(sub);
    return parts.length ? parts.join('/') : '.';
}

// @topic path-safety-normalization
export function shortPathInDir(filePath: string, physDir: string): string {
    const norm = normalizePath(filePath);
    if (physDir === '.') return norm;
    return norm.startsWith(physDir + '/') ? norm.slice(physDir.length + 1) : norm;
}

function addToSet<K, V>(map: Map<K, Set<V>>, key: K, value: V): void {
    let set = map.get(key);
    if (!set) {
        set = new Set();
        map.set(key, set);
    }
    set.add(value);
}

function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
    if (!a.size || !b.size) return 0;
    let inter = 0;
    for (const x of a) if (b.has(x)) inter++;
    return inter === 0 ? 0 : inter / (a.size + b.size - inter);
}

function extractPackageJsons(files: Record<string, string>): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [p, text] of Object.entries(files)) {
        if ((p === 'package.json' || p.endsWith('/package.json')) && !p.includes('node_modules/')) {
            out[p] = text;
        }
    }
    return out;
}

function discoverRoots(packageJsons: Record<string, string>): string[] {
    return Object.keys(packageJsons)
        .filter((p) => p.endsWith('/package.json'))
        .map((p) => p.slice(0, -'/package.json'.length))
        .sort((a, b) => b.length - a.length || cmpCi(a, b));
}

const DIRECTIVE_COMMENT_RE =
    /^(?:eslint-|oxlint-|prettier-ignore|stylelint-|biome-ignore|istanbul\s+ignore|v8\s+ignore|c8\s+ignore|@ts-|\/\/\/\s*<reference|SPDX-License-Identifier\b|Copyright\s+(?:\(c\)|©|\d)|Licensed\s+under\b)/i;
const MODULE_TAG_RE = /^@(?:fileoverview|file|module|packageDocumentation)\b\s*/i;
const ROLE_PREFIX_RE = /^(?:Purpose|Role|Summary):\s+/i;

function cleanCommentLines(rawLines: readonly string[]): { kind: 'directive' | 'empty' | 'role'; text?: string } {
    const trimmed = rawLines.map((l) => l.trim());
    let sawDirective = false;
    while (trimmed.length) {
        const head = trimmed[0]!;
        if (!head) {
            trimmed.shift();
            continue;
        }
        const stripped = head.replace(MODULE_TAG_RE, '').trim();
        if (DIRECTIVE_COMMENT_RE.test(stripped) || DIRECTIVE_COMMENT_RE.test(head)) {
            sawDirective = true;
            trimmed.shift();
            continue;
        }
        break;
    }
    while (trimmed.length && !trimmed[trimmed.length - 1]) trimmed.pop();
    if (!trimmed.length) return { kind: sawDirective ? 'directive' : 'empty' };

    const first = trimmed[0]!.replace(MODULE_TAG_RE, '').trim();
    const paragraph: string[] = [];
    for (let idx = 0; idx < trimmed.length; idx++) {
        const line = idx === 0 ? first : trimmed[idx]!;
        if (!line || /^@[a-zA-Z]/.test(line) || DIRECTIVE_COMMENT_RE.test(line)) {
            if (paragraph.length > 0) break;
            if (!line) continue;
            break;
        }
        paragraph.push(line);
    }
    const joined = paragraph.join(' ').replace(/\s+/g, ' ').replace(ROLE_PREFIX_RE, '').trim();
    return joined ? { kind: 'role', text: joined } : { kind: 'empty' };
}

function parseBlockComment(body: string): { kind: 'directive' | 'empty' | 'role'; text?: string } {
    const raw = body.startsWith('*') ? body.slice(1) : body;
    const lines = raw.split('\n').map((l) => l.replace(/^\s*\*\s?/, ''));
    return cleanCommentLines(lines);
}

// @topic summary-tree-encoding
/** Extract a file's short role from its leading module comment, or a sole export's doc comment, without executing code. */
export function extractFileRole(sourceText: string | undefined, soleExportLine?: number): string | undefined {
    if (!sourceText) return undefined;
    const text = sourceText.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
    let i = 0;
    if (text.startsWith('#!')) {
        const nl = text.indexOf('\n');
        if (nl === -1) return undefined;
        i = nl + 1;
    }

    while (i < text.length) {
        while (i < text.length && /\s/.test(text[i]!)) i++;
        if (i >= text.length) break;

        const directiveMatch = /^['"]use\s+[^'"]+['"]\s*;?/.exec(text.slice(i));
        if (directiveMatch) {
            i += directiveMatch[0].length;
            continue;
        }

        if (text.startsWith('/*', i)) {
            const end = text.indexOf('*/', i + 2);
            if (end === -1) break;
            const parsed = parseBlockComment(text.slice(i + 2, end));
            i = end + 2;
            if (parsed.kind === 'role') return parsed.text;
            continue;
        }

        if (text.startsWith('//', i)) {
            const commentLines: string[] = [];
            while (i < text.length) {
                const lineEnd = text.indexOf('\n', i);
                const end = lineEnd === -1 ? text.length : lineEnd;
                const line = text.slice(i, end);
                const trimmedLine = line.trimStart();
                if (!trimmedLine.startsWith('//')) break;
                commentLines.push(trimmedLine.slice(2).replace(/^\s?/, ''));
                i = lineEnd === -1 ? text.length : lineEnd + 1;
                if (lineEnd === -1) break;
            }
            const parsed = cleanCommentLines(commentLines);
            if (parsed.kind === 'role') return parsed.text;
            continue;
        }

        break;
    }

    if (soleExportLine === undefined || soleExportLine < 2) return undefined;
    const lines = text.split('\n');
    let idx = Math.min(soleExportLine - 2, lines.length - 1);
    while (idx >= 0 && (!lines[idx]!.trim() || /^\s*@/.test(lines[idx]!))) idx--;
    if (idx < 0) return undefined;

    const endLine = lines[idx]!.trim();
    if (endLine.endsWith('*/')) {
        const startIdx = (() => {
            for (let k = idx; k >= 0; k--) {
                if (lines[k]!.trimStart().startsWith('/*')) return k;
            }
            return -1;
        })();
        if (startIdx >= 0) {
            const block = lines.slice(startIdx, idx + 1).join('\n');
            const openPos = block.indexOf('/*');
            const closePos = block.lastIndexOf('*/');
            if (openPos !== -1 && closePos > openPos + 1) {
                const parsed = parseBlockComment(block.slice(openPos + 2, closePos));
                if (parsed.kind === 'role') return parsed.text;
            }
        }
    } else if (endLine.startsWith('//')) {
        const collected: string[] = [];
        while (idx >= 0 && lines[idx]!.trimStart().startsWith('//')) {
            collected.unshift(lines[idx]!.trimStart().slice(2).replace(/^\s?/, ''));
            idx--;
        }
        const parsed = cleanCommentLines(collected);
        if (parsed.kind === 'role') return parsed.text;
    }

    return undefined;
}

// @topic summary-tree-encoding
export function fromAnalysis(
    analysis: Analysis,
    files: Record<string, string>,
    opts: {
        repoName: string;
        configFilesCount?: number;
        moduleRoots?: string[];
        depth?: number;
        maxTokens?: number;
    },
): SummariesInput {
    const revision = analysis.revision ?? null;
    const pinned = Boolean(revision && /^[0-9a-f]{40,64}$/i.test(revision));
    const filteredPkgJsons = extractPackageJsons(files);
    return {
        repoName: opts.repoName,
        revision,
        pinned,
        depth: opts.depth ?? DEFAULT_SUMMARY_DEPTH,
        maxTokens: opts.maxTokens ?? DEFAULT_SUMMARY_MAX_TOKENS,
        nodes: analysis.nodes,
        edges: analysis.edges,
        files: analysis.files.filter((f) => isSource(f.path) && !isDeclaration(f.path)),
        packageJsons: filteredPkgJsons,
        sources: files,
        configFilesCount: opts.configFilesCount ?? Object.keys(filteredPkgJsons).length,
        moduleRoots: opts.moduleRoots ?? discoverRoots(filteredPkgJsons),
        hasDeclExtPackages: true,
    };
}

// @topic summary-tree-encoding
export function fromReview(
    data: ReviewViewsData,
    opts: {
        repoName?: string;
        depth?: number;
        maxTokens?: number;
    } = {},
): SummariesInput {
    const rawRev = data.review.head.revision;
    const pinned = Boolean(rawRev && /^[0-9a-f]{40,64}$/i.test(rawRev));
    const revision = pinned ? rawRev! : null;

    const headNodes: SourceNode[] = [];
    for (const n of data.review.nodes) {
        if (n.after) headNodes.push(n.after);
        else if (n.status !== 'removed') headNodes.push(n);
    }

    const headEdges: Edge[] = [];
    for (const e of data.review.edges) {
        if (e.after) headEdges.push(e.after);
        else if (e.status !== 'removed') headEdges.push(e);
    }

    const headFiles: FileInfo[] = [];
    for (const f of data.review.files) {
        const after = f.after ?? (f.status !== 'removed' ? f.before : undefined);
        if (after && isSource(after.path) && !isDeclaration(after.path)) headFiles.push(after);
    }

    const headSources = data.review.sources?.head ?? {};
    const packageJsons = extractPackageJsons(headSources);
    const configFilesCount = data.artifacts.filter(
        (a) => a.after && a.after.availability === 'embedded' && isConfig(a.path),
    ).length;
    const moduleRoots = discoverRoots(packageJsons);
    const hasDeclExtPackages = headNodes.some(
        (n) => n.exported && n.kind !== 'file' && n.externalPackages !== undefined,
    );

    return {
        repoName: opts.repoName ?? data.title ?? 'repository',
        revision,
        pinned,
        depth: opts.depth ?? DEFAULT_SUMMARY_DEPTH,
        maxTokens: opts.maxTokens ?? DEFAULT_SUMMARY_MAX_TOKENS,
        nodes: headNodes,
        edges: headEdges,
        files: headFiles,
        packageJsons,
        sources: headSources,
        configFilesCount,
        moduleRoots,
        hasDeclExtPackages,
    };
}

function buildWorkspaceDeps(packageJsons: Record<string, string>, roots: readonly string[]): Map<string, Set<string>> {
    const nameByRoot = new Map<string, string>();
    const depsByRoot = new Map<string, Set<string>>();
    for (const [pkgPath, content] of Object.entries(packageJsons)) {
        const root = pkgPath === 'package.json' ? '' : pkgPath.slice(0, -'/package.json'.length);
        try {
            const parsed = JSON.parse(content) as {
                name?: unknown;
                dependencies?: Record<string, unknown>;
                devDependencies?: Record<string, unknown>;
                peerDependencies?: Record<string, unknown>;
            };
            if (typeof parsed?.name === 'string') nameByRoot.set(parsed.name, root);
            const deps = new Set([
                ...Object.keys(parsed?.dependencies ?? {}),
                ...Object.keys(parsed?.devDependencies ?? {}),
                ...Object.keys(parsed?.peerDependencies ?? {}),
            ]);
            depsByRoot.set(root, deps);
        } catch {
            // Invalid captured package.json stays ignored without executing scripts.
        }
    }
    const allowedRootsFor = new Map<string, Set<string>>();
    for (const r of ['', ...roots]) {
        const allowed = new Set([r, '']);
        const deps = depsByRoot.get(r);
        if (deps) {
            for (const depName of deps) {
                const depRoot = nameByRoot.get(depName);
                if (depRoot !== undefined) allowed.add(depRoot);
            }
        }
        allowedRootsFor.set(r, allowed);
    }
    return allowedRootsFor;
}

const MAX_DEP_SYMBOLS = 4;
const CHECK_SCRIPT_NAME_RE =
    /^(?:format(?::check)?|lint(?::[a-z0-9-]+)?|check(?::(?!full\b)[a-z0-9-]+)?|typecheck|test(?::(?:unit|fast|integration))?)$/i;

function extractImportedSymbols(rawText: string): string[] {
    const names: string[] = [];
    const header = rawText
        .replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    const named = /\{([^}]*)\}/.exec(header);
    if (named?.[1]) {
        for (const part of named[1].split(',')) {
            const cleaned = part
                .trim()
                .replace(/^type\s+/, '')
                .trim();
            if (!cleaned) continue;
            const orig = cleaned.split(/\s+as\s+/)[0]?.trim();
            if (orig) names.push(orig);
        }
    }
    const defMatch = /^(?:import|export)\s+(?:type\s+)?([A-Za-z_$][\w$]*)\s*(?:,|\s+from\b)/.exec(header);
    if (defMatch?.[1] && defMatch[1] !== 'type' && defMatch[1] !== '*') {
        names.push(defMatch[1]);
    }
    return names;
}

function collectRootCheckCommands(packageJsons: Record<string, string>): {
    packageManager?: string;
    checkCommands: string[];
} {
    const pkgContent =
        packageJsons['package.json'] ?? Object.entries(packageJsons).sort((a, b) => cmpCi(a[0], b[0]))[0]?.[1];
    if (!pkgContent) return { checkCommands: [] };
    try {
        const parsed = JSON.parse(pkgContent) as {
            packageManager?: unknown;
            scripts?: Record<string, unknown>;
        };
        const pmRaw =
            typeof parsed.packageManager === 'string' ? parsed.packageManager.split('@')[0]?.trim() : undefined;
        const packageManager = pmRaw && /^(?:pnpm|npm|yarn|bun)$/.test(pmRaw) ? pmRaw : undefined;
        const scripts = parsed.scripts ?? {};
        const names = Object.keys(scripts).filter(
            (name) => typeof scripts[name] === 'string' && CHECK_SCRIPT_NAME_RE.test(name),
        );
        const hasFormatCheck = names.includes('format:check');
        const filtered = hasFormatCheck ? names.filter((n) => n !== 'format') : names;
        const rank = (name: string): number => {
            if (name === 'format:check') return 0;
            if (name === 'lint') return 1;
            if (name.startsWith('lint:')) return 2;
            if (name === 'check:context') return 3;
            if (name === 'typecheck') return 4;
            if (name === 'check:fast') return 5;
            if (name === 'check') return 6;
            if (name === 'test') return 7;
            return 8;
        };
        filtered.sort((a, b) => rank(a) - rank(b) || cmpCi(a, b));
        return { ...(packageManager ? { packageManager } : {}), checkCommands: filtered };
    } catch {
        return { checkCommands: [] };
    }
}

function collectNpmScriptsByFile(
    packageJsons: Record<string, string>,
    prodFileSet: ReadonlySet<string>,
): Map<string, string[]> {
    const byFile = new Map<string, Set<string>>();
    const resolveCandidate = (pkgDir: string, token: string): string | undefined => {
        const cleaned = token.replace(/^['"]|['"]$/g, '').replace(/^\.\//, '');
        if (!cleaned || cleaned.startsWith('-')) return undefined;
        const base = pkgDir ? posix.join(pkgDir, cleaned) : posix.normalize(cleaned);
        const candidates = [base];
        const remapped = base.replace(/(^|\/)(?:dist|build|\.build)\//, '$1src/');
        for (const stem of remapped === base ? [base] : [base, remapped]) {
            candidates.push(stem.replace(/\.[cm]?js$/, '.ts'), stem.replace(/\.[cm]?js$/, '.tsx'));
        }
        return candidates.find((c) => prodFileSet.has(c));
    };

    for (const [pkgPath, content] of Object.entries(packageJsons).sort((a, b) => cmpCi(a[0], b[0]))) {
        const pkgDir = pkgPath === 'package.json' ? '' : pkgPath.slice(0, -'/package.json'.length);
        try {
            const parsed = JSON.parse(content) as { scripts?: Record<string, unknown> };
            for (const [scriptName, cmd] of Object.entries(parsed?.scripts ?? {})) {
                if (typeof cmd !== 'string') continue;
                for (const token of cmd.split(/\s+/)) {
                    const matched = resolveCandidate(pkgDir, token);
                    if (matched) addToSet(byFile, matched, scriptName);
                }
            }
        } catch {
            // Ignore malformed JSON.
        }
    }
    const out = new Map<string, string[]>();
    for (const [file, names] of byFile) {
        out.set(file, [...names].sort(cmpCi));
    }
    return out;
}

function inferTestRunner(testFile: string, packageJsons: Record<string, string>): string {
    const scripts: { pkgDir: string; scripts: Record<string, unknown> }[] = [];
    for (const [pkgPath, content] of Object.entries(packageJsons)) {
        const pkgDir = pkgPath === 'package.json' ? '' : pkgPath.slice(0, -'/package.json'.length);
        if (pkgDir && !testFile.startsWith(pkgDir + '/')) continue;
        try {
            const parsed = JSON.parse(content) as { scripts?: Record<string, unknown> };
            scripts.push({ pkgDir, scripts: parsed?.scripts ?? {} });
        } catch {
            // Ignore malformed JSON.
        }
    }
    scripts.sort((a, b) => b.pkgDir.length - a.pkgDir.length || cmpCi(a.pkgDir, b.pkgDir));
    const allScriptValues = scripts.flatMap((s) => Object.entries(s.scripts).sort((a, b) => cmpCi(a[0], b[0])));

    if (/\.e2e\.|\.pw\.|\/e2e\//i.test(testFile)) {
        const pw = allScriptValues.find(([, v]) => typeof v === 'string' && v.includes('playwright'));
        return pw ? `pnpm ${pw[0]}` : `npx playwright test ${testFile}`;
    }
    if (/\.browser\.mjs$/i.test(testFile)) {
        const br = allScriptValues.find(([, v]) => typeof v === 'string' && v.includes('.browser.mjs'));
        return br ? `npm run ${br[0]}` : `node --test ${testFile}`;
    }
    const testScript = scripts[0]?.scripts?.test;
    if (typeof testScript === 'string') {
        if (testScript.includes('node --test')) return `node --test ${testFile}`;
        if (testScript.includes('vitest')) return `npx vitest run ${testFile}`;
        if (testScript.includes('jest')) return `npx jest ${testFile}`;
    }
    if (/\.mjs$/i.test(testFile)) return `node --test ${testFile}`;
    for (const [, v] of allScriptValues) {
        if (typeof v !== 'string') continue;
        if (v.includes('vitest')) return `npx vitest run ${testFile}`;
        if (v.includes('jest')) return `npx jest ${testFile}`;
    }
    return `pnpm test ${testFile}`;
}

function buildSlugs(physicalDirs: readonly string[]): Map<string, string> {
    const used = new Set<string>(['_root', 'manifest']);
    const slugs = new Map<string, string>();
    for (const dir of [...physicalDirs].sort(cmpCi)) {
        if (dir === '.') continue;
        const base =
            dir
                .replace(/[^A-Za-z0-9._-]+/g, '__')
                .replace(/^\.+/, '')
                .replace(/^__+|__+$/g, '') || 'module';
        let cand = base;
        let n = 2;
        while (used.has(cand)) {
            cand = `${base}__${n++}`;
        }
        used.add(cand);
        slugs.set(dir, cand);
    }
    return slugs;
}

type ParsedReexport =
    | { kind: 'named'; bindings: { orig: string; exported: string }[] }
    | { kind: 'star' }
    | { kind: 'namespace'; name: string };

interface ReexportTarget {
    targetFile?: string;
    targetName: string;
}

interface ReexportIndex {
    named: Map<string, Map<string, ReexportTarget[]>>;
    namespaces: Map<string, Set<string>>;
    star: Map<string, Set<string>>;
    unparsed: Map<string, Set<string>>;
    opaqueStar: Set<string>;
}

function unquoteExportName(token: string): string {
    const trimmed = token.trim();
    if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
        return trimmed.slice(1, -1);
    }
    return trimmed;
}

function parseReexportText(rawText: string): ParsedReexport | undefined {
    const trimmed = rawText.trim();
    if (!/^export\b/.test(trimmed)) return undefined;
    const header = trimmed.replace(/^export\s+(?:type\s+)?/, '');
    const nsMatch = /^\*\s+as\s+([^\s;]+)\s+from\b/.exec(header);
    if (nsMatch?.[1]) return { kind: 'namespace', name: unquoteExportName(nsMatch[1]) };
    if (/^\*\s+from\b/.test(header)) return { kind: 'star' };
    const namedMatch = /^\{([\s\S]*?)\}\s*from\b/.exec(header);
    if (!namedMatch) return undefined;
    const body = (namedMatch[1] ?? '').replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, ' ');
    const bindings: { orig: string; exported: string }[] = [];
    for (const part of body.split(',')) {
        const spec = part
            .trim()
            .replace(/^type\s+/, '')
            .trim();
        if (!spec) continue;
        const asMatch = /^(["'][^"']+["']|[^\s]+)\s+as\s+(["'][^"']+["']|[^\s]+)$/.exec(spec);
        if (asMatch?.[1] && asMatch[2]) {
            bindings.push({
                orig: unquoteExportName(asMatch[1]),
                exported: unquoteExportName(asMatch[2]),
            });
        } else {
            const name = unquoteExportName(spec);
            bindings.push({ orig: name, exported: name });
        }
    }
    return { kind: 'named', bindings };
}

function buildReexportIndex(edges: readonly Edge[], nodeById: ReadonlyMap<string, SourceNode>): ReexportIndex {
    const named = new Map<string, Map<string, ReexportTarget[]>>();
    const namespaces = new Map<string, Set<string>>();
    const star = new Map<string, Set<string>>();
    const unparsed = new Map<string, Set<string>>();
    const opaqueStar = new Set<string>();

    const recordUnparsed = (sourceFile: string, targetFile: string | undefined) => {
        if (targetFile) addToSet(unparsed, sourceFile, targetFile);
        else opaqueStar.add(sourceFile);
    };

    for (const edge of edges) {
        if (edge.kind !== 'reexport' && edge.kind !== 'type-import') continue;
        const source = nodeById.get(edge.source);
        const target = nodeById.get(edge.target);
        if (source?.kind !== 'file') continue;
        const targetFile = target?.kind === 'file' ? target.file : undefined;
        const occurrences = edge.occurrences ?? [];
        if (occurrences.length === 0) {
            if (edge.kind === 'reexport') recordUnparsed(source.file, targetFile);
            continue;
        }
        for (const occ of occurrences) {
            const parsed = parseReexportText(occ.text);
            if (!parsed) {
                if (edge.kind === 'reexport') recordUnparsed(source.file, targetFile);
                continue;
            }
            if (parsed.kind === 'namespace') {
                addToSet(namespaces, source.file, parsed.name);
            } else if (parsed.kind === 'star') {
                if (targetFile) addToSet(star, source.file, targetFile);
                else opaqueStar.add(source.file);
            } else {
                let byName = named.get(source.file);
                if (!byName) {
                    byName = new Map();
                    named.set(source.file, byName);
                }
                for (const { orig, exported } of parsed.bindings) {
                    const list = byName.get(exported) ?? [];
                    list.push({ ...(targetFile ? { targetFile } : {}), targetName: orig });
                    byName.set(exported, list);
                }
            }
        }
    }

    return { named, namespaces, star, unparsed, opaqueStar };
}

function resolveExportDeclaration(
    filePath: string,
    exportName: string,
    signature: string,
    index: ReexportIndex,
    exportedByFile: ReadonlyMap<string, readonly ExportFact[]>,
    fileByPath: ReadonlyMap<string, FileInfo>,
    visiting = new Set<string>(),
): ExportFact | 'ambiguous' | undefined {
    const visitKey = `${filePath}\0${exportName}`;
    if (visiting.has(visitKey)) return undefined;
    visiting.add(visitKey);

    try {
        if (index.namespaces.get(filePath)?.has(exportName)) return undefined;

        const namedTargets = index.named.get(filePath)?.get(exportName);
        if (namedTargets?.length) {
            const resolved = new Map<string, ExportFact>();
            for (const target of namedTargets) {
                if (!target.targetFile) return undefined;
                const match = resolveExportDeclaration(
                    target.targetFile,
                    target.targetName,
                    signature,
                    index,
                    exportedByFile,
                    fileByPath,
                    visiting,
                );
                if (match === 'ambiguous') return 'ambiguous';
                if (!match) return undefined;
                resolved.set(match.id, match);
            }
            if (resolved.size === 1) return resolved.values().next().value;
            return resolved.size > 1 ? 'ambiguous' : undefined;
        }

        const local = exportedByFile.get(filePath) ?? [];
        const exactLocal = local.filter((ex) => ex.name === exportName && ex.sig === signature);
        if (exactLocal.length === 1) return exactLocal[0];
        if (exactLocal.length > 1) return 'ambiguous';

        const reexportCandidates = new Set<string>();
        for (const group of [index.star.get(filePath), index.unparsed.get(filePath)]) {
            if (!group) continue;
            for (const targetFile of group) {
                const targetInfo = fileByPath.get(targetFile);
                if (targetInfo && !Object.hasOwn(targetInfo.exports ?? {}, exportName)) continue;
                reexportCandidates.add(targetFile);
            }
        }

        const resolvedReexports = new Map<string, ExportFact>();
        for (const targetFile of reexportCandidates) {
            const match = resolveExportDeclaration(
                targetFile,
                exportName,
                signature,
                index,
                exportedByFile,
                fileByPath,
                visiting,
            );
            if (match === 'ambiguous') return 'ambiguous';
            if (match) resolvedReexports.set(match.id, match);
        }

        const localBySig = local.filter((ex) => ex.sig === signature);
        if (index.opaqueStar.has(filePath)) {
            return localBySig.length > 0 || resolvedReexports.size > 0 ? 'ambiguous' : undefined;
        }
        if (resolvedReexports.size > 0 && localBySig.length > 0) return 'ambiguous';
        if (resolvedReexports.size > 1) return 'ambiguous';
        if (resolvedReexports.size === 1) return resolvedReexports.values().next().value;
        if (localBySig.length === 1) return localBySig[0];
        if (localBySig.length > 1) return 'ambiguous';
        return undefined;
    } finally {
        visiting.delete(visitKey);
    }
}

interface InternalModule {
    physicalDir: string;
    folder: string;
    slug: string;
    files: FileInfo[];
    lines: number;
    exportedSymbols: ExportFact[];
    reexportNames: Set<string>;
    outPairs: Map<string, number>;
    outPairSymbols: Map<string, Set<string>>;
    outPairImportNames: Map<string, Set<string>>;
    inPairs: Map<string, number>;
    extPackages: Map<string, number>;
    extCallTargets: Map<string, { node: SourceNode; callerFolders: Set<string>; count: number }>;
}

interface SymbolReuseRecord {
    node: SourceNode;
    physicalDir: string;
    folders: Set<string>;
    files: Set<string>;
    sites: Location[];
}

// @topic summary-tree-encoding
export function buildSummariesFacts(input: SummariesInput): SummariesFacts {
    const roots = [...input.moduleRoots].filter(Boolean).sort((a, b) => b.length - a.length || cmpCi(a, b));
    const depth = input.depth;
    const maxTokens = input.maxTokens;
    const maxBytes = Math.floor(maxTokens * 3.5);
    const sha12 = input.revision ? input.revision.slice(0, 12) : null;

    const prodFiles = input.files
        .filter((f) => !f.test && !f.generated && !isExcludedSectionPath(f.path))
        .sort((a, b) => cmpCi(a.path, b.path));
    const prodFileSet = new Set(prodFiles.map((f) => f.path));
    const testFiles = input.files.filter((f) => f.test);
    const testFileSet = new Set(testFiles.map((f) => f.path));
    const excludedStats = {
        testFiles: testFiles.length,
        generatedFiles: input.files.filter((f) => f.generated && !f.test).length,
        configFiles: input.configFilesCount,
    };

    const syntheticViewData = {
        moduleRoots: roots,
        review: {
            files: prodFiles.map((f) => ({
                path: f.path,
                status: 'unchanged' as const,
                formattingOnly: false,
                after: f,
                changedExports: [],
            })),
        },
    } as unknown as Partial<ReviewViewsData>;

    const nodeById = new Map<string, SourceNode>(input.nodes.map((n) => [n.id, n]));
    const modules = new Map<string, InternalModule>();
    const physDirs = [...new Set(prodFiles.map((f) => physicalDirOf(f.path, roots, depth)))];
    const slugMap = buildSlugs(physDirs);

    for (const f of prodFiles) {
        const physicalDir = physicalDirOf(f.path, roots, depth);
        let mod = modules.get(physicalDir);
        if (!mod) {
            mod = {
                physicalDir,
                folder: folderOf(f.path, syntheticViewData, depth),
                slug: slugMap.get(physicalDir) ?? '',
                files: [],
                lines: 0,
                exportedSymbols: [],
                reexportNames: new Set(),
                outPairs: new Map(),
                outPairSymbols: new Map(),
                outPairImportNames: new Map(),
                inPairs: new Map(),
                extPackages: new Map(),
                extCallTargets: new Map(),
            };
            modules.set(physicalDir, mod);
        }
        mod.files.push(f);
        mod.lines += f.lines;
        for (const expName of Object.keys(f.exports ?? {})) {
            mod.reexportNames.add(expName);
        }
    }

    for (const n of input.nodes) {
        if (!n.exported || n.kind === 'file' || !prodFileSet.has(n.file)) continue;
        const mod = modules.get(physicalDirOf(n.file, roots, depth));
        if (!mod) continue;
        mod.exportedSymbols.push({
            id: n.id,
            name: n.name,
            file: n.file,
            line: n.location.line,
            kind: n.kind,
            sig: n.signature,
            callable: Boolean(n.callable),
            isType: Boolean(n.typeOnly) || TYPE_ONLY_KINDS.has(n.kind),
        });
    }

    const fileCallers = new Map<string, Set<string>>();
    const folderCallers = new Map<string, Set<string>>();
    const extFileImporters = new Map<string, Set<string>>();
    const allFileUsers = new Map<string, Set<string>>();
    const importedByFolder = new Map<string, Set<string>>();
    const fileExtPackages = new Map<string, Set<string>>();
    const symbolReuse = new Map<string, SymbolReuseRecord>();
    const testsByMod = new Map<string, Set<string>>();
    const addTest = (physDir: string, testFile: string) => {
        if (NON_RUNNABLE_TEST_PATH_RE.test(testFile) && !RUNNABLE_TEST_FILE_RE.test(testFile)) return;
        if (physDir && physDir !== '.' && modules.has(physDir)) addToSet(testsByMod, physDir, testFile);
    };
    for (const tf of testFileSet) addTest(physicalDirOf(tf, roots, depth), tf);

    let crossModuleEdgeCount = 0;

    for (const e of input.edges) {
        const sn = nodeById.get(e.source);
        const tn = nodeById.get(e.target);
        if (!sn || !tn) continue;

        if (testFileSet.has(sn.file)) {
            if (prodFileSet.has(tn.file)) {
                addTest(physicalDirOf(tn.file, roots, depth), sn.file);
            } else if (tn.kind === 'unresolved' && tn.importCandidates?.length) {
                for (const cand of tn.importCandidates) {
                    const asSrc = cand.replace(/(^|\/)(?:\.build|build|dist)\//, '$1src/').replace(/\.[cm]?js$/, '.ts');
                    const matched = [
                        asSrc,
                        `${asSrc}.ts`,
                        `${asSrc}.tsx`,
                        `${asSrc}x`,
                        `${asSrc}/index.ts`,
                        `${asSrc}/index.tsx`,
                    ].find((p) => prodFileSet.has(p));
                    if (matched) addTest(physicalDirOf(matched, roots, depth), sn.file);
                }
            }
            continue;
        }

        if (!prodFileSet.has(sn.file)) continue;
        const sPhys = physicalDirOf(sn.file, roots, depth);
        const sMod = modules.get(sPhys);
        if (!sMod) continue;

        if (tn.kind === 'package') {
            const pkgName = tn.packageName ?? tn.name;
            const weight = e.evidence.length || 1;
            sMod.extPackages.set(pkgName, (sMod.extPackages.get(pkgName) ?? 0) + weight);
            addToSet(fileExtPackages, sn.file, pkgName);
            continue;
        }

        if (!prodFileSet.has(tn.file)) continue;
        const tPhys = physicalDirOf(tn.file, roots, depth);
        const tMod = modules.get(tPhys);

        if (tMod && sPhys !== tPhys) {
            const count = e.evidence.length || 1;
            crossModuleEdgeCount += count;
            sMod.outPairs.set(tPhys, (sMod.outPairs.get(tPhys) ?? 0) + count);
            tMod.inPairs.set(sPhys, (tMod.inPairs.get(sPhys) ?? 0) + count);
            addToSet(extFileImporters, tn.file, sPhys);
            if (tn.kind !== 'file' && tn.kind !== 'property' && tn.name) {
                addToSet(sMod.outPairSymbols, tPhys, tn.name);
            } else if (
                (e.kind === 'import' || e.kind === 'type-import' || e.kind === 'reexport') &&
                e.occurrences?.length
            ) {
                for (const occ of e.occurrences) {
                    for (const sym of extractImportedSymbols(occ.text)) {
                        addToSet(sMod.outPairImportNames, tPhys, sym);
                    }
                }
            }
        }
        if (sn.file !== tn.file) addToSet(allFileUsers, tn.file, sn.file);

        if (e.kind === 'import' || e.kind === 'type-import' || e.kind === 'reexport') continue;
        if (tn.kind === 'file') continue;

        addToSet(importedByFolder, sPhys, tn.id);

        if (tMod && sPhys !== tPhys) {
            let ct = tMod.extCallTargets.get(tn.id);
            if (!ct) {
                ct = { node: tn, callerFolders: new Set(), count: 0 };
                tMod.extCallTargets.set(tn.id, ct);
            }
            ct.callerFolders.add(sPhys);
            ct.count += e.evidence.length || 1;
        }

        if (!tn.exported || sn.file === tn.file) continue;
        addToSet(fileCallers, tn.id, sn.file);
        addToSet(folderCallers, tn.id, sPhys);

        let sr = symbolReuse.get(tn.id);
        if (!sr) {
            sr = { node: tn, physicalDir: tPhys, folders: new Set(), files: new Set(), sites: [] };
            symbolReuse.set(tn.id, sr);
        }
        sr.folders.add(sPhys);
        sr.files.add(sn.file);
        sr.sites.push(...e.evidence);
    }

    const npmScriptsByFile = collectNpmScriptsByFile(input.packageJsons, prodFileSet);
    const allowedRootsByPkg = buildWorkspaceDeps(input.packageJsons, roots);

    const globalRanked = [...symbolReuse.values()]
        .filter((sr) => {
            if (TEST_PATH_RE.test(sr.node.file)) return false;
            if (sr.node.typeOnly || TYPE_ONLY_KINDS.has(sr.node.kind)) return false;
            return sr.node.kind === 'function' || sr.node.kind === 'class' || Boolean(sr.node.callable);
        })
        .sort(
            (a, b) =>
                b.folders.size - a.folders.size ||
                b.files.size - a.files.size ||
                b.sites.length - a.sites.length ||
                cmpCi(a.node.name, b.node.name) ||
                cmpCi(a.node.id, b.node.id),
        );

    const topKSet = new Set(globalRanked.slice(0, TOP_K_EXCLUDE).map((sr) => sr.node.id));
    const subModules = [...modules.values()]
        .filter((m) => m.physicalDir !== '.')
        .sort((a, b) => cmpCi(a.physicalDir, b.physicalDir));

    const modulesByTopArea = new Map<string, InternalModule[]>();
    for (const m of subModules) {
        const top = m.physicalDir.split('/')[0]!;
        const list = modulesByTopArea.get(top) ?? [];
        list.push(m);
        modulesByTopArea.set(top, list);
    }
    const areaAnchorDir = new Map<string, string>();
    for (const [top, mods] of modulesByTopArea) {
        if (mods.length < 2) continue;
        const eligible = mods.filter((candidate) =>
            mods.some(
                (m) => m.physicalDir !== candidate.physicalDir && m.physicalDir.startsWith(candidate.physicalDir + '/'),
            ),
        );
        const sorted = eligible
            .slice()
            .sort(
                (a, b) =>
                    a.physicalDir.split('/').length - b.physicalDir.split('/').length ||
                    cmpCi(a.physicalDir, b.physicalDir),
            );
        const anchor = sorted[0];
        if (anchor) areaAnchorDir.set(top, anchor.physicalDir);
    }

    const modExts = new Map<string, Set<string>>();
    const extDf = new Map<string, number>();
    for (const m of subModules) {
        const es = new Set(m.extPackages.keys());
        modExts.set(m.physicalDir, es);
        for (const pkg of es) extDf.set(pkg, (extDf.get(pkg) ?? 0) + 1);
    }
    const extIdfWeight = new Map<string, number>();
    for (const [pkg, df] of extDf) {
        extIdfWeight.set(pkg, Math.log((subModules.length + 1) / (df + 0.5)));
    }

    const allCandidates = subModules.flatMap((m) =>
        m.exportedSymbols
            .filter((ex) => {
                const rawNode = nodeById.get(ex.id);
                if (rawNode?.typeOnly || TYPE_ONLY_KINDS.has(ex.kind)) return false;
                if (!ex.callable && ex.kind !== 'function' && ex.kind !== 'class') return false;
                return !topKSet.has(ex.id);
            })
            .map((ex) => {
                const rawNode = nodeById.get(ex.id);
                const extPkgs = input.hasDeclExtPackages
                    ? (rawNode?.externalPackages ?? [])
                    : [...(fileExtPackages.get(ex.file) ?? [])].sort();
                return {
                    ex,
                    srcMod: m,
                    srcPkgRoot: pkgRootOf(ex.file, roots),
                    fileCallers: fileCallers.get(ex.id)?.size ?? 0,
                    callerDirs: folderCallers.get(ex.id) ?? new Set<string>(),
                    extPkgs,
                };
            }),
    );

    const buildEntryPoints = (m: InternalModule): EntryPointFact[] => {
        const entries: EntryPointFact[] = [];
        for (const f of m.files.slice().sort((a, b) => cmpCi(a.path, b.path))) {
            const base = posix.basename(f.path);
            const pkgTags = (npmScriptsByFile.get(f.path) ?? []).slice(0, 2).map((n) => `pnpm ${n}`);
            if (pkgTags.length) {
                entries.push({
                    label: `${pkgTags[0]} -> ${shortPathInDir(f.path, m.physicalDir)}`,
                    file: f.path,
                    reason: 'CLI',
                });
            } else if (ENTRY_BASENAMES.has(base)) {
                const expCount = Object.keys(f.exports ?? {}).length;
                if (expCount > 0) {
                    entries.push({
                        label: shortPathInDir(f.path, m.physicalDir),
                        file: f.path,
                        reason: `barrel, ${expCount}ex`,
                    });
                }
            }
        }
        const topDecls = [...m.extCallTargets.values()].sort(
            (a, b) =>
                b.callerFolders.size - a.callerFolders.size ||
                b.count - a.count ||
                cmpCi(a.node.qualifiedName, b.node.qualifiedName),
        );
        for (const ct of topDecls.slice(0, 4)) {
            entries.push({
                label: `${ct.node.qualifiedName} @ ${shortPathInDir(ct.node.file, m.physicalDir)}:${ct.node.location.line}`,
                file: ct.node.file,
                reason: `${ct.callerFolders.size}m/${ct.count}e`,
            });
        }
        if (entries.length === 0) {
            for (const f of m.files
                .slice()
                .sort((a, b) => b.lines - a.lines || cmpCi(a.path, b.path))
                .slice(0, 2)) {
                entries.push({
                    label: shortPathInDir(f.path, m.physicalDir),
                    file: f.path,
                    reason: m.inPairs.size === 0 ? '0-in' : 'file',
                });
            }
        }
        return entries;
    };

    const fileByPath = new Map(prodFiles.map((f) => [f.path, f]));
    const allFileLineCount = new Map(prodFiles.map((f) => [f.path, f.lines]));
    const exportedByFile = new Map<string, ExportFact[]>();
    for (const module of modules.values()) {
        for (const ex of module.exportedSymbols) {
            const list = exportedByFile.get(ex.file) ?? [];
            list.push(ex);
            exportedByFile.set(ex.file, list);
        }
    }
    const reexportIndex = buildReexportIndex(input.edges, nodeById);

    const moduleFacts: ModuleSummaryFacts[] = [];
    for (const m of subModules) {
        const fanInM = m.inPairs.size;
        const fanInE = [...m.inPairs.values()].reduce((s, c) => s + c, 0);
        const fanOutM = m.outPairs.size;
        const fanOutE = [...m.outPairs.values()].reduce((s, c) => s + c, 0);
        const mPkgRoot = pkgRootOf(m.physicalDir, roots);
        const allowedRoots = allowedRootsByPkg.get(mPkgRoot);

        const barrelNames = new Set<string>();
        for (const f of m.files) {
            if (ENTRY_BASENAMES.has(posix.basename(f.path))) {
                for (const name of Object.keys(f.exports ?? {})) barrelNames.add(name);
            }
        }
        const rankExport = (ex: ExportFact, publicName = ex.name) => {
            const targetMod = modules.get(physicalDirOf(ex.file, roots, depth));
            const ct = targetMod?.extCallTargets.get(ex.id) ?? m.extCallTargets.get(ex.id);
            const callerScore = ct ? Math.min(ct.callerFolders.size * 12 + ct.count * 2, 60) : 0;
            const barrelScore = barrelNames.has(publicName) ? 20 : 0;
            const sizeScore = Math.min(Math.floor((allFileLineCount.get(ex.file) ?? 0) / 25), 14);
            const isRuntimeFnOrClass = (ex.kind === 'function' || ex.kind === 'class' || ex.callable) && !ex.isType;
            const tierScore = isRuntimeFnOrClass ? 200 : !ex.isType ? 100 : 0;
            return tierScore + callerScore + barrelScore + sizeScore;
        };
        const summaryExports = [...m.reexportNames]
            .map((name) => {
                const signatures = new Set<string>();
                const resolved = new Map<string, ExportFact>();
                let hasAmbiguousOrUnresolved = false;
                for (const f of m.files) {
                    if (!Object.hasOwn(f.exports ?? {}, name)) continue;
                    const sig = f.exports[name];
                    if (typeof sig !== 'string') {
                        hasAmbiguousOrUnresolved = true;
                        continue;
                    }
                    signatures.add(sig);
                    const decl = resolveExportDeclaration(f.path, name, sig, reexportIndex, exportedByFile, fileByPath);
                    if (decl === 'ambiguous' || !decl) {
                        hasAmbiguousOrUnresolved = true;
                    } else {
                        resolved.set(decl.id, decl);
                    }
                }
                const signature = signatures.size === 1 ? signatures.values().next().value : undefined;
                const declaration =
                    signature && !hasAmbiguousOrUnresolved && resolved.size === 1
                        ? resolved.values().next().value
                        : undefined;
                const rank = declaration ? rankExport(declaration, name) : barrelNames.has(name) ? 35 : 0;
                return {
                    name,
                    ...(signature ? { sig: signature } : {}),
                    ...(declaration ? { file: declaration.file } : {}),
                    rank,
                };
            })
            .sort((a, b) => b.rank - a.rank || cmpCi(a.name, b.name))
            .map((ex) => ({
                name: ex.name,
                ...(ex.file ? { file: ex.file } : {}),
                ...(ex.sig ? { sig: ex.sig } : {}),
            }));

        const mExts = modExts.get(m.physicalDir) ?? new Set<string>();
        const mImported = importedByFolder.get(m.physicalDir) ?? new Set<string>();
        let mExtIdfSum = 0;
        for (const p of mExts) mExtIdfSum += extIdfWeight.get(p) ?? 1;

        const extJByDir = new Map<string, number>();
        for (const other of subModules) {
            if (other.physicalDir === m.physicalDir) continue;
            const ej = jaccard(mExts, modExts.get(other.physicalDir) ?? new Set());
            if (ej > 0) extJByDir.set(other.physicalDir, ej);
        }

        const scoredHelpers: (ReusableHelperFact & { srcDir: string; fileCallers: number })[] = [];
        for (const cand of allCandidates) {
            if (cand.srcMod.physicalDir === m.physicalDir) continue;
            if (mImported.has(cand.ex.id)) continue;
            if (TEST_PATH_RE.test(cand.ex.file)) continue;
            if (!m.outPairs.has(cand.srcMod.physicalDir)) continue;
            if (allowedRoots && !allowedRoots.has(cand.srcPkgRoot)) continue;

            const sharedExt = cand.extPkgs.filter((p) => mExts.has(p));
            if (sharedExt.length === 0) continue;

            let affineCallers = 0;
            for (const cDir of cand.callerDirs) {
                const cExt = extJByDir.get(cDir) ?? 0;
                if (cExt > 0 || cDir === cand.srcMod.physicalDir) {
                    affineCallers += cExt > 0 ? cExt : 0.25;
                }
            }
            const srcExtJ = extJByDir.get(cand.srcMod.physicalDir) ?? 0;
            const idfOverlap = sharedExt.reduce((s, p) => s + (extIdfWeight.get(p) ?? 1), 0) / Math.max(1, mExtIdfSum);
            const score =
                (0.5 + affineCallers + Math.log1p(cand.fileCallers) * 0.5) * (0.4 * srcExtJ + 0.6 * idfOverlap);
            if (score > 0) {
                scoredHelpers.push({
                    name: cand.ex.name,
                    sig: cand.ex.sig,
                    kind: cand.ex.kind,
                    file: cand.ex.file,
                    line: cand.ex.line,
                    score,
                    srcDir: cand.srcMod.physicalDir,
                    fileCallers: cand.fileCallers,
                });
            }
        }
        scoredHelpers.sort(
            (a, b) =>
                b.score - a.score || b.fileCallers - a.fileCallers || cmpCi(a.name, b.name) || cmpCi(a.file, b.file),
        );

        const reusableHelpers: ReusableHelperFact[] = [];
        const seenHelperName = new Set<string>();
        const countBySrc = new Map<string, number>();
        for (const h of scoredHelpers) {
            if (seenHelperName.has(h.name)) continue;
            const sc = countBySrc.get(h.srcDir) ?? 0;
            if (sc >= MAX_PER_SRC_FOLDER) continue;
            seenHelperName.add(h.name);
            countBySrc.set(h.srcDir, sc + 1);
            reusableHelpers.push({
                name: h.name,
                sig: h.sig,
                kind: h.kind,
                file: h.file,
                line: h.line,
                score: h.score,
            });
            if (reusableHelpers.length >= MAX_REUSE_POOL) break;
        }

        const topArea = m.physicalDir.split('/')[0]!;
        let widelyUsed: WidelyUsedFact[] = [];
        if (areaAnchorDir.get(topArea) === m.physicalDir) {
            widelyUsed = globalRanked
                .filter((sr) => {
                    if (mPkgRoot && allowedRoots && !allowedRoots.has(pkgRootOf(sr.node.file, roots))) return false;
                    if (sr.physicalDir.split('/')[0] === topArea) return true;
                    for (const f of sr.folders) {
                        if (f.split('/')[0] === topArea) return true;
                    }
                    return false;
                })
                .slice(0, MAX_WIDELY_USED)
                .map((sr) => ({ name: sr.node.name, physicalDir: sr.physicalDir, file: sr.node.file }));
        }

        const extCallerByFile = new Map<string, Set<string>>();
        for (const ct of m.extCallTargets.values()) {
            let dirs = extCallerByFile.get(ct.node.file);
            if (!dirs) {
                dirs = new Set();
                extCallerByFile.set(ct.node.file, dirs);
            }
            for (const dir of ct.callerFolders) dirs.add(dir);
        }
        const fileScore = (f: FileInfo): number => {
            const base = posix.basename(f.path);
            const exportCount = Object.keys(f.exports ?? {}).length;
            const isEntry = npmScriptsByFile.has(f.path) || (ENTRY_BASENAMES.has(base) && exportCount > 0);
            const extCallers = extCallerByFile.get(f.path)?.size ?? 0;
            const extImporters = extFileImporters.get(f.path)?.size ?? 0;
            const fileUsers = allFileUsers.get(f.path)?.size ?? 0;
            return (
                extCallers * 8 +
                extImporters * 4 +
                (isEntry ? 6 : 0) +
                Math.min(fileUsers, 8) * 2 +
                Math.min(exportCount, 12) +
                Math.min(Math.floor(f.lines / 30), 10)
            );
        };
        const summaryFiles = m.files
            .slice()
            .sort((a, b) => fileScore(b) - fileScore(a) || b.lines - a.lines || cmpCi(a.path, b.path))
            .map((f) => {
                const localExports = exportedByFile.get(f.path) ?? [];
                const soleExportLine =
                    Object.keys(f.exports ?? {}).length === 1 && localExports.length === 1
                        ? localExports[0]!.line
                        : undefined;
                const role = extractFileRole(input.sources?.[f.path], soleExportLine);
                return {
                    file: f.path,
                    lines: f.lines,
                    ...(role ? { role } : {}),
                };
            });

        const ownPrefix = m.physicalDir + '/';
        const modTests = [...(testsByMod.get(m.physicalDir) ?? [])]
            .sort((a, b) => Number(!a.startsWith(ownPrefix)) - Number(!b.startsWith(ownPrefix)) || cmpCi(a, b))
            .map((tf) => ({
                file: tf,
                command: inferTestRunner(tf, input.packageJsons),
                own: tf.startsWith(ownPrefix),
            }));

        moduleFacts.push({
            physicalDir: m.physicalDir,
            module: m.folder,
            slug: m.slug,
            filesCount: m.files.length,
            lines: m.lines,
            fanInM,
            fanInE,
            fanOutM,
            fanOutE,
            files: summaryFiles,
            entryPoints: buildEntryPoints(m),
            exports: summaryExports,
            dependsOn: [...m.outPairs.entries()]
                .sort((a, b) => b[1] - a[1] || cmpCi(a[0], b[0]))
                .map(([physicalDir, total]) => {
                    const symSet = m.outPairSymbols.get(physicalDir);
                    const fallbackSet = m.outPairImportNames.get(physicalDir);
                    const chosen = symSet && symSet.size > 0 ? symSet : fallbackSet;
                    const symbols =
                        chosen && chosen.size > 0 && chosen.size <= MAX_DEP_SYMBOLS
                            ? [...chosen].sort(cmpCi)
                            : undefined;
                    return { physicalDir, total, ...(symbols ? { symbols } : {}) };
                }),
            extPackages: [...m.extPackages.entries()]
                .sort((a, b) => b[1] - a[1] || cmpCi(a[0], b[0]))
                .map(([name, count]) => ({ name, count })),
            dependedOnBy: [...m.inPairs.entries()]
                .sort((a, b) => b[1] - a[1] || cmpCi(a[0], b[0]))
                .map(([physicalDir, total]) => ({ physicalDir, total })),
            widelyUsed,
            reusableHelpers,
            tests: modTests,
        });
    }

    const allModules = [...modules.values()];
    const byTopArea = new Map<string, { modules: number; files: number; lines: number }>();
    for (const m of allModules) {
        const top = m.physicalDir === '.' ? '.' : m.physicalDir.split('/')[0] + '/';
        const agg = byTopArea.get(top) ?? { modules: 0, files: 0, lines: 0 };
        agg.modules++;
        agg.files += m.files.length;
        agg.lines += m.lines;
        byTopArea.set(top, agg);
    }
    const topAreas = [...byTopArea.entries()]
        .sort((a, b) => b[1].lines - a[1].lines || cmpCi(a[0], b[0]))
        .map(([area, agg]) => ({ area, ...agg }));

    const { packageManager, checkCommands } = collectRootCheckCommands(input.packageJsons);
    const checkSet = new Set(checkCommands);
    const toolingEntries: string[] = [];
    for (const [file, names] of [...npmScriptsByFile.entries()].sort((a, b) => cmpCi(a[0], b[0]))) {
        const nonCheckNames = names.filter((n) => !checkSet.has(n));
        if (nonCheckNames.length) toolingEntries.push(`pnpm ${nonCheckNames[0]} -> ${file}`);
    }
    const rootMod = modules.get('.');
    if (rootMod) {
        for (const f of rootMod.files.slice().sort((a, b) => cmpCi(a.path, b.path))) {
            if (!npmScriptsByFile.has(f.path)) toolingEntries.push(f.path);
        }
    }

    return {
        schemaVersion: SUMMARIES_SCHEMA_VERSION,
        generatorVersion: SUMMARIES_GENERATOR_VERSION,
        repo: input.repoName,
        revision: input.revision,
        sha12,
        pinned: input.pinned,
        depth,
        maxTokens,
        maxBytes,
        root: {
            prodFilesCount: prodFiles.length,
            totalLines: prodFiles.reduce((s, f) => s + f.lines, 0),
            moduleCount: allModules.length,
            crossModuleEdgeCount,
            topAreas,
            ...(packageManager ? { packageManager } : {}),
            checkCommands,
            toolingEntries,
            excludedStats,
        },
        modules: moduleFacts,
    };
}
