const { test } = require('node:test');
const assert = require('node:assert/strict');
const { changeView, unreadSourceSummary } = require('../dist/workspace-viewer/change-view');

const side = (p, availability = 'embedded') => ({ path: p, availability });
const art = (p, status = 'modified', category = 'text', extra = {}) => ({ path: p, status, category, ...extra });
const after = (p, av = 'embedded', cat = 'text') => art(p, 'modified', cat, { after: side(p, av) });
const both = (p, b = 'embedded', a = b, cat = 'text') =>
    art(p, 'modified', cat, { before: side(p, b), after: side(p, a) });

class FakeNode {
    constructor(tag) {
        this.tagName = tag.toUpperCase();
        this.className = '';
        this.textContent = '';
        this.type = '';
        this.placeholder = '';
        this.value = '';
        this.title = '';
        this.disabled = false;
        this.oninput = null;
        this.clientWidth = 0;
        this.dataset = {};
        this.attrs = {};
        this.children = [];
        this.classes = new Set();
        this.classList = {
            add: (...xs) => xs.forEach((x) => this.classes.add(x)),
            toggle: (x, f) => ((f ?? !this.classes.has(x)) ? this.classes.add(x) : this.classes.delete(x)),
            contains: (x) => this.classes.has(x) || this.className.split(/\s+/).includes(x),
        };
    }
    setAttribute(name, value) {
        this.attrs[name] = String(value);
    }
    addEventListener() {}
    getBoundingClientRect() {
        return { x: 0, y: 0, width: 0, height: 0 };
    }
    append(...xs) {
        this.children.push(...xs);
    }
    replaceChildren(...xs) {
        this.children.splice(0, this.children.length, ...xs);
    }
}
const textOf = (n) =>
    typeof n === 'string' ? n : [n.textContent, ...n.children.map(textOf)].filter(Boolean).join('\n');
const find = (n, p, out = []) => {
    if (n && typeof n === 'object') {
        if (p(n)) out.push(n);
        for (const c of n.children) find(c, p, out);
    }
    return out;
};
function renderPage(artifacts, sources = { base: {}, head: {} }, extra = {}) {
    const prev = [globalThis.document, globalThis.ResizeObserver];
    globalThis.document = { createElement: (t) => new FakeNode(t), createElementNS: (_, t) => new FakeNode(t) };
    globalThis.ResizeObserver = class {
        observe() {}
        disconnect() {}
    };
    try {
        const rev = { label: 'rev', diagnostics: [], scope: 'fixture', inventory: [], metrics: {} };
        const review = {
            schemaVersion: 1,
            toolVersion: '0.8.0',
            title: 'Test',
            fingerprint: 'fp',
            base: rev,
            head: rev,
            nodes: [],
            edges: [],
            files: [],
            findings: [],
            unknowns: { base: [], head: [] },
            sources,
            summary: {},
            limitations: [],
        };
        const { host, dispose } = changeView(
            {
                schemaVersion: 3,
                moduleRoots: [],
                title: 'Test',
                artifacts,
                inventoryComplete: true,
                note: 'fixture',
                review,
                ...extra,
            },
            () => {},
            () => {},
        );
        dispose();
        return {
            notices: find(host, (n) => n.classList.contains('ws-change-unread')).map(textOf),
            configs: find(host, (n) => n.classList.contains('ws-change-configs')).map(textOf)[0] ?? '',
            text: textOf(host),
        };
    } finally {
        [globalThis.document, globalThis.ResizeObserver] = prev;
    }
}

test('groups changed files by ending, keeps unread reasons, exempts non-code only, and separates unknown', () => {
    const s = unreadSourceSummary([
        both('src/app/entry.ts', 'embedded', 'embedded', 'code'),
        both('src/build/a.ts', 'excluded', 'excluded', 'code'),
        both('src/app/big.ts', 'embedded', 'oversize', 'code'),
        both('src/bad.ts', 'embedded', 'binary', 'binary'),
        art('src/core/new.ts', 'modified', 'code', {
            previousPath: 'src/core/old.rs',
            before: side('src/core/old.rs'),
            after: side('src/core/new.ts'),
        }),
        after('src/config.rs'),
        after('src/config/mod.rs'),
        after('app_config.py'),
        after('src/ui/App.vue'),
        after('a.config.vue'),
        after('Dockerfile'),
        art('src/missing.go', 'unknown', 'text', {
            before: side('src/missing.go', 'excluded'),
            after: side('src/missing.go', 'excluded'),
        }),
        art('docs/guide.md', 'modified', 'markdown'),
        art('notes.txt'),
        art('LICENSE'),
        art('.gitignore'),
        art('package.json', 'modified', 'json'),
        after('config/settings.yaml'),
        after('Cargo.toml'),
        after('go.mod'),
        after('Cargo.lock'),
        art('assets/icon.svg', 'added'),
        art('assets/banner.webp', 'added', 'binary'),
        art('src/unchanged.rs', 'unchanged'),
    ]);
    assert.deepEqual(
        s.notCovered.map((g) => [g.label, g.count]),
        [
            ['.rs', 3],
            ['.vue', 2],
            ['.py', 1],
            ['Dockerfile', 1],
        ],
    );
    assert.deepEqual(
        s.notRead.map((g) => [g.label, g.count, g.reasons.map((r) => `${r.count} ${r.reason}`)]),
        [['.ts', 3, ['1 excluded', '1 not valid text', '1 too large']]],
    );
    assert.equal(s.unknown, 1);
    assert.equal(s.total, 11);
});

