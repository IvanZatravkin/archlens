// @feature runtime-profile-attribution

import {
    compareRuntimeFolders,
    compareRuntimeRoutes,
    snapshotRuntimeFolders,
    snapshotRuntimeRoutes,
} from './delta-routes';
import type {
    RuntimeAncestryStatus,
    RuntimeDeltaFacts,
    RuntimeDeltaProfileSummary,
    RuntimeDeltaRouteFact,
    RuntimeDeltaThreshold,
    RuntimeDeltaVerdict,
    RuntimeFacts,
    RuntimeScenarioStatus,
} from './model';
import { validateRuntimeDeltaFacts } from './validate';

/**
 * Relative-plus-floor thresholds fitted on three deterministic same-revision repeats of one repository
 * 3af17adbd (det-r1, det-r2, det-r3; 1,200 stepped frames, 50 fixed casts): covers 38/39 routes
 * (max 0.51 pp / 8.2% above 1% share) and 15/17 active folders (max 0.30 pp / 10.3% above 1%),
 * excluding the single V8 JIT inlining swing on state/defenseInstance -> engine/utils.
 */
export const MEASURED_NOISE_THRESHOLD: RuntimeDeltaThreshold = {
    absFloor: 0.015,
    relativeFactor: 0.2,
    minShareFloor: 0.01,
    source: 'deterministic repeats, n=3 (38/39 routes, 15/17 folders; JIT inlining swing excluded)',
};

function revisionsAgree(a?: string, b?: string): boolean {
    const la = a?.trim().toLowerCase() ?? '';
    const lb = b?.trim().toLowerCase() ?? '';
    if (!la || !lb) return false;
    return la.startsWith(lb) || lb.startsWith(la);
}

const FLAGS_WITH_PATH_ARG = new Set(['--out', '--repo', '--dist', '--bundle-dir', '--playwright', '--source-root']);

function normPathToken(raw: string): string {
    return raw.replace(/\\/g, '/').replace(/\/+$/, '');
}

function shouldStripFlagPath(
    flag: string,
    arg: string,
    isBrowserWrapper: boolean,
    normStrip: readonly string[],
    normSourceRoot: string,
): boolean {
    if (!arg) return false;
    if (isBrowserWrapper) return true;
    const normArg = normPathToken(arg);
    if (normStrip.includes(normArg)) return true;
    return (flag === '--repo' || flag === '--source-root') && Boolean(normSourceRoot) && normArg === normSourceRoot;
}

// @topic source-map-runtime
/**
 * Normalizes a capture command string so equivalent runs across different output
 * directories or worktrees compare equal while genuine scenario differences differ.
 */
export function normalizeScenarioCommand(
    command: string,
    stripPaths: readonly string[] = [],
    hasBrowserCaptureEvidence = false,
    sourceRoot?: string,
): string {
    const tokens = command.trim().split(/\s+/).filter(Boolean);
    const normStrip = stripPaths.map(normPathToken).filter(Boolean);
    const normSourceRoot = sourceRoot ? normPathToken(sourceRoot) : '';
    const isBrowserWrapper =
        /(?:^|\/)node(?:\.exe)?$/i.test(normPathToken(tokens[0] ?? '')) &&
        hasBrowserCaptureEvidence &&
        /(?:^|\/)browser-probe\.cjs$/i.test(normPathToken(tokens[1] ?? ''));
    const out: string[] = [];

    for (let i = 0; i < tokens.length; i++) {
        const tok = tokens[i]!;
        if (FLAGS_WITH_PATH_ARG.has(tok)) {
            const arg = tokens[i + 1];
            if (arg !== undefined && shouldStripFlagPath(tok, arg, isBrowserWrapper, normStrip, normSourceRoot)) {
                i++;
                continue;
            }
            out.push(tok);
            if (arg !== undefined) {
                out.push(normPathToken(arg));
                i++;
            }
            continue;
        }
        const eqIdx = tok.indexOf('=');
        if (eqIdx > 0 && FLAGS_WITH_PATH_ARG.has(tok.slice(0, eqIdx))) {
            const flag = tok.slice(0, eqIdx);
            const arg = tok.slice(eqIdx + 1);
            if (shouldStripFlagPath(flag, arg, isBrowserWrapper, normStrip, normSourceRoot)) {
                continue;
            }
            out.push(`${flag}=${normPathToken(arg)}`);
            continue;
        }
        const normTok = normPathToken(tok);
        if (normStrip.includes(normTok)) {
            out.push('<path>');
            continue;
        }
        out.push(normTok);
    }
    return out.join(' ');
}

