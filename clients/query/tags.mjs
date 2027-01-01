// @feature code-tags-and-map-linking

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { query } from './builder.mjs';
import { run } from './run.mjs';
import { suggestNearestTags } from './tag-suggest.mjs';

export { suggestNearestTags };

const require = createRequire(import.meta.url);
let yamlMod;

function parseYaml(raw) {
    return (yamlMod ??= require('yaml')).parse(raw);
}

export const CODE_FILE_GLOBS = [
    '**/*.ts',
    '**/*.tsx',
    '**/*.mts',
    '**/*.cts',
    '**/*.js',
    '**/*.jsx',
    '**/*.mjs',
    '**/*.cjs',
    '**/*.rs',
    '**/*.wgsl',
];

const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;
const DIM_ID_RE = /^[a-z][a-z0-9-]*$/;
const RESERVED_DIMENSIONS = new Set([
    'feature',
    'topic',
    'features',
    'topics',
    'fileFeatures',
    'fileTopics',
    'tagCount',
    'taggedDeclarations',
    'language',
    'joinKey',
]);

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readYaml(filePath) {
    const raw = readFileSync(filePath, 'utf8');
    try {
        return parseYaml(raw);
    } catch (error) {
        throw new Error(`Failed to parse YAML file ${filePath}: ${error.message}`, { cause: error });
    }
}

function assertSlug(value, context) {
    if (typeof value !== 'string' || !SLUG_RE.test(value)) {
        throw new Error(`Invalid slug ${JSON.stringify(value)} in ${context}; expected /^[a-z0-9][a-z0-9-]*$/.`);
    }
}

function assertDimId(value, context) {
    if (value === 'feature') {
        throw new Error(
            `${context} must not define a "feature" dimension; feature IDs and descriptions come straight from the project map.`,
        );
    }
    if (typeof value !== 'string' || RESERVED_DIMENSIONS.has(value)) {
        throw new Error(`Reserved dimension "${value}" in ${context} cannot be defined in tags.yaml.`);
    }
    if (!DIM_ID_RE.test(value)) {
        throw new Error(`Invalid dimension ID ${JSON.stringify(value)} in ${context}; expected /^[a-z][a-z0-9-]*$/.`);
    }
}

function parseEntries(rawList, context) {
    if (!Array.isArray(rawList)) {
        throw new Error(`${context} must be an array of tag entries.`);
    }
    const seen = new Set();
    const entries = [];
    for (let i = 0; i < rawList.length; i++) {
        const raw = rawList[i];
        const where = `${context}[${i}]`;
        if (!isPlainObject(raw)) {
            throw new Error(`${where} must be an object.`);
        }
        assertSlug(raw.id, where);
        if (seen.has(raw.id)) {
            throw new Error(`Duplicate tag ID "${raw.id}" in ${context}.`);
        }
        seen.add(raw.id);
        const entry = {
            id: raw.id,
            description: typeof raw.description === 'string' ? raw.description.trim() : '',
        };
        if (raw.aliases !== undefined) {
            if (!Array.isArray(raw.aliases) || raw.aliases.some((a) => typeof a !== 'string')) {
                throw new Error(`${where}.aliases must be an array of strings.`);
            }
            entry.aliases = raw.aliases.map((a) => a.trim()).filter(Boolean);
        }
        if (raw.example !== undefined) {
            if (typeof raw.example !== 'string') {
                throw new Error(`${where}.example must be a string.`);
            }
            entry.example = raw.example;
        }
        entries.push(entry);
    }
    return entries;
}

function rejectCopiedFeature(doc, tagsFile) {
    if ('feature' in doc || 'features' in doc) {
        throw new Error(
            `${tagsFile} must not define a "feature" dimension; feature IDs and descriptions come straight from the project map.`,
        );
    }
}

