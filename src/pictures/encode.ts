// @feature review-picture-generation

import type { EdgeKind } from '../core/model';
import { partitionDeltaRows } from '../runtime/delta';
import type {
    RuntimeDeltaFacts,
    RuntimeDeltaFolderFact,
    RuntimeDeltaRouteFact,
    RuntimeFacts,
    RuntimeFilePairFact,
    RuntimeFolderFact,
    RuntimeRouteFact,
} from '../runtime/model';
import { cmpCi, cmpStr } from './facts';
import type {
    CardBundle,
    CoChangeFacts,
    CoverageFacts,
    CoverageFileFact,
    GateMode,
    GateOutcome,
    KindDeltaCounts,
    LinkChangesFacts,
    LinkPairFact,
    QuietChangesFacts,
    QuietUnitFact,
} from './model';

/**
 * The 25 KB picture-or-text gate sits between the measured 15.5 KB losers (sparse views W1=7.9 KB,
 * W2=15.5 KB where pictures cost more tokens than text) and the 31.2 KB winners (V1=31.2 KB,
 * V2=37.1 KB, RV1=42.5 KB, RV2=71.4 KB where pictures plus cards saved 25%-51% net tokens).
 */
export const PICTURE_GATE_BYTES = 25_000;
export const RUNTIME_TOP_ROUTES = 14;
export const RUNTIME_TOP_FOLDERS = 14;

// @topic png-canvas-raster
export function decidePictureMode(compactText: string, mode: GateMode = 'auto', hasPicture = true): GateOutcome {
    if (!hasPicture) return 'text';
    if (mode === 'picture') return 'picture';
    if (mode === 'text') return 'text';
    return Buffer.byteLength(compactText, 'utf8') >= PICTURE_GATE_BYTES ? 'picture' : 'text';
}

const cleanTab = (s: unknown): string =>
    String(s ?? '')
        .replace(/[\t\r\n]/g, ' ')
        .trim();

function fmtByKind(byKind: Partial<Record<EdgeKind, KindDeltaCounts>>, kinds: EdgeKind[]): string {
    const parts: string[] = [];
    for (const k of kinds) {
        const d = byKind[k];
        if (d) parts.push(`${k}:+${d.added}/-${d.removed}/~${d.modified}`);
    }
    return parts.join(',') || '-';
}

function fmtCompactDelta<T extends Record<string, number>>(
    d: T,
    keys: readonly (readonly [string, keyof T & string])[] = [
        ['+', 'added'],
        ['-', 'removed'],
        ['~', 'modified'],
    ] as unknown as readonly (readonly [string, keyof T & string])[],
): string {
    const parts: string[] = [];
    for (const [sym, k] of keys) {
        if (d[k]) parts.push(`${sym}${d[k]}`);
    }
    return parts.join('/') || '0';
}

function fmtCompactKinds(byKind: Partial<Record<EdgeKind, KindDeltaCounts>>, kinds: EdgeKind[]): string {
    const parts: string[] = [];
    for (const k of kinds) {
        const d = byKind[k];
        if (d) parts.push(`${k}:${fmtCompactDelta(d as unknown as Record<string, number>)}`);
    }
    return parts.join(',') || '-';
}

export function unitSites(u: QuietUnitFact): string {
    const dets = u.details
        .slice()
        .sort(
            (a, b) =>
                Number(a.kind.startsWith('caller:')) - Number(b.kind.startsWith('caller:')) ||
                Number(a.file !== u.file) - Number(b.file !== u.file) ||
                cmpCi(a.file, b.file) ||
                a.line - b.line,
        );
    const sites: [string, number][] = [[u.file, u.startLine]];
    for (const d of dets) {
        if (!sites.some(([f, ln]) => f === d.file && ln === d.line)) {
            sites.push([d.file, d.line]);
            if (sites.length === 3) break;
        }
    }
    return sites.map(([f, ln]) => `${f}:${ln}`).join(',');
}

/** Where each folder pair's changed links are written, in file and line order. */
function pairSitesOf(facts: LinkChangesFacts): Map<string, Array<{ file: string; line: number; removed: boolean }>> {
    const byPair = new Map<string, Map<string, { file: string; line: number; removed: boolean }>>();
    for (const e of facts.edges) {
        const pk = `${e.srcFolder}\0${e.dstFolder}`;
        const sites = byPair.get(pk) ?? new Map<string, { file: string; line: number; removed: boolean }>();
        const key = `${e.file}:${e.line}`;
        const removed = e.status === 'removed' && (sites.get(key)?.removed ?? true);
        sites.set(key, { file: e.file, line: e.line, removed });
        byPair.set(pk, sites);
    }
    return new Map(
        [...byPair].map(([pk, sites]) => [
            pk,
            [...sites.values()].sort((a, b) => cmpCi(a.file, b.file) || a.line - b.line),
        ]),
    );
}

const openAt = (site: { file: string; line: number; removed: boolean } | undefined): string =>
    site ? `${site.file}:${site.line}${site.removed ? '@base' : ''}` : '-';