// @topic source-map-runtime
export function compareScenarioCommands(
    baseCommand?: string,
    headCommand?: string,
    baseStripPaths: readonly string[] = [],
    headStripPaths: readonly string[] = [],
    baseChromeVersion?: string,
    headChromeVersion?: string,
    baseSourceRoot?: string,
    headSourceRoot?: string,
): RuntimeScenarioStatus {
    const b = baseCommand?.trim();
    const h = headCommand?.trim();
    if (!b || !h) return 'unchecked';
    const hasBrowserEvidence = Boolean(baseChromeVersion?.trim() && headChromeVersion?.trim());
    const nb = normalizeScenarioCommand(b, baseStripPaths, hasBrowserEvidence, baseSourceRoot);
    const nh = normalizeScenarioCommand(h, headStripPaths, hasBrowserEvidence, headSourceRoot);
    return nb === nh ? 'matched' : 'mismatch';
}

function summarizeProfile(facts: RuntimeFacts): RuntimeDeltaProfileSummary {
    const rev = facts.profileRevision ?? facts.headRevision;
    return {
        ...(rev ? { revision: rev } : {}),
        ...(facts.command ? { command: facts.command } : {}),
        coverageMissing: facts.coverageMissing,
        capturedShare: facts.breakdown.capturedShare,
        externalShare: facts.breakdown.externalShare,
        unmappedShare: facts.breakdown.unmappedShare,
        totalMs: facts.breakdown.totalMs,
        statusLines: [...facts.statusLines],
    };
}

// @topic source-map-runtime
/**
 * Selects up to `limit` delta rows while guaranteeing every row beyond the noise
 * threshold and every new/gone row at or above `minShareFloor` appears in `shown`.
 */
export function partitionDeltaRows<T extends { verdict: RuntimeDeltaVerdict; presence: string }>(
    rows: readonly T[],
    shareOf: (row: T) => number,
    minShareFloor: number,
    limit: number,
): { shown: T[]; rest: T[] } {
    const shown: T[] = [];
    const rest: T[] = [];
    const picked = new Set<number>();
    for (let i = 0; i < rows.length; i++) {
        const r = rows[i]!;
        const sigPresence = (r.presence === 'new' || r.presence === 'gone') && shareOf(r) >= minShareFloor;
        if (r.verdict === 'hotter' || r.verdict === 'cooler' || sigPresence) {
            picked.add(i);
            shown.push(r);
        }
    }
    for (let i = 0; i < rows.length; i++) {
        if (picked.has(i)) continue;
        if (shown.length < limit) shown.push(rows[i]!);
        else rest.push(rows[i]!);
    }
    return { shown, rest };
}

// @topic source-map-runtime
export interface CompareRuntimeInput {
    head: RuntimeFacts;
    base?: RuntimeFacts;
    threshold?: Partial<RuntimeDeltaThreshold>;
    ancestry?: RuntimeAncestryStatus;
    scenario?: RuntimeScenarioStatus;
    baseStripPaths?: readonly string[];
    headStripPaths?: readonly string[];
    baseSourceRoot?: string;
    headSourceRoot?: string;
}

// @topic source-map-runtime
/**
 * Compares base and head `RuntimeFacts` by captured-time shares against the measured
 * noise threshold, or emits a single-profile snapshot when no base profile exists.
 */
