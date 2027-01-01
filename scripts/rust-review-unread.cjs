'use strict';
/**
 * The recorded calls that are not compared: a closed list by name. A name is the function and a digest of its
 * arguments. The digest leaves out only what two recordings of the same tests did not repeat: `elapsedMs` of the
 * first argument's `review.base.metrics` and `review.head.metrics`, and temporary folders and commit ids, wherever a
 * string holds them. The checkout's own folder is replaced too, so that the names hold in another checkout.
 */
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');

const ROOT = path.resolve(__dirname, '..');
const TEMPORARY = new RegExp(`${os.tmpdir().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/[^/"'\`\\s]+`, 'g');

/**
 * `name: [the test file whose run records it, how many calls, the recorded reason, why it is left]`. In the reason,
 * the length of a call that is too long to record is `N`.
 */
const UNREAD_RULED = {
    'connectors/git-history.readHistory 11251909e106': [
        'history',
        1,
        'no Rust answer: a structural history needs each commit analysed, which Rust cannot do here yet',
        'until the Rust review command exists',
    ],
    'decision/evaluate.bindCall 03dde417ad13': [
        'decision',
        1,
        'overrides are not ported',
        'only the viewer passes argument overrides',
    ],
    'decision/evaluate.bindCall 099e86c74843': [
        'decision',
        1,
        'overrides are not ported',
        'only the viewer passes argument overrides',
    ],
    'review/small-edit.foldedFiles c002405e4579': [
        'small-edit',
        1,
        'argument does not read: missing field `impact`',
        "the test's stub review has no `impact`",
    ],
    'review/small-edit.foldedFiles c31e5bf22cd6': [
        'small-edit',
        1,
        'argument does not read: missing field `impact`',
        "the test's stub review has no `impact`",
    ],
    'review/stored.writeReviewReport 3b6172fe7759': [
        'review-tree',
        9,
        'argument does not read: missing field `files`',
        "its stub history lacks `files` and `schemaVersion`; completed, TypeScript's own answer changes, as it stores them, and Rust drops the event's `sha`, no field of the history type",
    ],
    'review/stored.writeReviewReport a8c529082b93': [
        'review-tree',
        1,
        'argument does not read: missing field `files`',
        "its stub history lacks `files` and `schemaVersion`; completed, TypeScript's own answer changes, as it stores them, and Rust drops the event's `sha`, no field of the history type",
    ],
    'u10-capture "converts captured text and omitted bytes into an Engine snapshot with accurate limits"': [
        'u10-capture',
        1,
        'not applicable, the conversion to an engine snapshot, which arch-engine owns',
        'arch-engine converts to its snapshot',
    ],
    'u10-capture "filters declared excludes from captured files and retains omitted byte counts in inventory"': [
        'u10-capture',
        1,
        'not applicable, the conversion to an engine snapshot, which arch-engine owns',
        'arch-engine converts to its snapshot',
    ],
    'u10-capture "preserves root and side identity across repository, subset and fixture scopes"': [
        'u10-capture',
        1,
        'not applicable, the conversion to an engine snapshot, which arch-engine owns',
        'arch-engine converts to its snapshot',
    ],
    'u10-capture "reconstructs stored review artifacts per side with renames and omitted entries"': [
        'u10-capture',
        1,
        'not applicable, the conversion to an engine snapshot, which arch-engine owns',
        'arch-engine converts to its snapshot',
    ],
    'u10-capture "retains alternate authored-report tsconfig bytes and distinguishes missing explicit configs"': [
        'u10-capture',
        1,
        'not applicable, the conversion to an engine snapshot, which arch-engine owns',
        'arch-engine converts to its snapshot',
    ],
    'u10-capture "rejects unsafe paths in captured files, inventory and alternate config inputs"': [
        'u10-capture',
        1,
        'not applicable, the conversion to an engine snapshot, which arch-engine owns',
        'arch-engine converts to its snapshot',
    ],
    'u10-cache "cache hits across label/revision changes and misses across files, scope, inventory, and config"': [
        'u10-cache',
        1,
        'not applicable, JavaScript-only cache identities',
        'keys the cache of the JavaScript engine only',
    ],
    'u10-cache "cache keys follow engine-contract compilerIdentity and projection version"': [
        'u10-cache',
        1,
        'not applicable, JavaScript-only cache identities',
        'keys the cache of the JavaScript engine only',
    ],
    'u10-cache "the installed engine must match the precise scope named in the npm alias"': [
        'u10-cache',
        1,
        'not applicable, JavaScript-only cache identities',
        'keys the cache of the JavaScript engine only',
    ],
    'u10-cache "missing identity bypasses warm workspace and CLI caches without publishing a replacement"': [
        'u10-cache',
        1,
        'not applicable, JavaScript-only cache identities',
        'keys the cache of the JavaScript engine only',
    ],
    'u10-cache "warmed old, corrupt, mismatched, or symlinked cache entries safely miss and rebuild"': [
        'u10-cache',
        1,
        'not applicable, JavaScript-only cache identities',
        'keys the cache of the JavaScript engine only',
    ],
    'u10-cache "caller option mutations invalidate cache and publication failure cleans temp files without target execution"':
        [
            'u10-cache',
            1,
            'not applicable, JavaScript-only cache identities',
            'keys the cache of the JavaScript engine only',
        ],
    // The review-tree test's calls with 10 MB of random bytes.
    'core/html-export.safeJson 42cbab16ccc7': [
        'review-tree',
        1,
        'a call of N characters is too long to record',
        "over the recorder's 8 MB limit",
    ],
    'core/html-export.renderReportHtml 5dab6e1e5a1d': [
        'review-tree',
        1,
        'a call of N characters is too long to record',
        "over the recorder's 8 MB limit; a call for the review page",
    ],
    'core/html-export.renderReportHtml c2f93b5e4b35': [
        'review-tree',
        1,
        'a call of N characters is too long to record',
        "over the recorder's 8 MB limit; a call for the review page",
    ],
    'core/html-export.renderReportHtml c74641e7c138': [
        'review-tree',
        1,
        'a call of N characters is too long to record',
        "over the recorder's 8 MB limit; a call for the review page",
    ],
    'core/html-export.renderReportHtml f95a621129c2': [
        'review-tree',
        1,
        'a call of N characters is too long to record',
        "over the recorder's 8 MB limit; a call for the review page",
    ],
    'review/stored.writeReviewHtml 0286333bbaf5': [
        'review-tree',
        1,
        'a call of N characters is too long to record',
        "over the recorder's 8 MB limit; its page is refused as too large",
    ],
};