export function encodeLinkChangesText(facts: LinkChangesFacts): string {
    const kinds = facts.edgeKinds;
    const foldersAlpha = facts.folders.slice().sort((a, b) => cmpCi(a.label, b.label));
    const pairsAlpha = facts.pairs.slice().sort((a, b) => cmpCi(a.src, b.src) || cmpCi(a.dst, b.dst));
    const baseRev = (facts.baseRevision ?? 'base').slice(0, 7);
    const headRev = (facts.headRevision ?? 'head').slice(0, 9);
    const lines = [
        `# Link-change review (${baseRev} -> ${headRev}, ${facts.commitsCount} commits): ${foldersAlpha.length}${foldersAlpha.length === facts.totalFolders ? '' : ` of ${facts.totalFolders}`} depth-${facts.folderDepth} production folders and ${pairsAlpha.length} changed directed folder pairs (${facts.edges.length} symbol/file EdgeDeltas).`,
        '# Tab-separated rows: `folder\\tFOLDER\\tTIER\\tORDER\\tBASE_FILES\\tHEAD_FILES\\tCHANGED_FILES\\tOUT_ADD\\tOUT_REM\\tOUT_MOD\\tIN_ADD\\tIN_REM\\tIN_MOD\\tADD_RT\\tADD_TY\\tADD_CORAL_RT\\tREM_RT\\tREM_TY\\tCORAL_PAIRS` then `pair\\tSRC\\tDST\\tADDED\\tREMOVED\\tMODIFIED\\tADD_RT\\tADD_TY\\tREM_RT\\tREM_TY\\tMOD_RT\\tMOD_TY\\tCONTRACT_MOD\\tROUTE_MOD\\tUSAGE_MOD\\tBASE_RT\\tHEAD_RT\\tUPWARD\\tNEW_CYCLE\\tCORAL\\tDOMINANT\\tBUCKET\\tBY_KIND\\tOPEN`.',
    ];
    lines[1] += ` OPEN is one place to read ("@base": only in the base revision). Ask further, in the repository: archlens-query --repo . --head ${facts.headRevision ?? 'HEAD'} --query '{"v":1,"steps":[["files","<file>"],["importedBy"]]}'`;
    const sites = pairSitesOf(facts);
    for (const r of foldersAlpha) {
        lines.push(
            `folder\t${r.label}\t${r.tier}\t${r.order}\t${r.baseFiles}\t${r.headFiles}\t${r.changedFiles}\t${r.outAdded}\t${r.outRemoved}\t${r.outModified}\t${r.inAdded}\t${r.inRemoved}\t${r.inModified}\t${r.addedRuntime}\t${r.addedType}\t${r.addedCoralRuntime}\t${r.removedRuntime}\t${r.removedType}\t${r.coralPairs}`,
        );
    }
    for (const p of pairsAlpha) {
        lines.push(
            `pair\t${p.src}\t${p.dst}\t${p.added}\t${p.removed}\t${p.modified}\t${p.addedRuntime}\t${p.addedType}\t${p.removedRuntime}\t${p.removedType}\t${p.modifiedRuntime}\t${p.modifiedType}\t${p.contractModified}\t${p.routeModified}\t${p.usageModified}\t${p.baseRuntime}\t${p.headRuntime}\t${Number(p.upward)}\t${Number(p.newCycle)}\t${Number(p.coral)}\t${p.dominant}\t${p.bucket}\t${fmtByKind(p.byKind, kinds)}\t${openAt(sites.get(`${p.src}\0${p.dst}`)?.[0])}`,
        );
    }
    return lines.join('\n') + '\n';
}

export function encodeLinkChangesCards(facts: LinkChangesFacts): CardBundle {
    const kinds = facts.edgeKinds;
    const foldersAlpha = facts.folders.slice().sort((a, b) => cmpCi(a.label, b.label));
    const pairsAlpha = facts.pairs.slice().sort((a, b) => cmpCi(a.src, b.src) || cmpCi(a.dst, b.dst));
    const incPairs = new Map<string, { dir: 'out' | 'in'; partner: string; pair: LinkPairFact }[]>(
        foldersAlpha.map((r) => [r.label, []]),
    );
    for (const p of pairsAlpha) {
        incPairs.get(p.src)?.push({ dir: 'out', partner: p.dst, pair: p });
        incPairs.get(p.dst)?.push({ dir: 'in', partner: p.src, pair: p });
    }
    const sitesByPair = pairSitesOf(facts);
    const pairSites = new Map<string, string>();
    for (const [pk, sites] of sitesByPair) {
        const top3 = sites.slice(0, 3).map((site) => `${site.file}:${site.line}`);
        pairSites.set(pk, top3.join(','));
    }

    const idxLines = [
        `# RV1 folder link-change cards (${foldersAlpha.length}${foldersAlpha.length === facts.totalFolders ? '' : ` of ${facts.totalFolders}`} folders). Each card: line 1 folder totals, then tab-separated partner rows \`DIR\\tPARTNER\\tDELTA\\tBY_KIND\\tFLAGS\\tSITES\`.`,
    ];
    const cards: Record<string, string> = {};
    for (const r of foldersAlpha) {
        const fn = r.label;
        idxLines.push(`cards/${fn}.txt\t${fn}`);
        const inc = (incPairs.get(fn) ?? [])
            .slice()
            .sort(
                (a, b) =>
                    b.pair.totalChanged - a.pair.totalChanged ||
                    (a.dir === 'out' ? 0 : 1) - (b.dir === 'out' ? 0 : 1) ||
                    cmpCi(a.partner, b.partner),
            );
        const outN = inc.filter((x) => x.dir === 'out').length;
        const inN = inc.length - outN;
        const lines = [
            `folder=${fn} tier=${r.tier} order=${r.order} files=${r.baseFiles}->${r.headFiles}(~${r.changedFiles}) pairs=${inc.length}(out=${outN},in=${inN},coral=${r.coralPairs}) added=${r.added} removed=${r.removed} modified=${r.modified} out=+${r.outAdded}/-${r.outRemoved}/~${r.outModified} in=+${r.inAdded}/-${r.inRemoved}/~${r.inModified} rt=+${r.addedRuntime}/-${r.removedRuntime}(coral=+${r.addedCoralRuntime}) ty=+${r.addedType}/-${r.removedType}`,
        ];
        for (const { dir, partner, pair: p } of inc) {
            const flgs = (['upward', 'newCycle', 'coral'] as const).filter((k) => p[k]).join(',') || '-';
            const sites = pairSites.get(`${p.src}\0${p.dst}`) ?? '-';
            lines.push(
                `${dir}\t${partner}\t${fmtCompactDelta(p as unknown as Record<string, number>)}\t${fmtCompactKinds(p.byKind, kinds)}\t${flgs}\t${sites}`,
            );
        }
        cards[fn] = lines.join('\n') + '\n';
    }
    return { index: idxLines.join('\n') + '\n', cards };
}

