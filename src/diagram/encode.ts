// @feature authored-module-diagrams

import type { ArrowCheck, DiagramsData, LinkCount, OmittedLink, ResolvedBox, ResolvedDiagram } from './model';

// @topic mermaid-diagram-checking
/** An agent-facing form of one resolved diagram; another encoder can replace this one without touching resolution. */
export interface DiagramEncoder {
    version: string;
    overview(data: DiagramsData, diagram: ResolvedDiagram): string;
    box(data: DiagramsData, diagram: ResolvedDiagram, box: ResolvedBox): string;
}

const short = (digest: string) => digest.replace(/^sha256:/, '').slice(0, 12);
const revision = (data: DiagramsData) => (data.revision ? short(data.revision) : data.label);
const kinds = (k: string[]) => k.join('/');
const line = (label: string, items: string[]) => (items.length ? [`- **${label}**: ${items.join(', ')}`] : []);

function header(data: DiagramsData, d: ResolvedDiagram, slice: string) {
    return `<!-- archlens:diagram id="${d.id}" slice="${slice}" rev="${revision(data)}" links="sha256:${short(d.links.hash)}" encoder="${compactText.version}" -->`;
}
function arrow(a: ArrowCheck) {
    const name = `${a.from}->${a.to} ${a.kind}${a.stated ? '' : '?'}${a.purpose ? ` "${a.purpose}"` : ''}`;
    if (a.status === 'backed') {
        const direction = a.codeDirection === 'reverse' ? ` (${a.to} extends ${a.from})` : '';
        const via = a.viaCopies ? ` ${a.viaCopies} via worker copy` : '';
        return `${name}[${a.edges}${via}]${direction}`;
    }
    if (a.status === 'not-checkable') return `${name} (${a.reason})`;
    const opposite = a.opposite?.edges ? `; ${a.opposite.edges} opposite: ${kinds(a.opposite.kinds)}` : '';
    return `${name} (0${opposite}${a.reason ? '; ' + a.reason : ''})`;
}
const link = (o: OmittedLink) =>
    `${o.from}->${o.to}[${o.edges} ${kinds(o.kinds)}${o.viaCopies ? `, ${o.viaCopies} via worker copy` : ''}]`;
const sites = (l: LinkCount) => (l.samples.length ? ': ' + l.samples.map((s) => `${s.file}:${s.line}`).join(' ') : '');