function loadTagsFile(absPath, tagsFile, dimensions, extraDimensions) {
    if (!existsSync(absPath)) return;
    const doc = readYaml(absPath);
    if (doc === null || doc === undefined) return;
    if (!isPlainObject(doc)) {
        throw new Error(`${tagsFile} must contain a YAML mapping.`);
    }
    rejectCopiedFeature(doc, tagsFile);
    if (doc.topics !== undefined) {
        dimensions.topic = {
            name: 'topic',
            source: 'tags-file',
            entries: parseEntries(doc.topics, `${tagsFile}.topics`),
        };
    }
    if (doc.dimensions !== undefined) {
        if (!Array.isArray(doc.dimensions)) {
            throw new Error(`${tagsFile}.dimensions must be an array.`);
        }
        const seenDims = new Set(['topic']);
        for (let i = 0; i < doc.dimensions.length; i++) {
            const dim = doc.dimensions[i];
            const where = `${tagsFile}.dimensions[${i}]`;
            if (!isPlainObject(dim)) {
                throw new Error(`${where} must be an object.`);
            }
            assertDimId(dim.id, where);
            if (seenDims.has(dim.id)) {
                throw new Error(`Duplicate dimension "${dim.id}" in ${tagsFile}.`);
            }
            seenDims.add(dim.id);
            dimensions[dim.id] = {
                name: dim.id,
                source: 'tags-file',
                entries: parseEntries(dim.values ?? [], `${where}.values`),
            };
            extraDimensions.push(dim.id);
        }
    }
}

export const DEFAULT_MAP_DIR = '.archlens/project-map';

// @topic code-tag-registry
// A relative path is read under the repository, an absolute one as it is. Only a default may be absent.
export function resolveTagInput(repo, named, fallback, option) {
    if (named !== undefined && (typeof named !== 'string' || !named.trim())) {
        throw new TypeError(`${option} must be a non-empty path.`);
    }
    const path = resolve(repo, named ?? fallback);
    if (named !== undefined && !existsSync(path)) {
        throw new Error(`${option} "${named}" does not exist (looked at ${path}).`);
    }
    return path;
}

// @topic code-tag-registry
export function loadMapDir(absDir, mapDir, { warnings = [], limits, tolerant = false } = {}) {
    const entries = [];
    if (!existsSync(absDir)) return { entries, warnings, limits: limits ?? [] };
    let files;
    try {
        files = readdirSync(absDir)
            .filter((name) => name.endsWith('.yaml') || name.endsWith('.yml'))
            .sort();
    } catch (error) {
        if (!tolerant) throw error;
        limits?.push({ kind: 'map-read-error', detail: `Could not read ${mapDir}: ${error.message}` });
        return { entries, warnings, limits: limits ?? [] };
    }
    const seen = new Set();
    for (const file of files) {
        let doc;
        try {
            doc = readYaml(join(absDir, file));
        } catch (error) {
            if (!tolerant) throw error;
            limits?.push({ kind: 'map-parse-error', detail: `Could not parse ${mapDir}/${file}: ${error.message}` });
            continue;
        }
        const rawItems =
            tolerant && Array.isArray(doc) ? doc : tolerant && Array.isArray(doc?.entries) ? doc.entries : [doc];
        for (const item of rawItems) {
            if (!isPlainObject(item)) {
                if (!tolerant) warnings.push(`Skipped non-object map file ${mapDir}/${file}.`);
                continue;
            }
            if (typeof item.id !== 'string' || !item.id.trim()) {
                if (!tolerant) warnings.push(`Skipped map file ${mapDir}/${file} without a string id.`);
                continue;
            }
            const id = item.id.trim();
            if (seen.has(id)) {
                warnings.push(`Duplicate map node id "${id}" in ${mapDir}/${file}.`);
                continue;
            }
            seen.add(id);
            const entry = { id, description: typeof item.description === 'string' ? item.description.trim() : '' };
            for (const key of ['title', 'type', 'status', 'parent']) {
                if (typeof item[key] === 'string') entry[key] = key === 'title' ? item[key].trim() : item[key];
            }
            entries.push(entry);
        }
    }
    return { entries, warnings, limits: limits ?? [] };
}