export function encodeQuietChangesText(facts: QuietChangesFacts): string {
    const foldersAlpha = facts.allFolders.slice().sort((a, b) => cmpCi(a.label, b.label));
    const unitsAlpha = facts.units
        .slice()
        .sort(
            (a, b) =>
                cmpCi(a.folder, b.folder) ||
                cmpStr(a.file.toLowerCase(), b.file.toLowerCase()) ||
                a.startLine - b.startLine ||
                cmpStr(a.name.toLowerCase(), b.name.toLowerCase()) ||
                cmpStr(a.id, b.id),
        );
    const baseRev = (facts.baseRevision ?? 'base').slice(0, 7);
    const headRev = (facts.headRevision ?? 'head').slice(0, 9);
    const lines = [
        `# Quiet-behaviour change review (${baseRev} -> ${headRev}, decisions.base & decisions.head present): ${unitsAlpha.length} changed production functions/methods/constructors and classes across ${facts.folders.length}/${foldersAlpha.length} folders.`,
        '# Tab-separated rows: `folder\\tFOLDER\\tBASE_FILES\\tHEAD_FILES\\tCHANGED_FILES\\tCHANGED_LINES\\tMODIFIED_DECLS\\tTOTAL_UNITS\\tQUIET_UNITS\\tBOTH_UNITS\\tCONTRACT_ONLY_UNITS\\tGATE_THROW_DELTAS\\tWRITE_DELTAS\\tGUARDED_OP_DELTAS\\tREMOVED_EXPORTS\\tUNCHANGED_CALLERS\\tUNTESTED_DEC_UNITS` then `unit\\tFOLDER\\tNAME\\tKIND\\tSTATUS\\tCHANGE_CLASS\\tEXPORTED\\tFILE:START-END\\tGATES_ADD\\tGATES_REM\\tGATES_MOD\\tGUARDED_OPS\\tWRITES\\tTHROWS\\tDEFAULTS\\tSHAPE_CHG\\tAPI_CHG\\tREM_EXPORT\\tCONTRACT_EDGES\\tUNCHG_CALLERS\\tPROD_CALLERS\\tTEST_CALLERS\\tID`.',
    ];
    for (const r of foldersAlpha) {
        lines.push(
            `folder\t${r.label}\t${r.baseFiles}\t${r.headFiles}\t${r.changedFiles}\t${r.changedLines}\t${r.modifiedDecls}\t${r.totalUnits}\t${r.quietUnits}\t${r.bothUnits}\t${r.contractOnlyUnits}\t${r.gateThrowDefaultDeltas}\t${r.writeDeltas}\t${r.guardedOpDeltas}\t${r.removedExports}\t${r.unchangedCallers}\t${r.untestedDecisionUnits}`,
        );
    }
    for (const u of unitsAlpha) {
        lines.push(
            `unit\t${u.folder}\t${cleanTab(u.name)}\t${u.unitKind}\t${u.status}\t${u.changeClass}\t${Number(u.exported)}\t${u.file}:${u.startLine}-${u.endLine}\t${u.gatesAdded}\t${u.gatesRemoved}\t${u.gatesModified}\t${u.guardedOpsChanged}\t${u.writesChanged}\t${u.throwsChanged}\t${u.defaultsChanged}\t${Number(u.decisionShapeChanged)}\t${Number(u.apiChanged)}\t${Number(u.removedExport)}\t${u.contractEdges}\t${u.unchangedCallers}\t${u.prodCallers}\t${u.testCallers}\t${u.id}`,
        );
    }
    return lines.join('\n') + '\n';
}