function steadyName(fn, args) {
    const copy = structuredClone(args);
    for (const side of ['base', 'head']) delete copy[0]?.review?.[side]?.metrics?.elapsedMs;
    const text = JSON.stringify(copy, (_, value) => {
        if (typeof value !== 'string') return value;
        return value
            .replaceAll(ROOT, '<repository>')
            .replace(TEMPORARY, '<temporary>')
            .replace(/\b[0-9a-f]{40}\b/g, '<commit>');
    });
    return `${fn} ${createHash('sha256').update(text).digest('hex').slice(0, 12)}`;
}

/**
 * `found` holds, under each name, the number of calls that were not compared and why. A name that is not ruled fails,
 * and so does a ruled one found for another reason or another number of calls; one that was not found fails when its
 * test is among `ran`.
 */
function unreadFailures(found, ran, ruled, say = console.log) {
    say(`not compared: ${Object.keys(ruled).length} names are ruled, ${found.size} found`);
    for (const [name, { count, why }] of [...found].sort(([a], [b]) => (a < b ? -1 : 1)))
        say(`  ${count} calls, ${name}: ${ruled[name]?.[3] ?? `NOT RULED, ${why}`}`);
    return [
        ...[...found].flatMap(([name, { count, why, test }]) => {
            if (!Object.hasOwn(ruled, name))
                return [`missing (${count} calls), not ruled: ${name}, from tests/${test}.test.cjs: ${why}`];
            const [, calls, reason] = ruled[name];
            const said = why.replace(/^a call of \d+ characters/, 'a call of N characters');
            return [
                ...(said === reason ? [] : [`ruled for another reason: ${name}: ${why}`]),
                ...(count === calls ? [] : [`ruled for ${calls} calls, found ${count}: ${name}`]),
            ];
        }),
        ...Object.entries(ruled).flatMap(([name, [test]]) =>
            found.has(name) || !ran.has(test) ? [] : [`not compared, ruled but not found: ${name}`],
        ),
    ];
}

module.exports = { UNREAD_RULED, steadyName, unreadFailures };
