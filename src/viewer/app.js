/* ArchLens viewer. No imports, remote resources, eval, or execution of source under review. */
(() => {
    'use strict';
    const R = JSON.parse(document.getElementById('report-data').textContent);
    const $ = (id) => document.getElementById(id);
    const el = (tag, text, cls) => {
        const n = document.createElement(tag);
        if (text !== undefined) n.textContent = text;
        if (cls) n.className = cls;
        return n;
    };
    const svgEl = (tag, attrs = {}) => {
        const n = document.createElementNS('http://www.w3.org/2000/svg', tag);
        for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
        return n;
    };
    const nodes = new Map(R.nodes.map((n) => [n.id, n]));
    const edges = new Map(R.edges.map((e) => [e.id, e]));
    const diagrams = new Map(R.diagrams.map((d) => [d.level, d]));
    const state = {
        level: 'files',
        revision: 'delta',
        tab: 'findings',
        search: '',
        selected: null,
        focus: false,
        finding: null,
        edge: null,
        tx: 0,
        ty: 0,
        scale: 1,
        limit: 150,
    };
    let notes = {},
        storageAvailable = true;
    const storageKey = 'archlens-review-v1:' + R.fingerprint;
    const REVIEW_BACKUP_LIMIT = 2000000;
    try {
        const stored = JSON.parse(localStorage.getItem(storageKey) || '{}');
        if (stored && typeof stored === 'object' && !Array.isArray(stored)) notes = stored;
    } catch {
        storageAvailable = false;
    }
    function notify(text) {
        $('toast').textContent = text;
        $('toast').classList.add('visible');
        clearTimeout(notify.timer);
        notify.timer = setTimeout(() => $('toast').classList.remove('visible'), 3500);
    }
    function saveNotes() {
        try {
            localStorage.setItem(storageKey, JSON.stringify(notes));
        } catch {
            storageAvailable = false;
            notify('Browser storage unavailable. Export review to keep your notes.');
        }
        updateProgress();
    }
    function updateProgress() {
        const reviewed = R.findings.filter((f) => notes[f.id]?.reviewed).length;
        $('progress-count').textContent = `${reviewed} / ${R.findings.length} reviewed`;
        $('progress-detail').textContent = storageAvailable
            ? 'Notes saved in this browser'
            : 'Export to preserve notes';
    }
    function download(name, body, type = 'application/json') {
        const blob = new Blob([body], { type });
        const url = URL.createObjectURL(blob);
        const a = el('a');
        a.href = url;
        a.download = name;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
    const basename = (s) => s.split('/').pop();
    function truncate(s, length) {
        return s.length <= length ? s : s.slice(0, length - 1) + '…';
    }
    function badge(text, kind) {
        return el('span', text, 'badge ' + kind);
    }
    function linkButton(text, callback, cls = 'relation') {
        const b = el('button', text, cls);
        b.addEventListener('click', callback);
        return b;
    }
    function findDiagramNode(id) {
        return diagrams.get(state.level).nodes.find((n) => n.memberIds.includes(id));
    }
    function select(id, finding = null, edge = null) {
        state.selected = id;
        if (!id) state.focus = false;
        state.finding = finding;
        state.edge = edge;
        renderQueue();
        renderGraph();
        renderInspector();
    }
    function getMembers(n) {
        return n.memberIds.map((id) => nodes.get(id)).filter(Boolean);
    }
    function focusIds() {
        if (!state.focus || !state.selected) return null;
        const d = diagrams.get(state.level),
            current = findDiagramNode(state.selected);
        if (!current) return null;
        const ids = new Set([current.id]);
        for (const e of d.edges)
            if (e.source === current.id || e.target === current.id) {
                ids.add(e.source);
                ids.add(e.target);
            }
        return ids;
    }
    function nodeVisible(n) {
        const focus = focusIds();
        if (focus && !focus.has(n.id)) return false;
        const members = getMembers(n);
        if (!$('show-tests').checked && members.every((m) => m.test)) return false;
        if (!$('show-generated').checked && members.every((m) => m.generated)) return false;
        if (!$('show-context').checked && n.status === 'unchanged') return false;
        if (state.revision === 'base' && members.every((m) => !m.before)) return false;
        if (state.revision === 'head' && members.every((m) => !m.after)) return false;
        return true;
    }
    function edgeVisible(e) {
        if (
            (state.revision === 'base' && e.status === 'added') ||
            (state.revision === 'head' && e.status === 'removed')
        )
            return false;
        const kind = $('edge-kind').value;
        return kind === 'all' || e.memberIds.some((id) => edgeKindMatches(edges.get(id)?.kind, kind));
    }
    function edgeKindMatches(edgeKind, filter) {
        return filter === 'runtime'
            ? ['import', 'reexport'].includes(edgeKind)
            : filter === 'type'
              ? ['type-import', 'type-reference'].includes(edgeKind)
              : filter === 'calls'
                ? ['call', 'construct'].includes(edgeKind)
                : filter === 'all'
                  ? true
                  : ['reference', 'jsx', 'heritage'].includes(edgeKind);
    }
    function renderGraph() {
        const d = diagrams.get(state.level),
            root = $('viewport');
        root.replaceChildren();
        const shown = new Set(d.nodes.filter(nodeVisible).map((n) => n.id));
        const selectedDiagram = state.selected ? findDiagramNode(state.selected) : null;
        const connected = new Set(selectedDiagram ? [selectedDiagram.id] : []);
        if (selectedDiagram)
            for (const e of d.edges)
                if (e.source === selectedDiagram.id || e.target === selectedDiagram.id) {
                    connected.add(e.source);
                    connected.add(e.target);
                }
        for (const e of d.edges) {
            if (!shown.has(e.source) || !shown.has(e.target) || !edgeVisible(e) || !e.points.length) continue;
            const kind = $('edge-kind').value;
            const members = e.memberIds
                .map((id) => edges.get(id))
                .filter((item) => item && edgeKindMatches(item.kind, kind));
            const kinds = [...new Set(members.map((item) => item.kind))];
            const p = e.points.map((point, i) => `${i ? 'L' : 'M'}${point.x},${point.y}`).join(' ');
            const selected = e.memberIds.includes(state.edge);
            const near = !selectedDiagram || e.source === selectedDiagram.id || e.target === selectedDiagram.id;
            const line = svgEl('path', {
                d: p,
                class: `graph-edge ${e.status}${selected ? ' selected' : ''}${near ? '' : ' dimmed'}`,
                'marker-end': 'url(#arrow)',
            });
            const hit = svgEl('path', {
                d: p,
                class: 'edge-hit',
                tabindex: '0',
                role: 'button',
                'aria-label': `${e.status} ${kinds.join(', ')} relationship`,
                'data-edge': e.id,
            });
            const title = svgEl('title');
            title.textContent = `${e.status} · ${kinds.join(', ')} · ${members.length} observed edges`;
            hit.append(title);
            const activate = () => {
                const item = members[0];
                select(item.source, null, item.id);
            };
            hit.addEventListener('click', activate);
            hit.addEventListener('keydown', (event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    activate();
                }
            });
            root.append(line, hit);
        }
        for (const n of d.nodes) {
            if (!shown.has(n.id)) continue;
            const isSelected = selectedDiagram?.id === n.id;
            const g = svgEl('g', {
                transform: `translate(${n.x},${n.y})`,
                class: `graph-node ${n.status}${isSelected ? ' selected' : ''}${selectedDiagram && !connected.has(n.id) ? ' dimmed' : ''}`,
                tabindex: '0',
                role: 'button',
                'data-node': n.id,
                'aria-label': `${n.label}, ${n.status}`,
            });
            g.append(svgEl('rect', { class: 'card', width: n.width, height: n.height, rx: 9 }));
            const status = svgEl('text', { x: 14, y: 19, class: `node-status status-${n.status}` });
            status.textContent = n.status.toUpperCase() + (n.count ? ` · ${n.count} Δ` : '');
            const label = svgEl('text', { x: 14, y: 42 });
            label.textContent = truncate(n.label, 34);
            const detail = svgEl('text', { x: 14, y: 65, class: 'node-detail' });
            detail.textContent = truncate(n.detail, 43);
            const title = svgEl('title');
            title.textContent = n.label + '\n' + n.detail;
            g.append(status, label, detail, title);
            const activate = () => {
                const members = getMembers(n).filter((m) =>
                    state.revision === 'base' ? m.before : state.revision === 'head' ? m.after : true,
                );
                select(
                    (
                        members.find((m) => m.kind === 'file') ||
                        members.find((m) => m.status !== 'unchanged') ||
                        members[0]
                    ).id,
                );
            };
            g.addEventListener('click', activate);
            g.addEventListener('keydown', (event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    activate();
                }
            });
            root.append(g);
        }
        $('focus-selection').disabled = !selectedDiagram;
        $('focus-selection').setAttribute('aria-pressed', String(state.focus));
        applyTransform();
        $('empty-graph').hidden = shown.size > 0;
        $('graph-foot').textContent =
            `${shown.size} / ${d.nodes.length} nodes shown · ${d.omitted ? d.omitted + ' additional nodes omitted by diagram cap · ' : ''}${state.selected && !selectedDiagram ? 'Selected evidence is outside this diagram. ' : ''}Scroll to zoom · drag to pan · F to fit`;
    }
    function applyTransform() {
        $('viewport').setAttribute('transform', `translate(${state.tx},${state.ty}) scale(${state.scale})`);
    }
    function fit() {
        const d = diagrams.get(state.level),
            rect = $('graph').getBoundingClientRect();
        const shown = state.focus ? d.nodes.filter(nodeVisible) : d.nodes;
        const x = shown.length ? Math.min(...shown.map((n) => n.x)) : 0,
            y = shown.length ? Math.min(...shown.map((n) => n.y)) : 0;
        const width = shown.length ? Math.max(...shown.map((n) => n.x + n.width)) - x : 1;
        const height = shown.length ? Math.max(...shown.map((n) => n.y + n.height)) - y : 1;
        state.scale = Math.max(
            0.05,
            Math.min((rect.width - 60) / Math.max(width, 1), (rect.height - 70) / Math.max(height, 1), 1.2),
        );
        state.tx = (rect.width - width * state.scale) / 2 - x * state.scale;
        state.ty = (rect.height - height * state.scale) / 2 - y * state.scale;
        applyTransform();
    }
    function zoom(factor, x, y) {
        const rect = $('graph').getBoundingClientRect();
        x = x ?? rect.width / 2;
        y = y ?? rect.height / 2;
        const old = state.scale;
        state.scale = Math.min(4, Math.max(0.025, old * factor));
        state.tx = x - ((x - state.tx) * state.scale) / old;
        state.ty = y - ((y - state.ty) * state.scale) / old;
        applyTransform();
    }
    function setLevel(level) {
        state.level = level;
        for (const b of document.querySelectorAll('[data-level]')) {
            b.classList.toggle('active', b.dataset.level === level);
            b.setAttribute('aria-pressed', String(b.dataset.level === level));
        }
        renderGraph();
        fit();
    }
    function queueItem(title, subtitle, type, onClick, selected, reviewed) {
        const b = linkButton('', onClick, 'queue-item' + (selected ? ' selected' : ''));
        b.append(badge(type, type));
        if (reviewed) b.append(el('span', '✓', 'reviewed-mark'));
        b.append(el('b', title), el('small', subtitle));
        return b;
    }
    function renderQueue() {
        const queue = $('queue');
        queue.replaceChildren();
        const query = state.search.toLowerCase();
        if (query) {
            const found = R.nodes.filter(
                (n) => n.kind !== 'file' && (n.qualifiedName + ' ' + n.file).toLowerCase().includes(query),
            );
            queue.append(el('div', `${found.length} matching symbols`, 'queue-head'));
            for (const n of found.slice(0, state.limit))
                queue.append(
                    queueItem(
                        n.qualifiedName,
                        n.file,
                        n.status,
                        () => {
                            if (state.level === 'modules') setLevel('files');
                            select(n.id);
                        },
                        state.selected === n.id,
                    ),
                );
            const files = R.files.filter((f) => f.path.toLowerCase().includes(query));
            if (files.length) queue.append(el('div', `${files.length} matching files`, 'queue-head'));
            for (const f of files.slice(0, 50))
                queue.append(
                    queueItem(
                        basename(f.path),
                        f.path,
                        f.status,
                        () => select(`${f.previousPath || f.path}#file`),
                        state.selected === `${f.previousPath || f.path}#file`,
                    ),
                );
            if (found.length > state.limit)
                queue.append(
                    linkButton('Show 150 more', () => {
                        state.limit += 150;
                        renderQueue();
                    }),
                );
            if (!found.length && !files.length)
                queue.append(el('p', 'No matches. Try a filename or symbol name.', 'empty'));
            return;
        }
        if (state.tab === 'findings') {
            queue.append(el('div', `${R.findings.length} prompts · not automatic verdicts`, 'queue-head'));
            for (const f of R.findings.slice(0, state.limit))
                queue.append(
                    queueItem(
                        f.title,
                        f.evidence[0] ? `${basename(f.evidence[0].file)}:${f.evidence[0].line}` : f.kind,
                        f.severity,
                        () => select(f.nodeIds[0], f.id),
                        state.finding === f.id,
                        notes[f.id]?.reviewed,
                    ),
                );
            if (!R.findings.length)
                queue.append(
                    el(
                        'p',
                        'No configured findings. This is not a correctness or completeness verdict. Explore changed files and coverage.',
                        'empty',
                    ),
                );
            if (R.findings.length > state.limit)
                queue.append(
                    linkButton('Show 150 more', () => {
                        state.limit += 150;
                        renderQueue();
                    }),
                );
        } else if (state.tab === 'files') {
            const files = [...R.files].sort(
                (a, b) => (a.status === 'unchanged') - (b.status === 'unchanged') || a.path.localeCompare(b.path),
            );
            queue.append(el('div', `${files.length} analyzed files · changed first`, 'queue-head'));
            for (const f of files.slice(0, state.limit))
                queue.append(
                    queueItem(
                        basename(f.path),
                        (f.formattingOnly ? 'Trivia-only · ' : '') + f.path,
                        f.status,
                        () => select(`${f.previousPath || f.path}#file`),
                        state.selected === `${f.previousPath || f.path}#file`,
                    ),
                );
            if (files.length > state.limit)
                queue.append(
                    linkButton('Show 150 more', () => {
                        state.limit += 150;
                        renderQueue();
                    }),
                );
        } else renderCoverage(queue);
    }
    function renderCoverage(queue) {
        queue.append(el('div', 'KNOWN SCOPE / EXPLICIT UNKNOWN', 'queue-head'));
        const counts = [
            [
                R.head.metrics.files,
                'analyzed source files',
                R.head.scope === 'repository'
                    ? 'Tracked Git snapshot; not tsconfig include selection.'
                    : 'Subset only. Not a full-repository assessment.',
            ],
            [
                `${R.head.metrics.resolvedCalls} / ${R.head.metrics.calls}`,
                'call sites resolved to project declarations',
                'Other calls may be library, dynamic, or missing declarations.',
            ],
            [
                R.unknowns.head.filter((u) => u.kind === 'unresolved-import').length,
                'unresolved local imports',
                'Missing source/configuration is visible, not silently ignored.',
            ],
            [
                R.unknowns.head.filter((u) => u.kind === 'external-import').length,
                'external or unclassified imports',
                'Not included in the dependency map.',
            ],
            [
                R.unknowns.head.filter((u) => u.kind === 'dynamic-boundary').length,
                'dynamic routing sites',
                'Events, messages and reactive callbacks need separate reasoning.',
            ],
            [
                R.head.diagnostics.length,
                'syntax / configuration diagnostics',
                R.head.diagnostics.slice(0, 4).join('\n') || 'Not a full tsc semantic typecheck.',
            ],
        ];
        for (const [value, label, detail] of counts) {
            const div = el('div', undefined, 'coverage-row');
            div.append(el('b', String(value)), el('div', label), el('small', detail));
            queue.append(div);
        }
        queue.append(
            linkButton('Show limitations', () => {
                select(null);
                $('inspector-content').scrollTop = 0;
            }),
        );
        queue.append(el('div', 'UNRESOLVED LOCAL IMPORTS', 'queue-head'));
        for (const u of R.unknowns.head.filter((x) => x.kind === 'unresolved-import').slice(0, 40))
            queue.append(linkButton(`${u.file}:${u.line} → ${u.detail}`, () => select(`${u.file}#file`)));
    }
    // Bounded LCS, with an explicit fallback for long sources. This is supporting evidence, not the main review UI.
    function lineDiff(before, after, startBefore = 1, startAfter = 1) {
        const a = before ? before.split('\n') : [],
            b = after ? after.split('\n') : [];
        if (a.length * b.length > 300000)
            return [
                ...a.map((text, i) => ({ type: 'del', text, old: i + startBefore })),
                ...b.map((text, i) => ({ type: 'add', text, new: i + startAfter })),
            ];
        const matrix = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
        for (let i = a.length - 1; i >= 0; i--)
            for (let j = b.length - 1; j >= 0; j--)
                matrix[i][j] = a[i] === b[j] ? 1 + matrix[i + 1][j + 1] : Math.max(matrix[i + 1][j], matrix[i][j + 1]);
        const out = [];
        let i = 0,
            j = 0;
        while (i < a.length || j < b.length) {
            if (i < a.length && j < b.length && a[i] === b[j]) {
                out.push({ type: 'same', text: a[i], old: i + startBefore, new: j + startAfter });
                i++;
                j++;
            } else if (j < b.length && (i === a.length || matrix[i][j + 1] >= matrix[i + 1][j])) {
                out.push({ type: 'add', text: b[j], new: j + startAfter });
                j++;
            } else {
                out.push({ type: 'del', text: a[i], old: i + startBefore });
                i++;
            }
        }
        return out;
    }
    function sourceSlice(n, revision) {
        if (!n) return '';
        const source = R.sources[revision][n.file];
        return source === undefined
            ? ''
            : source
                  .split('\n')
                  .slice(n.location.line - 1, n.location.endLine)
                  .join('\n');
    }
    function renderInspector() {
        const panel = $('inspector-content');
        panel.replaceChildren();
        const n = nodes.get(state.selected),
            f = R.findings.find((f) => f.id === state.finding),
            edge = edges.get(state.edge);
        if (!n) {
            panel.append(
                el('div', 'A change map, not a verdict.', 'eyebrow'),
                el('div', String(R.summary.changedSymbols), 'intro-number'),
                el('h2', 'Changed symbols to understand'),
                el(
                    'p',
                    'Start with a review prompt or a changed file. Follow dependency edges, inspect the source, and record your decision.',
                ),
            );
            panel.append(el('div', 'REVIEW QUESTIONS', 'section-label'));
            for (const text of [
                'Did ownership or module boundaries change?',
                'Which unchanged consumers need attention?',
                'Does this implement the intended feature, not just compile?',
                'What remains invisible to static analysis?',
            ])
                panel.append(el('div', text, 'callout'));
            panel.append(el('div', 'ANALYSIS LIMITATIONS', 'section-label'));
            for (const text of R.limitations) panel.append(el('p', text));
            panel.append(
                el(
                    'div',
                    'Privacy: this report embeds source and signatures. It makes no network requests. Treat it like your repository.',
                    'info-block',
                ),
            );
            return;
        }
        if (f) {
            panel.append(badge(f.severity, f.severity), el('h2', f.title), el('p', f.detail));
            const row = el('label', undefined, 'decision-row');
            const checkbox = el('input');
            checkbox.type = 'checkbox';
            checkbox.checked = !!notes[f.id]?.reviewed;
            checkbox.id = 'finding-reviewed';
            row.append(checkbox, el('span', 'Reviewed by me — not an automated approval'));
            panel.append(row);
            checkbox.addEventListener('change', () => {
                const next = { ...notes, [f.id]: { ...notes[f.id], reviewed: checkbox.checked } };
                const previousSize = backupNotes(notes).size;
                const nextSize = backupNotes(next).size;
                if (nextSize > REVIEW_BACKUP_LIMIT && nextSize >= previousSize) {
                    checkbox.checked = !!notes[f.id]?.reviewed;
                    notify('Review notes exceed the 2 MB backup limit.');
                    return;
                }
                notes = next;
                saveNotes();
                if (nextSize > REVIEW_BACKUP_LIMIT) notify('Review notes remain over the 2 MB backup limit.');
                renderQueue();
            });
            const note = el('textarea', undefined, 'note-input');
            note.placeholder = 'Decision, concern, or follow-up for an agent…';
            note.setAttribute('aria-label', 'Review note');
            note.value = notes[f.id]?.text || '';
            note.id = 'review-note';
            note.addEventListener('input', () => {
                const next = { ...notes, [f.id]: { ...notes[f.id], text: note.value } };
                const previousSize = backupNotes(notes).size;
                const nextSize = backupNotes(next).size;
                if (nextSize > REVIEW_BACKUP_LIMIT && nextSize >= previousSize) {
                    note.value = notes[f.id]?.text || '';
                    notify('Review notes exceed the 2 MB backup limit.');
                    return;
                }
                notes = next;
                saveNotes();
                if (nextSize > REVIEW_BACKUP_LIMIT) notify('Review notes remain over the 2 MB backup limit.');
            });
            panel.append(note);
            panel.append(el('div', 'SOURCE EVIDENCE', 'section-label'));
            for (const loc of f.evidence.slice(0, 8))
                panel.append(
                    linkButton(`${loc.file}:${loc.line}`, () => {
                        const target = R.nodes.find((x) => x.file === loc.file && x.kind === 'file');
                        if (target) select(target.id);
                    }),
                );
        }
        if (edge) {
            panel.append(
                badge(edge.status, edge.status),
                el('h2', `${edge.kind} relationship`),
                el('p', `${nodes.get(edge.source)?.qualifiedName} → ${nodes.get(edge.target)?.qualifiedName}`),
                el(
                    'div',
                    `${edge.certainty === 'compiler' ? 'TypeScript declaration resolution' : 'TypeScript module resolution'}. Static target, not runtime dispatch proof.`,
                    'info-block',
                ),
            );
            const evidence =
                state.revision === 'base'
                    ? edge.before?.evidence?.length
                        ? edge.before.evidence
                        : edge.after?.evidence
                    : state.revision === 'head'
                      ? edge.after?.evidence?.length
                          ? edge.after.evidence
                          : edge.before?.evidence
                      : edge.evidence;
            const evidenceRevision =
                state.revision === 'base'
                    ? edge.before?.evidence?.length
                        ? 'Before'
                        : 'After'
                    : state.revision === 'head'
                      ? edge.after?.evidence?.length
                          ? 'After'
                          : 'Before'
                      : null;
            for (const loc of (evidence || []).slice(0, 12))
                panel.append(
                    el(
                        'p',
                        `${evidenceRevision ? `${evidenceRevision} evidence · ` : ''}${loc.file}:${loc.line}:${loc.column}`,
                    ),
                );
            panel.append(linkButton('Inspect dependency →', () => select(edge.target)));
        }
        panel.append(
            el('div', 'SELECTED ' + n.kind.toUpperCase(), 'section-label'),
            badge(n.status, n.status),
            el('h2', n.qualifiedName),
            el('p', `${n.file}:${n.location.line}`),
        );
        if (n.apiChanged)
            panel.append(el('div', 'Signature changed. Compatibility is not automatically established.', 'info-block'));
        if (n.apiChanged === null) panel.append(el('div', 'Signature comparison unavailable.', 'info-block'));
        if (n.impact)
            panel.append(
                el(
                    'div',
                    `Unchanged but reachable from the change in ${n.distance || '?'} reverse-dependency hop(s). This does not prove a regression.`,
                    'info-block',
                ),
            );
        for (const side of ['before', 'after']) {
            const node = n[side];
            if (!node?.signature) continue;
            const evidence = node.signatureEvidence;
            const basis = !evidence
                ? 'Provenance not recorded'
                : evidence.some((e) => e.status === 'unavailable')
                  ? 'Signature unavailable; declared source only'
                  : evidence.some((e) => e.basis === 'compiler')
                    ? 'Compiler printed / may infer'
                    : 'Declared source';
            panel.append(
                el('div', `${side.toUpperCase()} SIGNATURE · ${basis}`, 'section-label'),
                el('pre', node.signature, 'signature'),
            );
        }
        const incoming = R.edges.filter((e) => e.target === n.id),
            outgoing = R.edges.filter((e) => e.source === n.id);
        function relations(label, list, direction) {
            panel.append(el('div', `${label} · ${list.length}`, 'section-label'));
            const box = el('div', undefined, 'relations');
            for (const e of list.slice(0, 14)) {
                const other = nodes.get(direction === 'in' ? e.source : e.target);
                box.append(
                    linkButton(
                        `${e.status === 'added' ? '+ ' : e.status === 'removed' ? '− ' : ''}${e.kind} · ${other?.qualifiedName || '?'}`,
                        () => select(other.id, null, e.id),
                    ),
                );
            }
            if (list.length > 14)
                box.append(el('p', `${list.length - 14} more relationships are available in the exported JSON.`));
            panel.append(box);
        }
        relations('OBSERVED CONSUMERS', incoming, 'in');
        relations('OBSERVED DEPENDENCIES', outgoing, 'out');
        if (n.kind === 'file') {
            const members = R.nodes.filter((m) => m.file === n.file && m.kind !== 'file');
            panel.append(el('div', `SYMBOLS · ${members.length}`, 'section-label'));
            const list = el('div', undefined, 'relations');
            for (const m of [...members]
                .sort((a, b) => (a.status === 'unchanged') - (b.status === 'unchanged'))
                .slice(0, 30))
                list.append(
                    linkButton(`${m.status === 'unchanged' ? '·' : 'Δ'} ${m.qualifiedName}`, () => select(m.id)),
                );
            panel.append(list);
        }
        panel.append(el('div', 'SOURCE · BEFORE / AFTER', 'section-label'));
        const before = sourceSlice(n.before, 'base'),
            after = sourceSlice(n.after, 'head');
        if (!before && !after)
            panel.append(
                el('p', 'Source text was not embedded in this report. Use the file and line evidence locally.'),
            );
        else {
            const rows = lineDiff(before, after, n.before?.location.line || 1, n.after?.location.line || 1),
                code = el('div', undefined, 'code-diff');
            let limit = 180;
            const draw = () => {
                code.replaceChildren();
                for (const row of rows.slice(0, limit)) {
                    const line = el('div', undefined, 'code-row ' + row.type);
                    line.append(
                        el('span', row.old ? String(row.old) : '', 'line-num'),
                        el('span', row.new ? String(row.new) : '', 'line-num'),
                        el(
                            'span',
                            (row.type === 'add' ? '+ ' : row.type === 'del' ? '− ' : '  ') + row.text,
                            'code-text',
                        ),
                    );
                    code.append(line);
                }
            };
            draw();
            panel.append(code);
            if (rows.length > limit)
                panel.append(
                    linkButton(`Show all ${rows.length} source rows`, () => {
                        limit = rows.length;
                        draw();
                    }),
                );
            if (before.split('\n').length * after.split('\n').length > 300000)
                panel.append(
                    el(
                        'p',
                        'Large source: shown as before block / after block rather than an expensive line alignment.',
                    ),
                );
        }
        panel.append(
            linkButton('Export this symbol’s evidence', () => {
                download(
                    'archlens-evidence.json',
                    JSON.stringify({ fingerprint: R.fingerprint, node: n, incoming, outgoing, before, after }, null, 2),
                );
            }),
        );
    }
    $('report-title').textContent = R.title;
    $('revisions').textContent =
        `BASE ${(R.base.revision || R.base.label).slice(0, 12)}  →  HEAD ${(R.head.revision || R.head.label).slice(0, 12)}   /   TypeScript compiler API`;
    const stats = [
        [R.summary.changedFiles, 'changed source files', ''],
        [R.summary.changedSymbols, 'changed symbols', ''],
        [`+${R.summary.addedEdges}`, 'new relationships', 'positive'],
        [`−${R.summary.removedEdges}`, 'removed relationships', 'negative'],
        [R.summary.impactedUnchanged, 'unchanged symbols affected', ''],
    ];
    for (const [value, label, cls] of stats) {
        const box = el('div', undefined, 'stat');
        box.append(el('b', String(value), cls), el('span', label));
        $('summary').append(box);
    }
    const subset = R.head.scope !== 'repository';
    $('scope-banner').classList.toggle('complete', !subset);
    $('scope-banner').textContent =
        `${subset ? 'PARTIAL SCOPE' : 'TRACKED SOURCE SNAPSHOT'} · ${R.head.scopeNote || R.head.scope} Static analysis only; no runtime or feature-completeness verdict.`;
    $('sidebar-counts').textContent =
        `${R.head.metrics.files} files · ${R.head.metrics.nodes} nodes · ${R.head.metrics.edges} relationships`;
    for (const b of document.querySelectorAll('[data-level]'))
        b.addEventListener('click', () => setLevel(b.dataset.level));
    for (const b of document.querySelectorAll('[data-revision]'))
        b.addEventListener('click', () => {
            state.revision = b.dataset.revision;
            for (const x of document.querySelectorAll('[data-revision]')) {
                x.classList.toggle('active', x === b);
                x.setAttribute('aria-pressed', String(x === b));
            }
            renderGraph();
            renderInspector();
        });
    for (const tab of ['findings', 'files', 'coverage'])
        $('tab-' + tab).addEventListener('click', () => {
            state.tab = tab;
            state.limit = 150;
            for (const t of ['findings', 'files', 'coverage'])
                $('tab-' + t).setAttribute('aria-selected', String(t === tab));
            renderQueue();
        });
    $('search').addEventListener('input', () => {
        state.search = $('search').value;
        state.limit = 150;
        renderQueue();
    });
    for (const id of ['show-context', 'show-tests', 'show-generated', 'edge-kind'])
        $(id).addEventListener('change', renderGraph);
    $('focus-selection').addEventListener('click', () => {
        state.focus = !state.focus;
        renderGraph();
        fit();
        // A filtered union may span thousands of pixels. Preserve its coordinates,
        // but center the selection at a readable scale instead of shrinking labels.
        const selected = state.selected ? findDiagramNode(state.selected) : null;
        if (state.focus && selected && state.scale < 0.8) {
            const rect = $('graph').getBoundingClientRect();
            state.scale = 0.8;
            state.tx = rect.width / 2 - (selected.x + selected.width / 2) * state.scale;
            state.ty = rect.height / 2 - (selected.y + selected.height / 2) * state.scale;
            applyTransform();
            notify('Selection centered at readable zoom. Pan for distant context; Fit shows the whole neighborhood.');
        }
    });
    $('clear-selection').addEventListener('click', () => select(null));
    $('fit').addEventListener('click', fit);
    $('zoom-in').addEventListener('click', () => zoom(1.25));
    $('zoom-out').addEventListener('click', () => zoom(0.8));
    $('graph').addEventListener(
        'wheel',
        (event) => {
            event.preventDefault();
            const rect = $('graph').getBoundingClientRect();
            zoom(Math.exp(-event.deltaY * 0.0015), event.clientX - rect.left, event.clientY - rect.top);
        },
        { passive: false },
    );
    let drag = null;
    $('graph').addEventListener('pointerdown', (event) => {
        if (event.target.closest('[data-node], [data-edge]')) return;
        drag = { x: event.clientX, y: event.clientY, tx: state.tx, ty: state.ty };
        $('graph').setPointerCapture(event.pointerId);
    });
    $('graph').addEventListener('pointermove', (event) => {
        if (!drag) return;
        state.tx = drag.tx + event.clientX - drag.x;
        state.ty = drag.ty + event.clientY - drag.y;
        applyTransform();
    });
    for (const name of ['pointerup', 'pointercancel'])
        $('graph').addEventListener(name, () => {
            drag = null;
        });
    document.addEventListener('keydown', (event) => {
        if (
            ['INPUT', 'TEXTAREA', 'SELECT'].includes(event.target.tagName) ||
            event.ctrlKey ||
            event.metaKey ||
            event.altKey
        )
            return;
        if (event.key === '/') {
            event.preventDefault();
            $('search').focus();
        }
        if (event.key.toLowerCase() === 'f') fit();
        if (event.key === 'Escape') select(null);
        if (['1', '2', '3'].includes(event.key)) setLevel(['modules', 'files', 'symbols'][Number(event.key) - 1]);
    });
    function backupNotes(value) {
        const content = JSON.stringify({ version: 1, fingerprint: R.fingerprint, notes: value });
        return { content, size: new Blob([content]).size };
    }
    function serializeNotes(value) {
        const backup = backupNotes(value);
        return backup.size <= REVIEW_BACKUP_LIMIT ? backup.content : null;
    }
    $('export-notes').addEventListener('click', () => {
        const content = serializeNotes(notes);
        if (content === null) return notify('Review file exceeds the 2 MB import limit.');
        download('archlens-review-notes.json', content);
    });
    $('import-notes').addEventListener('click', () => $('notes-file').click());
    $('notes-file').addEventListener('change', async () => {
        try {
            const file = $('notes-file').files[0];
            if (!file) return;
            if (file.size > REVIEW_BACKUP_LIMIT) throw new Error('Review file is too large.');
            const data = JSON.parse(await file.text());
            if (data.version !== 1 || !data.notes || typeof data.notes !== 'object' || Array.isArray(data.notes))
                throw new Error('This is not a version 1 review backup.');
            if (data.fingerprint !== R.fingerprint) throw new Error('These notes belong to a different comparison.');
            for (const note of Object.values(data.notes))
                if (
                    !note ||
                    typeof note !== 'object' ||
                    Array.isArray(note) ||
                    (note.reviewed !== undefined && typeof note.reviewed !== 'boolean') ||
                    (note.text !== undefined && typeof note.text !== 'string') ||
                    (note.reviewed === undefined && note.text === undefined)
                )
                    throw new Error('Review backup contains an invalid note.');
            const clean = {};
            for (const f of R.findings) {
                const note = data.notes?.[f.id];
                if (note)
                    clean[f.id] = {
                        reviewed: note.reviewed === true,
                        text: note.text ?? '',
                    };
            }
            if (backupNotes(clean).size > REVIEW_BACKUP_LIMIT)
                throw new Error('Review notes exceed the 2 MB backup limit.');
            notes = clean;
            saveNotes();
            renderQueue();
            renderInspector();
            notify('Review notes imported.');
        } catch (error) {
            notify(error.message);
        } finally {
            $('notes-file').value = '';
        }
    });
    $('export-context').addEventListener('click', () => {
        const selected = nodes.get(state.selected);
        const relevant = selected ? R.findings.filter((f) => f.nodeIds.includes(selected.id)) : R.findings;
        const ids = new Set(selected ? [selected.id] : relevant.flatMap((f) => f.nodeIds));
        const packet = {
            schemaVersion: 1,
            fingerprint: R.fingerprint,
            base: R.base.revision || R.base.label,
            head: R.head.revision || R.head.label,
            scope: R.head.scope,
            scopeNote: R.head.scopeNote,
            instructions:
                'Review prompts and observed static relationships, not validated defects. Check evidence and explicit unknowns. No data has been sent anywhere by this tool.',
            findings: relevant,
            notes,
            unknowns: R.unknowns.head.filter((u) => !selected || u.file === selected.file),
            analysisDiagnostics: R.head.diagnostics,
            nodes: R.nodes.filter((n) => ids.has(n.id)),
            edges: R.edges.filter((e) => ids.has(e.source) || ids.has(e.target)),
            limitations: R.limitations,
        };
        download('archlens-agent-packet.json', JSON.stringify(packet, null, 2));
        notify('Agent packet exported locally. Nothing was sent.');
    });
    updateProgress();
    renderQueue();
    renderGraph();
    renderInspector();
    requestAnimationFrame(fit);
    let resizeTimer;
    new ResizeObserver(() => {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(fit, 150);
    }).observe($('graph-area'));
    // Read-only diagnostics for reproducible browser tests.
    window.archlensDiagnostics = () => ({
        fingerprint: R.fingerprint,
        level: state.level,
        revision: state.revision,
        selected: state.selected,
        diagramNodes: diagrams.get(state.level).nodes.length,
        renderedNodes: document.querySelectorAll('[data-node]').length,
        storageAvailable,
    });
})();