// @topic code-tag-registry
export function loadTagRegistry({ repo, tagsFile: namedTags, mapDir: namedMap }) {
    if (typeof repo !== 'string' || !repo.trim()) {
        throw new TypeError('loadTagRegistry requires a non-empty repo path.');
    }
    const tagsFile = namedTags ?? '.archlens/tags.yaml';
    const mapDir = namedMap ?? DEFAULT_MAP_DIR;
    const tagsPath = resolveTagInput(repo, namedTags, tagsFile, 'tagsFile');
    const mapPath = resolveTagInput(repo, namedMap, mapDir, 'mapDir');
    const dimensions = {
        feature: { name: 'feature', source: 'map', entries: [] },
        topic: { name: 'topic', source: 'tags-file', entries: [] },
    };
    const extraDimensions = [];
    const warnings = [];
    loadTagsFile(tagsPath, tagsFile, dimensions, extraDimensions);
    const { entries } = loadMapDir(mapPath, mapDir, { warnings });
    dimensions.feature = { name: 'feature', source: 'map', entries };
    return { tagsFile, mapDir, dimensions, extraDimensions, warnings };
}

// @topic code-tag-registry
export function toCodeTagRow(item) {
    const attrs = item.attrs ?? {};
    const row = {
        id: item.id,
        dimension: String(attrs.dimension ?? ''),
        value: String(attrs.value ?? ''),
        targetKind: attrs.targetKind ?? 'unattached',
        language: attrs.language ?? 'typescript',
        tagLine: Number.isSafeInteger(attrs.tagLine) ? attrs.tagLine : (item.location?.line ?? 0),
        file: item.location?.file ?? '',
        location: item.location,
    };
    if (typeof attrs.symbol === 'string') row.symbol = attrs.symbol;
    if (typeof attrs.exported === 'boolean') row.exported = attrs.exported;
    if (typeof attrs.joinKey === 'string') row.joinKey = attrs.joinKey;
    return row;
}

// @topic query-engine-evaluation
export async function queryTags(capture, registry, options = {}) {
    const effectiveCapture = registry.extraDimensions.length
        ? { ...capture, tagDimensions: registry.extraDimensions }
        : { ...capture };
    const reply = await run(
        effectiveCapture,
        [{ id: 'tags', query: query().extensions({ kind: 'code-tag' }) }],
        options,
    );
    const answer = reply.results[0];
    const rows = answer.items.map(toCodeTagRow);
    const usage = new Map();
    for (const row of rows) {
        const key = `${row.dimension}\0${row.value}`;
        let bucket = usage.get(key);
        if (!bucket) {
            bucket = { count: 0, files: new Set() };
            usage.set(key, bucket);
        }
        bucket.count++;
        if (row.file) bucket.files.add(row.file);
    }
    return {
        snapshot: reply.snapshot,
        limits: answer.limits,
        unmeasured: answer.unmeasured,
        rows,
        list(dimension) {
            const dims = dimension
                ? registry.dimensions[dimension]
                    ? [dimension]
                    : []
                : Object.keys(registry.dimensions);
            const result = [];
            for (const dim of dims) {
                for (const entry of registry.dimensions[dim].entries) {
                    const bucket = usage.get(`${dim}\0${entry.id}`);
                    result.push({
                        dimension: dim,
                        id: entry.id,
                        description: entry.description || entry.title || '',
                        count: bucket ? bucket.count : 0,
                        files: bucket ? [...bucket.files].sort() : [],
                    });
                }
            }
            return result;
        },
        places(dimension, value) {
            return rows.filter((row) => row.dimension === dimension && row.value === value);
        },
        forPlace(file, symbol) {
            return rows.filter((row) => row.file === file && (symbol === undefined || row.symbol === symbol));
        },
        suggest(dimension, word, opts) {
            return suggestNearestTags(registry, dimension, word, opts);
        },
    };
}