export function encodeQuietChangesCards(facts: QuietChangesFacts): CardBundle {
    const foldersAlpha = facts.allFolders.slice().sort((a, b) => cmpCi(a.label, b.label));
    const byFolder = new Map<string, QuietUnitFact[]>(foldersAlpha.map((r) => [r.label, []]));
    for (const u of facts.units) {
        byFolder.get(u.folder)?.push(u);
    }
    const idxLines = [
        `# RV2 quiet-behaviour & contract cards (${foldersAlpha.length} folders; ${facts.folders.length} with changed units). Each card: line 1 folder totals, then tab-separated unit rows \`unit\\tNAME\\tKIND:STATUS\\tCHANGES\\tGATES\\tOPS\\tCALLERS\\tSITES\`.`,
    ];
    const cards: Record<string, string> = {};
    for (const r of foldersAlpha) {
        const fn = r.label;
        idxLines.push(`cards/${fn}.txt\t${fn}`);
        const ulist = byFolder.get(fn) ?? [];
        const lines = [
            `folder=${fn} base_files=${r.baseFiles} head_files=${r.headFiles} changed_files=${r.changedFiles} changed_lines=${r.changedLines} modified_decls=${r.modifiedDecls} total_units=${r.totalUnits} quiet_units=${r.quietUnits} both_units=${r.bothUnits} contract_only_units=${r.contractOnlyUnits} gate_throw_deltas=${r.gateThrowDefaultDeltas} write_deltas=${r.writeDeltas} guarded_op_deltas=${r.guardedOpDeltas} removed_exports=${r.removedExports} unchanged_callers=${r.unchangedCallers} untested_decision_units=${r.untestedDecisionUnits}`,
        ];
        for (const u of ulist) {
            const chg: string[] = [u.changeClass];
            if (u.exported) chg.push('exported');
            if (u.decisionShapeChanged) chg.push('shape');
            if (u.apiChanged) chg.push('api');
            if (u.removedExport) chg.push('removedExport');
            const gates = u.gatesChanged
                ? `gates:${fmtCompactDelta(
                      { added: u.gatesAdded, removed: u.gatesRemoved, modified: u.gatesModified },
                      [
                          ['+', 'added'],
                          ['-', 'removed'],
                          ['~', 'modified'],
                      ],
                  )}`
                : '-';
            const ops =
                (
                    [
                        ['guarded', u.guardedOpsChanged],
                        ['write', u.writesChanged],
                        ['throw', u.throwsChanged],
                        ['default', u.defaultsChanged],
                    ] as const
                )
                    .filter(([, v]) => v > 0)
                    .map(([s, v]) => `${s}:${v}`)
                    .join(',') || '-';
            const callers =
                (
                    [
                        ['unchg', u.unchangedCallers],
                        ['prod', u.prodCallers],
                        ['test', u.testCallers],
                        ['contract', u.contractEdges],
                    ] as const
                )
                    .filter(([, v]) => v > 0)
                    .map(([s, v]) => `${s}:${v}`)
                    .join(',') || '-';
            lines.push(
                `unit\t${cleanTab(u.name)}\t${u.unitKind}:${u.status}\t${chg.join(',')}\t${gates}\t${ops}\t${callers}\t${unitSites(u)}`,
            );
        }
        cards[fn] = lines.join('\n') + '\n';
    }
    return { index: idxLines.join('\n') + '\n', cards };
}

function formatCoverageStatusBanner(facts: CoverageFacts): string {
    if (facts.coverageMissing) {
        return 'coverage missing (no coverage input via --inputs; showing size and churn only)';
    }
    const notLoaded = facts.rows.reduce((s, r) => s + r.notLoadedFiles, 0);
    const revText =
        facts.coverageRevisionStatus === 'matched'
            ? `coverage revision matched (${facts.coverageRevision})`
            : facts.coverageRevisionStatus === 'mismatch'
              ? `coverage revision mismatch (${facts.coverageRevision})`
              : 'coverage revision could not be checked against capture';
    return `${revText}; ${notLoaded} captured production files not loaded`;
}

export function encodeCoverageText(facts: CoverageFacts): string {
    const headRev = (facts.headRevision ?? 'head').slice(0, 9);
    const banner = formatCoverageStatusBanner(facts);
    const lines = [
        `# Coverage and churn board at ${headRev} (${banner}): ${facts.files.length} production files across ${facts.rows.length} depth-${facts.folderDepth} folders.`,
        `# Tab-separated rows in path order: \`path\\tfolder\\tlines\\thits\\tbranch_arms\\tunhit_branch_arms\\tchurn\\tstatus\` (status = loaded | not-loaded | coverage-missing; churn = file touches in last ${facts.recentCommitsWindow} commits).`,
    ];
    for (const x of facts.files) {
        const hits = x.hits === null ? '-' : String(x.hits);
        const arms = x.branchArms === null ? '-' : String(x.branchArms);
        const unhit = x.unhitBranchArms === null ? '-' : String(x.unhitBranchArms);
        const st = x.status === 'missing' ? 'coverage-missing' : x.status;
        lines.push(`${x.path}\t${x.folder}\t${x.lines}\t${hits}\t${arms}\t${unhit}\t${x.churn}\t${st}`);
    }
    return lines.join('\n') + '\n';
}