export function buildRuntimeDelta(input: CompareRuntimeInput): RuntimeDeltaFacts {
    const { head, base } = input;
    const threshold: RuntimeDeltaThreshold = {
        ...MEASURED_NOISE_THRESHOLD,
        ...input.threshold,
    };
    const headRevision = head.profileRevision ?? head.headRevision;
    const headProfile = summarizeProfile(head);

    const fmtPct = (v: number): string => `${(v * 100).toFixed(1)}%`;
    const fmtRelPct = (v: number): string => `${Number((v * 100).toFixed(1))}%`;
    const fmtPp = (v: number): string => `${(v * 100).toFixed(1)} pp`;
    const thresholdLine = `Threshold: route |Δshare| & folder |ΔselfShare| > max(${fmtPp(threshold.absFloor)}, ${fmtRelPct(threshold.relativeFactor)} × max(base, head)), min share ${fmtPct(threshold.minShareFloor)} (${threshold.source}).`;

    if (!base) {
        const routes = snapshotRuntimeRoutes(head);
        const folders = snapshotRuntimeFolders(head);

        const claimNote = 'no base profile: no change claim';
        const statusLines = [`Snapshot: ${claimNote} (${headRevision ?? 'head'}).`, thresholdLine, ...head.statusLines];

        return validateRuntimeDeltaFacts({
            schemaVersion: 1,
            view: 'runtime-delta',
            mode: 'snapshot',
            folderDepth: head.folderDepth,
            ...(headRevision ? { headRevision } : {}),
            ancestry: 'unchecked',
            scenario: 'unchecked',
            headProfile,
            threshold,
            claimNote,
            warnings: [],
            routes,
            folders,
            statusLines,
        });
    }

    const baseRevision = base.profileRevision ?? base.headRevision;
    const baseProfile = summarizeProfile(base);
    const ancestry: RuntimeAncestryStatus =
        input.ancestry ?? (revisionsAgree(baseRevision, headRevision) ? 'ancestor' : 'unchecked');
    const scenario: RuntimeScenarioStatus =
        input.scenario ??
        compareScenarioCommands(
            base.command,
            head.command,
            input.baseStripPaths,
            input.headStripPaths,
            base.chromeVersion,
            head.chromeVersion,
            input.baseSourceRoot,
            input.headSourceRoot,
        );

    const warnings: string[] = [];
    if (ancestry === 'not-ancestor') {
        warnings.push(
            `Base profile revision (${baseRevision ?? 'unknown'}) is not an ancestor of head revision (${headRevision ?? 'unknown'}); share differences may reflect unrelated branch history.`,
        );
    }
    if (scenario === 'mismatch') {
        warnings.push(
            `Scenario differs between base and head profiles (base: "${base.command ?? 'missing'}"; head: "${head.command ?? 'missing'}"); share comparison may not reflect the same workload.`,
        );
    }

    const routes = compareRuntimeRoutes(base, head, threshold);
    const folders = compareRuntimeFolders(base, head, threshold);

    const shareOfRoute = (r: RuntimeDeltaRouteFact): number => Math.max(r.baseShare ?? 0, r.headShare);
    const hotterRoutes = routes.filter((r) => r.verdict === 'hotter').length;
    const coolerRoutes = routes.filter((r) => r.verdict === 'cooler').length;
    const newRoutes = routes.filter((r) => r.presence === 'new' && shareOfRoute(r) >= threshold.minShareFloor).length;
    const goneRoutes = routes.filter((r) => r.presence === 'gone' && shareOfRoute(r) >= threshold.minShareFloor).length;
    const subFloorRoutes = routes.filter(
        (r) => (r.presence === 'new' || r.presence === 'gone') && shareOfRoute(r) < threshold.minShareFloor,
    ).length;
    const hotterFolders = folders.filter((f) => f.verdict === 'hotter').length;
    const coolerFolders = folders.filter((f) => f.verdict === 'cooler').length;

    const hasChange =
        hotterRoutes > 0 ||
        coolerRoutes > 0 ||
        hotterFolders > 0 ||
        coolerFolders > 0 ||
        newRoutes > 0 ||
        goneRoutes > 0;
    const baseClaim = hasChange
        ? `${hotterRoutes} hotter and ${coolerRoutes} cooler routes (${newRoutes} new, ${goneRoutes} gone); ${hotterFolders} hotter and ${coolerFolders} cooler folders`
        : 'no route or folder share changed beyond threshold';
    const claimNote =
        subFloorRoutes > 0
            ? `${baseClaim}; ${subFloorRoutes} small routes (under ${fmtRelPct(threshold.minShareFloor)}) appeared or disappeared, within noise`
            : baseClaim;

    const statusLines: string[] = [
        thresholdLine,
        ...warnings.map((w) => `Warning: ${w}`),
        ...(ancestry === 'unchecked'
            ? ['Ancestry: unchecked (base-to-head git ancestry could not be verified without repository history).']
            : []),
        ...(scenario === 'unchecked'
            ? ['Scenario: unchecked (command metadata missing in one or both manifests).']
            : []),
        ...head.statusLines.map((l) => `Head ${l}`),
        ...base.statusLines.map((l) => `Base ${l}`),
    ];

    return validateRuntimeDeltaFacts({
        schemaVersion: 1,
        view: 'runtime-delta',
        mode: 'comparison',
        folderDepth: head.folderDepth,
        ...(headRevision ? { headRevision } : {}),
        ...(baseRevision ? { baseRevision } : {}),
        ancestry,
        scenario,
        headProfile,
        baseProfile,
        threshold,
        claimNote,
        warnings,
        routes,
        folders,
        statusLines,
    });
}
