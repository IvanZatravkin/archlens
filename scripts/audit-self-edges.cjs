#!/usr/bin/env node
/** Hand-selected source-grounded expectations; not a precision/recall benchmark. */
const fs = require('node:fs'),
    path = require('node:path'),
    assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..');
const data = JSON.parse(fs.readFileSync(path.join(root, 'out/atlas-self/atlas.json'), 'utf8'));
const r = data.review;
const expected = [
    ['src/atlas-viewer/state.ts', 'AtlasState.select', 'src/atlas-viewer/state.ts', 'AtlasState.openPath'],
    ['src/atlas-viewer/state.ts', 'AtlasState.select', 'src/atlas/index.ts', 'AtlasIndex.query'],
    ['src/atlas-viewer/state.ts', 'AtlasState.back', 'src/atlas-viewer/state.ts', 'AtlasState.openPath'],
    ['src/atlas-viewer/state.ts', 'AtlasState.inspectEdge', 'src/atlas/index.ts', 'occurrences'],
    ['src/atlas-viewer/app.ts', 'select', 'src/atlas-viewer/state.ts', 'AtlasState.select'],
    ['src/atlas-viewer/app.ts', 'select', 'src/atlas/index.ts', 'AtlasIndex.moduleFor'],
    ['src/atlas-viewer/app.ts', 'select', 'src/atlas-viewer/app.ts', 'refresh'],
    ['src/atlas-viewer/app.ts', 'refresh', 'src/atlas-viewer/app.ts', 'renderChrome'],
    ['src/atlas-viewer/app.ts', 'refresh', 'src/atlas-viewer/inspector.ts', 'renderInspector'],
    ['src/atlas-viewer/app.ts', 'refresh', 'src/atlas/projection.ts', 'project'],
    ['src/atlas-viewer/app.ts', 'refresh', 'src/atlas-viewer/layout.ts', 'LayoutService.run'],
    ['src/atlas-viewer/app.ts', 'refresh', 'src/atlas-viewer/map.ts', 'AtlasMap.set'],
    ['src/atlas-viewer/app.ts', 'refresh', 'src/atlas-viewer/map.ts', 'AtlasMap.focusSelection'],
    ['src/atlas-viewer/map.ts', 'AtlasMap.draw', 'src/atlas/index.ts', 'AtlasIndex.accepts'],
    ['src/atlas-viewer/map.ts', 'AtlasMap.draw', 'src/atlas/index.ts', 'sites'],
    ['src/atlas-viewer/map.ts', 'AtlasMap.draw', 'src/atlas/index.ts', 'AtlasIndex.depth'],
    ['src/atlas/index.ts', 'AtlasIndex.query', 'src/atlas/index.ts', 'AtlasIndex.accepts'],
    ['src/atlas/index.ts', 'AtlasIndex.query', 'src/atlas/index.ts', 'AtlasIndex.moduleFor'],
    ['src/atlas/index.ts', 'AtlasIndex.query', 'src/atlas/index.ts', 'sites'],
    ['src/cli/atlas.ts', 'main', 'src/core/analyze.ts', 'analyze'],
    ['src/cli/atlas.ts', 'main', 'src/core/diff.ts', 'compare'],
    ['src/cli/atlas.ts', 'main', 'src/atlas/report.ts', 'atlasData'],
    ['src/cli/atlas.ts', 'main', 'src/atlas/report.ts', 'renderAtlasHtml'],
    ['src/cli/atlas.ts', 'main', 'src/core/snapshots.ts', 'readGit'],
    ['src/cli/atlas.ts', 'main', 'src/core/snapshots.ts', 'readDirectory'],
];
const results = [];
for (const [sourceFile, sourceName, targetFile, targetName] of expected) {
    const source = r.nodes.find((n) => n.file === sourceFile && n.qualifiedName === sourceName),
        target = r.nodes.find((n) => n.file === targetFile && n.qualifiedName === targetName);
    assert(source && target, 'Missing declaration ' + sourceName + ' → ' + targetName);
    const edge = r.edges.find((e) => e.source === source.id && e.target === target.id && e.kind === 'call' && e.after);
    assert(edge, 'Missing expected call ' + sourceName + ' → ' + targetName);
    assert(edge.after.occurrences.length, 'No source occurrence');
    const sites = edge.after.occurrences.map((o) => {
        const loc = o.location,
            text = r.sources.head[loc.file],
            span = text.slice(loc.start, loc.end);
        assert(span.trim().length > 0);
        assert(loc.file === sourceFile);
        assert(loc.line >= source.after.location.line && loc.endLine <= source.after.location.endLine);
        return { file: loc.file, line: loc.line, exactSource: span };
    });
    results.push({ source: sourceName, target: targetName, kind: 'call', passed: true, sites });
}
const report = {
    scope: '25 intentionally selected, source-grounded call expectations in the complete authored ArchLens snapshot. This is not an independent reviewer experiment or an exhaustive precision/recall estimate.',
    revision: r.head.revision,
    checked: results.length,
    results,
};
fs.mkdirSync(path.join(root, 'evidence/v021'), { recursive: true });
fs.writeFileSync(path.join(root, 'evidence/v021/self-edge-audit.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify({ checked: results.length, passed: results.filter((x) => x.passed).length }));