export function encodeCoverageCards(facts: CoverageFacts): CardBundle {
    const rowsAlpha = facts.rows.slice().sort((a, b) => cmpCi(a.label, b.label));
    const byFolder = new Map<string, CoverageFileFact[]>(rowsAlpha.map((r) => [r.label, []]));
    for (const x of facts.files) {
        byFolder.get(x.folder)?.push(x);
    }
    const banner = formatCoverageStatusBanner(facts);
    const covTag = facts.coverageMissing
        ? 'coverage-missing'
        : facts.coverageRevisionStatus === 'matched'
          ? `matched:${facts.coverageRevision}`
          : 'unchecked';
    const idxLines = [
        `# V2 folder coverage and churn cards (${rowsAlpha.length} folders; ${banner}). Open cards/<folder>.txt for exact folder totals and per-file coverage/churn rows.`,
    ];
    const cards: Record<string, string> = {};
    for (const r of rowsAlpha) {
        const fn = r.label;
        idxLines.push(`cards/${fn}.txt\t${fn}`);
        const ff = (byFolder.get(fn) ?? []).slice().sort((a, b) => {
            const ah = (a.hits ?? 0) > 0 ? 1 : 0;
            const bh = (b.hits ?? 0) > 0 ? 1 : 0;
            return (
                ah - bh ||
                (b.unhitBranchArms ?? 0) - (a.unhitBranchArms ?? 0) ||
                b.lines - a.lines ||
                cmpCi(a.path, b.path)
            );
        });
        const lines = [
            `folder=${fn} files=${r.files} not_loaded_files=${r.notLoadedFiles} lines=${r.lines} untested_lines=${r.untestedLines} not_loaded_lines=${r.notLoadedLines} cold_branches=${r.coldBranches} churn=${r.churn} coverage=${covTag}`,
        ];
        for (const x of ff) {
            const hits = x.hits === null ? '-' : String(x.hits);
            const arms = x.branchArms === null ? '-' : String(x.branchArms);
            const unhit = x.unhitBranchArms === null ? '-' : String(x.unhitBranchArms);
            const st = x.status === 'missing' ? 'coverage-missing' : x.status;
            lines.push(
                `file\t${x.path}\tlines=${x.lines}\thits=${hits}\tbranch_arms=${arms}\tunhit_branch_arms=${unhit}\tchurn=${x.churn}\tstatus=${st}`,
            );
        }
        cards[fn] = lines.join('\n') + '\n';
    }
    return { index: idxLines.join('\n') + '\n', cards };
}

export function encodeCoChangeText(facts: CoChangeFacts): string {
    const foldersAlpha = facts.folders.slice().sort((a, b) => cmpCi(a.label, b.label));
    const pairsAlpha = facts.pairs.slice().sort((a, b) => cmpCi(a.a, b.a) || cmpCi(a.b, b.b));
    const clusterOf = new Map<string, string>();
    facts.clusters.forEach((c, idx) => {
        const cid = `K${String(idx + 1).padStart(2, '0')}`;
        for (const f of c.folders) clusterOf.set(f, cid);
    });
    const headRev = (facts.headRevision ?? 'head').slice(0, 9);
    const lines = [
        `# Co-change folders (${facts.commitsCount} first-parent commits, renames chained to head ${headRev}): ${foldersAlpha.length} depth-${facts.folderDepth} production folders and ${pairsAlpha.length} folder pairs with cochange >= 1.`,
        `# Rows are tab-separated: \`folder\\tFOLDER\\tACTIVE_COMMITS\\tCLUSTER\` then \`pair\\tFOLDER_A\\tFOLDER_B\\tCOCHANGE\\tRUNTIME_LINK\` (CLUSTER: K01.. in picture order at Jaccard distance <= ${facts.clusterCutoff}, - = in no multi-folder cluster; framed unlinked pairs: cochange >= ${facts.coralMinCommits} with RUNTIME_LINK=0).`,
    ];
    for (const r of foldersAlpha) {
        lines.push(`folder\t${r.label}\t${r.activeCommits}\t${clusterOf.get(r.label) ?? '-'}`);
    }
    for (const p of pairsAlpha) {
        lines.push(`pair\t${p.a}\t${p.b}\t${p.cochange}\t${Number(p.runtimeLink)}`);
    }
    return lines.join('\n') + '\n';
}

export function encodeCoChangeCards(facts: CoChangeFacts): CardBundle {
    const foldersAlpha = facts.folders.slice().sort((a, b) => cmpCi(a.label, b.label));
    const clusterOf = new Map<string, string>();
    const members = new Map<string, string[]>();
    facts.clusters.forEach((c, idx) => {
        const cid = `K${String(idx + 1).padStart(2, '0')}`;
        for (const f of c.folders) clusterOf.set(f, cid);
        members.set(cid, c.folders.slice().sort(cmpCi));
    });
    const byFolder = new Map<string, { partner: string; cochange: number; runtimeLink: boolean; coral: boolean }[]>(
        foldersAlpha.map((r) => [r.label, []]),
    );
    for (const p of facts.pairs) {
        byFolder.get(p.a)?.push({ partner: p.b, cochange: p.cochange, runtimeLink: p.runtimeLink, coral: p.coral });
        byFolder.get(p.b)?.push({ partner: p.a, cochange: p.cochange, runtimeLink: p.runtimeLink, coral: p.coral });
    }

    const idxLines = [
        `# V1 folder cards (${foldersAlpha.length} folders). Open cards/<folder>.txt for exact active_commits and partners.`,
    ];
    const cards: Record<string, string> = {};
    for (const r of foldersAlpha) {
        const fn = r.label;
        idxLines.push(`cards/${fn}.txt\t${fn}`);
        const partners = (byFolder.get(fn) ?? [])
            .slice()
            .sort((a, b) => b.cochange - a.cochange || cmpCi(a.partner, b.partner));
        const coralN = partners.filter((q) => q.coral).length;
        const cid = clusterOf.get(fn) ?? '-';
        const memStr = cid === '-' ? '' : (members.get(cid) ?? []).join(',');
        const lines = [
            `folder=${fn} active_commits=${r.activeCommits} commits_window=${facts.commitsCount} coral_min_commits=${facts.coralMinCommits} partners=${partners.length} coral_partners=${coralN} cluster=${cid} cluster_members=${memStr}`,
        ];
        for (const q of partners) {
            lines.push(
                `partner\t${q.partner}\tcochange=${q.cochange}\truntime_link=${Number(q.runtimeLink)}\tcoral=${Number(q.coral)}`,
            );
        }
        cards[fn] = lines.join('\n') + '\n';
    }
    return { index: idxLines.join('\n') + '\n', cards };
}