/** Collapses a folder with at least three uncovered files under the scope's literal prefix into one entry. */
function grouped(files: string[], patterns: string[]) {
    const literal = patterns[0]?.split(/[*?[{]/)[0] ?? '',
        root = literal.slice(0, literal.lastIndexOf('/') + 1);
    const folders = new Map<string, number>();
    for (const f of files) {
        const rest = f.startsWith(root) ? f.slice(root.length) : f;
        if (rest.includes('/')) folders.set(rest.split('/')[0]!, (folders.get(rest.split('/')[0]!) ?? 0) + 1);
    }
    const entries = files.map((f) => {
        const rest = f.startsWith(root) ? f.slice(root.length) : f,
            folder = rest.split('/')[0]!;
        return rest.includes('/') && folders.get(folder)! >= 3 ? `${folder}/**(${folders.get(folder)}f)` : rest;
    });
    return [...new Set(entries)];
}
function boxSummary(b: ResolvedBox) {
    if (b.kind === 'package') return `${b.id}=[pkg:${b.packages.join('|')}]`;
    if (b.kind === 'concept') return `${b.id}=[concept]`;
    if (b.kind === 'unlinked') return `${b.id}=[no links]`;
    return `${b.id}(${b.files.length}f${b.tests ? ` +${b.tests}t` : ''})`;
}
function premises(data: DiagramsData) {
    const copies = data.premises.workerCopies.map(
        (p) => `worker copies ${p.directory} -> ${p.sourceRoot} (${p.mapped} mapped, ${p.unmapped.length} unmapped)`,
    );
    const { packages, files } = data.premises.helperFolds;
    const folds = packages.length || files.length ? [`helper folds ${[...packages, ...files].join(' ')}`] : [];
    return line('Premises (trusted configuration)', [...copies, ...folds]);
}

// @topic mermaid-diagram-checking
export const compactText: DiagramEncoder = {
    version: 'compact-text/1',
    overview(data, d) {
        const by = (status: ArrowCheck['status']) => d.arrows.filter((a) => a.status === status).map(arrow);
        const backed = by('backed'),
            visible = d.omitted.filter((o) => !o.folded),
            folded = d.omitted.length - visible.length;
        const where = d.doc ? `${d.doc.path}:${d.doc.line}` : 'no diagram read';
        const gaps = d.boxes.filter((b) => b.unresolvedCalls).map((b) => `${b.id} ${b.unresolvedCalls}`);
        return [
            header(data, d, 'overview'),
            `## Diagram ${d.id} (${where} @ ${revision(data)})`,
            ...line(`Boxes (${d.boxes.length})`, d.boxes.map(boxSummary)),
            ...line(`Backed (${backed.length}/${d.arrows.length})`, backed),
            ...line('No captured edge', by('no-edge')),
            ...line('Not checkable', by('not-checkable')),
            ...(d.arrows.some((a) => !a.stated) ? ['- kind? = not stated in the links file; checked as uses'] : []),
            ...(d.omitted.length
                ? [
                      `- **Omitted links (${d.omitted.length} pairs${folded ? `; ${folded} type-only child-to-parent folded` : ''})**${visible.length ? ': ' + visible.map(link).join(', ') : ''}`,
                  ]
                : []),
            ...line(
                `Uncovered in ${d.scope.patterns.join(' ')} (${d.scope.uncovered.length}/${d.scope.files} prod files)`,
                grouped(d.scope.uncovered, d.scope.patterns),
            ),
            ...line(
                'Matched by several boxes (unassigned)',
                d.overlaps.map((o) => `${o.file}{${o.boxes.join('|')}}`),
            ),
            ...line('Gaps: unresolved calls', gaps),
            ...line(
                'Folded helpers',
                d.helpers.map((h) => `${h.target}[${h.edges}]`),
            ),
            ...premises(data),
            ...line(
                'Mermaid not read',
                d.notRead.map((n) => `L${n.line} \`${n.text}\``),
            ),
            ...line('Links problems', d.problems),
        ].join('\n');
    },
    box(data, d, b) {
        const out = d.arrows.filter((a) => a.from === b.id),
            into = d.arrows.filter((a) => a.to === b.id);
        const omittedOut = d.omitted.filter((o) => o.from === b.id),
            omittedIn = d.omitted.filter((o) => o.to === b.id);
        const covers =
            b.kind === 'package'
                ? `package ${b.packages.join(', ')}`
                : `${[...b.patterns, ...b.packages.map((p) => 'pkg:' + p)].join(', ') || b.kind} -> ${b.files.length} prod files${b.tests ? ` (+${b.tests} tests)` : ''}${b.generated ? ` (+${b.generated} generated)` : ''}`;
        return [
            header(data, d, 'box:' + b.id),
            `## Box ${b.id} "${b.label}" (${d.id} @ ${revision(data)})`,
            `- **Covers**: ${covers}`,
            ...(b.note ? [`- **Note**: ${b.note}`] : []),
            ...line('Files', b.files),
            ...line(
                'Declarations',
                b.symbols.map((s) =>
                    s.site
                        ? `${s.name}@${s.site.file}:${s.site.line}${s.status === 'found' ? '' : ` ${s.status}`}`
                        : `${s.name} ${s.status}`,
                ),
            ),
            ...line(
                'Most used from other boxes',
                b.top.map((t) => `${t.name}[${t.incoming}]`),
            ),
            ...line(
                'Arrows out',
                out.map((a) => arrow(a) + sites(a)),
            ),
            ...line(
                'Arrows in',
                into.map((a) => arrow(a) + sites(a)),
            ),
            ...line(
                'Omitted out',
                omittedOut.map((o) => link(o) + (o.folded ? ' folded' : '') + sites(o)),
            ),
            ...line(
                'Omitted in',
                omittedIn.map((o) => link(o) + (o.folded ? ' folded' : '') + sites(o)),
            ),
            ...(b.unresolvedCalls ? [`- **Gaps**: ${b.unresolvedCalls} unresolved calls`] : []),
        ].join('\n');
    },
};