test('renders truthful notices, caps at five types, and avoids jargon on the first page', () => {
    const cargo = renderPage(
        [both('src/lib.rs')],
        { base: { 'src/lib.rs': 'pub fn a() {}\n' }, head: { 'src/lib.rs': 'pub fn a() {}\npub fn b() {}\n' } },
        {
            rust: {
                base: { crates: ['demo'], files: ['src/lib.rs'] },
                head: { crates: ['demo'], files: ['src/lib.rs'] },
            },
        },
    );
    assert.match(cargo.notices[0], /^Not covered by the boundary and route analysis below: 1 \.rs\./);
    assert.doesNotMatch(cargo.notices[0], /not read/i);
    assert.doesNotMatch(cargo.text, /\bembedded\b/i);
    assert.match(cargo.text, /No route in the TypeScript and JavaScript files read\./);
    assert.match(cargo.text, /No new or cut boundary pairs in the TypeScript and JavaScript files read\./);

    const namedSources = renderPage([after('src/config.rs'), after('src/config/mod.rs'), after('app_config.py')]);
    assert.match(namedSources.notices[0], /^Not covered by the boundary and route analysis below: 2 \.rs, 1 \.py\./);
    assert.match(namedSources.configs, /No changed config or manifests in this capture\./);
    for (const file of ['src/config.rs', 'src/config/mod.rs', 'app_config.py']) {
        assert.ok(!namedSources.configs.includes(file), `${file} must not appear in config panel`);
    }

    const ts = renderPage([both('src/a.ts', 'embedded', 'embedded', 'code')]);
    assert.deepEqual(ts.notices, []);
    assert.match(ts.text, /No route in this capture\./);
    assert.match(ts.text, /No changed config or manifests in this capture\./);
    assert.match(ts.text, /No new or cut boundary pairs\./);

    const excl = renderPage([both('src/build/a.ts', 'excluded', 'excluded', 'code')]);
    assert.match(excl.notices[0], /^Not read in this capture: 1 \.ts \(excluded\)\./);
    assert.match(excl.text, /No changed config or manifests among the files read\./);

    const unk = renderPage([
        art('src/a.ts', 'unknown', 'code', {
            before: side('src/a.ts', 'excluded'),
            after: side('src/a.ts', 'excluded'),
        }),
    ]);
    assert.match(unk.notices[0], /^1 file could not be compared\./);
    assert.doesNotMatch(unk.text, /No route in this capture\./);

    const many = renderPage(
        ['a.rs', 'b.rs', 'c.py', 'd.wgsl', 'e.vue', 'f.css', 'g.go', 'h.sql'].map((f) => after(`src/${f}`)),
    );
    assert.match(
        many.notices[0],
        /^Not covered by the boundary and route analysis below: 2 \.rs, 1 \.css, 1 \.go, 1 \.py, 1 \.sql, and 2 other types\./,
    );

    const mixed = renderPage([after('src/core/lib.rs'), after('src/ui/App.vue'), both('go.mod')], {
        base: { 'go.mod': 'go 1.22\n' },
        head: { 'go.mod': 'go 1.23\n' },
    });
    assert.match(mixed.notices[0], /^Not covered by the boundary and route analysis below: 1 \.rs, 1 \.vue\./);
    assert.match(mixed.text, /go\.mod/);
    assert.doesNotMatch(mixed.text, /No changed config or manifests/);
});

test('config and manifest names stay out of the notice and appear in the config panel without leaking .env', () => {
    const configKinds = [
        'setup.cfg',
        'nginx.conf',
        '.env',
        '.env.local',
        'app.env',
        'application.properties',
        'yarn.lock',
        'Cargo.lock',
        'go.mod',
        'requirements.txt',
        'CMakeLists.txt',
        'config/app.ini',
        'config/settings.yaml',
        'Cargo.toml',
        'package.json',
        '.editorconfig',
        '.npmrc',
    ];
    const nonConfigExempt = ['docs/guide.md', 'notes.txt', 'LICENSE', '.gitignore', 'assets/icon.svg'];
    for (const file of configKinds) {
        const isEnv = /(?:^|\/)\.env(?:\.[^/]+)?$|\.env$/i.test(file);
        const page = renderPage([both(file)], {
            base: { [file]: isEnv ? 'SECRET_KEY=old-secret\n' : 'old=1\n' },
            head: { [file]: isEnv ? 'SECRET_KEY=new-secret\n' : 'new=2\n' },
        });
        assert.deepEqual(page.notices, [], `${file} must stay out of notice`);
        assert.ok(page.configs.includes(file), `${file} must appear in config panel`);
        assert.doesNotMatch(page.configs, /No changed config or manifests/, file);
        if (isEnv) {
            assert.doesNotMatch(page.text, /old-secret|new-secret/, `${file} must never show contents`);
            assert.match(page.configs, /Contents not shown/, file);
        }
    }
    const onlyExempt = renderPage(nonConfigExempt.map((f) => after(f)));
    assert.deepEqual(onlyExempt.notices, []);
    assert.match(onlyExempt.configs, /No changed config or manifests in this capture\./);
    for (const file of nonConfigExempt) assert.ok(!onlyExempt.configs.includes(file), file);

    const onlySetup = renderPage([both('setup.cfg')], {
        base: { 'setup.cfg': '[metadata]\nversion = 1\n' },
        head: { 'setup.cfg': '[metadata]\nversion = 2\n' },
    });
    assert.deepEqual(onlySetup.notices, []);
    assert.match(onlySetup.configs, /setup\.cfg/);
    assert.match(onlySetup.configs, /version = [12]/);
    assert.doesNotMatch(onlySetup.configs, /No changed config or manifests/);
});