const fmtSharePct = (share: number): string => `${(share * 100).toFixed(1)}%`;

export function encodeRuntimeRoutesText(
    facts: RuntimeFacts,
    topRoutes = RUNTIME_TOP_ROUTES,
    topFolders = RUNTIME_TOP_FOLDERS,
): string {
    const headRev = (facts.headRevision ?? 'head').slice(0, 9);
    const noImportTotal = facts.routes.filter((r) => r.noImport).length;
    const shownRoutes = facts.routes.slice(0, topRoutes);
    const activeFolders = facts.folders.filter((f) => f.selfMs > 0 || (f.stackMs ?? 0) > 0);
    const shownFolders = activeFolders.slice(0, topFolders);
    const stackCapturedMs = facts.folders.reduce((mx, f) => Math.max(mx, f.stackMs ?? 0), 0);

    const lines: string[] = [
        `# Runtime routes at ${headRev} (${facts.folderDepth}-level folders): ${facts.routes.length} cross-folder routes (${noImportTotal} no-import; showing top ${shownRoutes.length}), ${facts.folders.length} folders${facts.coverageMissing ? ' (calls missing)' : ''}.`,
    ];
    for (const st of facts.statusLines) {
        lines.push(`# ${cleanTab(st)}`);
    }
    lines.push(
        '# Caveat (window): Times and calls reflect this profiled window only; code not reached in this window is not proven cold.',
        `# Caveat (libraries): ${fmtSharePct(facts.breakdown.capturedShare)} captured leaf, ${fmtSharePct(facts.breakdown.externalShare)} external/libraries, ${fmtSharePct(facts.breakdown.unmappedShare)} unmapped (${facts.unmappedScripts} unmapped ${facts.unmappedScripts === 1 ? 'script' : 'scripts'}, ${facts.ambiguousSources} ambiguous ${facts.ambiguousSources === 1 ? 'source' : 'sources'}); route and folder shares use stack-captured time${stackCapturedMs > 0 ? '' : ' (0 ms)'}.`,
        '# Caveat (overhead): Sampling and precise coverage add runtime overhead and can inhibit inlining; absolute ms are indicative while shares and call counts are comparable.',
        '# Tab-separated rows: `route\\tCALLER\\tCALLEE\\tUNION_MS\\tSHARE\\tCALLS\\tNO_IMPORT\\tFILE_PAIRS` then `folder\\tFOLDER\\tSELF_MS\\tSELF_SHARE\\tSTACK_MS\\tSTACK_SHARE\\tCALLS` (`CALLS=-` when coverage missing).',
    );
    for (const r of shownRoutes) {
        const calls = r.calls === null ? '-' : String(r.calls);
        lines.push(
            `route\t${cleanTab(r.callerFolder)}\t${cleanTab(r.calleeFolder)}\t${r.unionMs}\t${fmtSharePct(r.share)}\t${calls}\t${Number(r.noImport)}\t${r.filePairs ?? 0}`,
        );
    }
    for (const f of shownFolders) {
        const calls = f.calls === null || f.calls === undefined ? '-' : String(f.calls);
        lines.push(
            `folder\t${cleanTab(f.folder)}\t${f.selfMs}\t${fmtSharePct(f.selfShare)}\t${f.stackMs ?? 0}\t${fmtSharePct(f.stackShare ?? 0)}\t${calls}`,
        );
    }
    return lines.join('\n') + '\n';
}

export function encodeRuntimeRoutesCards(facts: RuntimeFacts): CardBundle {
    const folderSet = new Set<string>();
    const folderByName = new Map<string, RuntimeFolderFact>();
    for (const f of facts.folders) {
        folderSet.add(f.folder);
        folderByName.set(f.folder, f);
    }
    for (const r of facts.routes) {
        folderSet.add(r.callerFolder);
        folderSet.add(r.calleeFolder);
    }
    for (const fp of facts.filePairs ?? []) {
        folderSet.add(fp.callerFolder);
        folderSet.add(fp.calleeFolder);
    }
    const foldersAlpha = [...folderSet].sort(cmpCi);

    const incRoutes = new Map<string, { dir: 'out' | 'in'; partner: string; route: RuntimeRouteFact }[]>(
        foldersAlpha.map((fn) => [fn, []]),
    );
    for (const r of facts.routes) {
        incRoutes.get(r.callerFolder)?.push({ dir: 'out', partner: r.calleeFolder, route: r });
        incRoutes.get(r.calleeFolder)?.push({ dir: 'in', partner: r.callerFolder, route: r });
    }

    const incPairs = new Map<string, { dir: 'out' | 'in' | 'intra'; pair: RuntimeFilePairFact }[]>(
        foldersAlpha.map((fn) => [fn, []]),
    );
    for (const fp of facts.filePairs ?? []) {
        if (fp.callerFolder === fp.calleeFolder) {
            incPairs.get(fp.callerFolder)?.push({ dir: 'intra', pair: fp });
        } else {
            incPairs.get(fp.callerFolder)?.push({ dir: 'out', pair: fp });
            incPairs.get(fp.calleeFolder)?.push({ dir: 'in', pair: fp });
        }
    }

    const idxLines = [
        `# Runtime-routes folder cards (${foldersAlpha.length} folders; ${facts.routes.length} routes; ${facts.coverageMissing ? 'calls missing' : 'calls present'}). Open cards/<folder>.txt for incident routes and top file pairs with file:line sites.`,
    ];
    const cards: Record<string, string> = {};
    for (const fn of foldersAlpha) {
        idxLines.push(`cards/${fn}.txt\t${fn}`);
        const f = folderByName.get(fn) ?? {
            folder: fn,
            selfMs: 0,
            selfShare: 0,
            stackMs: 0,
            stackShare: 0,
            calls: null,
        };
        const routes = (incRoutes.get(fn) ?? [])
            .slice()
            .sort(
                (a, b) =>
                    b.route.unionMs - a.route.unionMs ||
                    (a.dir === 'out' ? 0 : 1) - (b.dir === 'out' ? 0 : 1) ||
                    cmpCi(a.partner, b.partner),
            );
        const outN = routes.filter((x) => x.dir === 'out').length;
        const inN = routes.length - outN;
        const noImpN = routes.filter((x) => x.route.noImport).length;
        const callsHdr = f.calls === null || f.calls === undefined ? '-' : String(f.calls);
        const lines = [
            `folder=${fn} self_ms=${f.selfMs} self_share=${fmtSharePct(f.selfShare)} stack_ms=${f.stackMs ?? 0} stack_share=${fmtSharePct(f.stackShare ?? 0)} calls=${callsHdr} routes_out=${outN} routes_in=${inN} no_import_routes=${noImpN}`,
        ];
        for (const { dir, partner, route: r } of routes) {
            const calls = r.calls === null ? '-' : String(r.calls);
            lines.push(
                `route\t${dir}\t${cleanTab(partner)}\tunion_ms=${r.unionMs}\tshare=${fmtSharePct(r.share)}\tcalls=${calls}\tno_import=${Number(r.noImport)}\tfile_pairs=${r.filePairs ?? 0}`,
            );
        }
        const pairs = (incPairs.get(fn) ?? [])
            .slice()
            .sort(
                (a, b) =>
                    b.pair.unionMs - a.pair.unionMs ||
                    cmpCi(a.pair.callerFile, b.pair.callerFile) ||
                    cmpCi(a.pair.calleeFile, b.pair.calleeFile),
            )
            .slice(0, 20);
        for (const { dir, pair: fp } of pairs) {
            const calls = fp.calls === null ? '-' : String(fp.calls);
            const site = fp.line ? `${fp.callerFile}:${fp.line}` : fp.callerFile;
            lines.push(
                `pair\t${dir}\t${cleanTab(site)}\t${cleanTab(fp.calleeFile)}\tunion_ms=${fp.unionMs}\tshare=${fmtSharePct(fp.share)}\tcalls=${calls}\tno_import=${Number(fp.noImport)}`,
            );
        }
        cards[fn] = lines.join('\n') + '\n';
    }
    return { index: idxLines.join('\n') + '\n', cards };
}

const fmtOptSharePct = (v: number | null): string => (v === null ? '-' : fmtSharePct(v));
const fmtOptDeltaPp = (v: number | null): string => {
    if (v === null) return '-';
    const pp = v * 100;
    return `${pp >= 0 ? '+' : ''}${pp.toFixed(1)}pp`;
};
const fmtOptNum = (v: number | null): string => (v === null ? '-' : String(v));

export function selectRuntimeDeltaRows(
    facts: RuntimeDeltaFacts,
    topRoutes = RUNTIME_TOP_ROUTES,
    topFolders = RUNTIME_TOP_FOLDERS,
): { routes: RuntimeDeltaRouteFact[]; folders: RuntimeDeltaFolderFact[] } {
    const floor = facts.threshold.minShareFloor;
    return {
        routes: partitionDeltaRows(facts.routes, (r) => Math.max(r.baseShare ?? 0, r.headShare), floor, topRoutes)
            .shown,
        folders: partitionDeltaRows(
            facts.folders,
            (f) => Math.max(f.baseSelfShare ?? 0, f.headSelfShare),
            floor,
            topFolders,
        ).shown,
    };
}

export function encodeRuntimeDeltaText(
    facts: RuntimeDeltaFacts,
    topRoutes = RUNTIME_TOP_ROUTES,
    topFolders = RUNTIME_TOP_FOLDERS,
): string {
    const headRev = (facts.headRevision ?? 'head').slice(0, 9);
    const baseRev = (facts.baseRevision ?? 'base').slice(0, 9);
    const { routes: shownRoutes, folders: shownFolders } = selectRuntimeDeltaRows(facts, topRoutes, topFolders);
    const heading =
        facts.mode === 'snapshot'
            ? `# Runtime delta (snapshot) at ${headRev} (${facts.folderDepth}-level folders): ${facts.claimNote}; ${facts.routes.length} routes (showing ${shownRoutes.length}), ${facts.folders.length} active folders (showing ${shownFolders.length}).`
            : `# Runtime delta ${baseRev} -> ${headRev} (${facts.folderDepth}-level folders): ${facts.claimNote}; ${facts.routes.length} routes (showing ${shownRoutes.length}), ${facts.folders.length} active folders (showing ${shownFolders.length}).`;

    const lines: string[] = [heading];
    for (const st of facts.statusLines) {
        lines.push(`# ${cleanTab(st)}`);
    }
    lines.push(
        '# Caveat (window): Times and calls reflect the profiled windows only; code not reached is not proven cold.',
        `# Caveat (libraries): Head ${fmtSharePct(facts.headProfile.capturedShare)} captured leaf, ${fmtSharePct(facts.headProfile.externalShare)} external${facts.baseProfile ? `; Base ${fmtSharePct(facts.baseProfile.capturedShare)} captured leaf, ${fmtSharePct(facts.baseProfile.externalShare)} external` : ''}.`,
        '# Caveat (overhead): Sampling and precise coverage slow execution; comparisons use shares rather than absolute ms.',
        '# Tab-separated rows: `route\\tCALLER\\tCALLEE\\tPRESENCE\\tVERDICT\\tBASE_SHARE\\tHEAD_SHARE\\tDELTA\\tBASE_MS\\tHEAD_MS\\tBASE_CALLS\\tHEAD_CALLS\\tNO_IMPORT` then `folder\\tFOLDER\\tPRESENCE\\tVERDICT\\tBASE_SELF_SHARE\\tHEAD_SELF_SHARE\\tDELTA\\tBASE_SELF_MS\\tHEAD_SELF_MS\\tBASE_CALLS\\tHEAD_CALLS`.',
    );
    for (const r of shownRoutes) {
        lines.push(
            `route\t${cleanTab(r.callerFolder)}\t${cleanTab(r.calleeFolder)}\t${r.presence}\t${r.verdict}\t${fmtOptSharePct(r.baseShare)}\t${fmtSharePct(r.headShare)}\t${fmtOptDeltaPp(r.shareDelta)}\t${fmtOptNum(r.baseUnionMs)}\t${r.headUnionMs}\t${fmtOptNum(r.baseCalls)}\t${fmtOptNum(r.headCalls)}\t${Number(r.noImport)}`,
        );
    }
    for (const f of shownFolders) {
        lines.push(
            `folder\t${cleanTab(f.folder)}\t${f.presence}\t${f.verdict}\t${fmtOptSharePct(f.baseSelfShare)}\t${fmtSharePct(f.headSelfShare)}\t${fmtOptDeltaPp(f.selfShareDelta)}\t${fmtOptNum(f.baseSelfMs)}\t${f.headSelfMs}\t${fmtOptNum(f.baseCalls)}\t${fmtOptNum(f.headCalls)}`,
        );
    }
    return lines.join('\n') + '\n';
}

export function encodeRuntimeDeltaCards(facts: RuntimeDeltaFacts): CardBundle {
    const folderSet = new Set<string>();
    const folderByName = new Map<string, RuntimeDeltaFolderFact>();
    for (const f of facts.folders) {
        folderSet.add(f.folder);
        folderByName.set(f.folder, f);
    }
    for (const r of facts.routes) {
        folderSet.add(r.callerFolder);
        folderSet.add(r.calleeFolder);
    }
    const foldersAlpha = [...folderSet].sort(cmpCi);
    const incRoutes = new Map<string, { dir: 'out' | 'in'; partner: string; route: RuntimeDeltaRouteFact }[]>(
        foldersAlpha.map((fn) => [fn, []]),
    );
    for (const r of facts.routes) {
        incRoutes.get(r.callerFolder)?.push({ dir: 'out', partner: r.calleeFolder, route: r });
        incRoutes.get(r.calleeFolder)?.push({ dir: 'in', partner: r.callerFolder, route: r });
    }

    const idxLines = [
        `# Runtime-delta folder cards (${facts.mode}; ${foldersAlpha.length} folders; ${facts.routes.length} routes; ${facts.claimNote}).`,
    ];
    const cards: Record<string, string> = {};
    for (const fn of foldersAlpha) {
        idxLines.push(`cards/${fn}.txt\t${fn}`);
        const f = folderByName.get(fn);
        const routes = incRoutes.get(fn) ?? [];
        const lines = [
            f
                ? `folder=${fn} presence=${f.presence} verdict=${f.verdict} base_self_share=${fmtOptSharePct(f.baseSelfShare)} head_self_share=${fmtSharePct(f.headSelfShare)} delta=${fmtOptDeltaPp(f.selfShareDelta)} base_calls=${fmtOptNum(f.baseCalls)} head_calls=${fmtOptNum(f.headCalls)}`
                : `folder=${fn} presence=both verdict=${facts.mode === 'snapshot' ? 'snapshot' : 'within-noise'} base_self_share=${facts.mode === 'snapshot' ? '-' : '0.0%'} head_self_share=0.0% delta=${facts.mode === 'snapshot' ? '-' : '+0.0pp'} base_calls=- head_calls=-`,
        ];
        for (const { dir, partner, route: r } of routes) {
            lines.push(
                `route\t${dir}\t${cleanTab(partner)}\tpresence=${r.presence}\tverdict=${r.verdict}\tbase_share=${fmtOptSharePct(r.baseShare)}\thead_share=${fmtSharePct(r.headShare)}\tdelta=${fmtOptDeltaPp(r.shareDelta)}\tno_import=${Number(r.noImport)}`,
            );
        }
        cards[fn] = lines.join('\n') + '\n';
    }
    return { index: idxLines.join('\n') + '\n', cards };
}
