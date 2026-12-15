const assert = require('node:assert/strict');
const { test } = require('node:test');
const { parseReportFile } = require('../dist/report/file');
const { resolveReport } = require('../dist/report/resolve');
const { reportFixture, reportYaml } = require('./fixtures/report.cjs');

const failures = (result) => result.findings.filter((f) => f.level === 'fail').map((f) => f.message);
const check = (data, yaml) => resolveReport(parseReportFile(yaml), data);
const sourceLine = (data, side, file, text) =>
    data.review.sources[side][file].split('\n').findIndex((line) => line.includes(text)) + 1;

test('captured message arrows match their movement kind', () => {
    const data = reportFixture();
    const yaml = reportYaml(data);
    assert.deepEqual(failures(check(data, yaml)), []);

    for (const kind of ['call', 'return', 'gpu']) {
        const result = check(data, yaml.replace('kind: message', `kind: ${kind}`));
        assert.ok(failures(result).some((message) => message.includes(`${kind} arrow cannot name message m1`)));
    }

    const transferData = reportFixture();
    transferData.execution.head.messages[0].movement = 'transfer-request';
    assert.deepEqual(
        failures(check(transferData, reportYaml(transferData).replace('kind: message', 'kind: transfer'))),
        [],
    );
});

test('anchors use the reached procedure when a file line contains unrelated code', () => {
    const original = reportFixture();
    const appendIdle = (side) =>
        `${original.review.sources[side]['main.ts']}\nfunction idleAuditInline() { return 99; } function idleAuditInline2() { return 100; } start(); // top-level module call\nignoreAudit(() => { return 98; });\n`;
    const data = reportFixture({ 'main.ts': [appendIdle('base'), appendIdle('head')] });
    const idle = data.execution.head.procedures.find((p) => p.name === 'idleAuditInline');
    assert.ok(idle);
    assert.equal(
        data.execution.head.reachable.some((r) => r.procedureId === idle.id),
        false,
    );

    const yaml = reportYaml(data);
    assert.deepEqual(failures(check(data, yaml)), [], 'module anchors keep file-level membership');

    const inlineLine = sourceLine(data, 'head', 'main.ts', 'idleAuditInline');
    const lineAnchor = `        anchors: [{ at: head, file: main.ts, lines: "${inlineLine}" }]`;
    const idleSymbol = check(
        data,
        yaml.replace(
            '        anchors: [{ at: head, file: main.ts, lines: "1" }]',
            '        anchors: [{ at: head, symbol: idleAuditInline }]',
        ),
    );
    assert.ok(
        failures(idleSymbol).some((message) => message.includes('main.ts is not reached by context main at head')),
    );
    const inlineQuote = check(
        data,
        yaml.replace(
            '        anchors: [{ at: head, file: main.ts, lines: "1" }]',
            `        anchors: [{ at: head, file: main.ts, lines: "${inlineLine}", quote: "start(); // top-level module call" }]`,
        ),
    );
    assert.deepEqual(failures(inlineQuote), [], 'a quote outside the dormant function keeps module membership');
    const idleQuote = check(
        data,
        yaml.replace(
            '        anchors: [{ at: head, file: main.ts, lines: "1" }]',
            `${lineAnchor.slice(0, -2)}, quote: "return 99;" }]`,
        ),
    );
    assert.ok(
        failures(idleQuote).some((message) => message.includes('main.ts is not reached by context main at head')),
    );
    const callbackLine = sourceLine(data, 'head', 'main.ts', 'ignoreAudit');
    const callbackQuote = check(
        data,
        yaml.replace(
            '        anchors: [{ at: head, file: main.ts, lines: "1" }]',
            `        anchors: [{ at: head, file: main.ts, lines: "${callbackLine}", quote: "return 98;" }]`,
        ),
    );
    assert.ok(
        failures(callbackQuote).some((message) => message.includes('main.ts is not reached by context main at head')),
    );
});

test('a repeated quote outside a multiline callback anchor cannot resolve that callback', () => {
    const original = reportFixture();
    const appendCallback = (side) =>
        `const idle = () => {\n    return 98;\n};\n${original.review.sources[side]['main.ts']}\nignoreAudit(() => {\n    return 98;\n});\n`;
    const data = reportFixture({ 'main.ts': [appendCallback('base'), appendCallback('head')] });
    const source = data.review.sources.head['main.ts'];
    const quote = '() => {\n    return 98;\n}';
    const first = source.indexOf(quote, source.indexOf('ignoreAudit'));
    const last = first + quote.length;
    const lineAt = (offset) => source.slice(0, offset).split('\n').length;
    const yaml = reportYaml(data).replace(
        '        anchors: [{ at: head, file: main.ts, lines: "1" }]',
        `        anchors: [{ at: head, file: main.ts, lines: "${lineAt(first)}-${lineAt(last)}", quote: ${JSON.stringify(quote)} }]`,
    );
    assert.ok(
        failures(check(data, yaml)).some((message) =>
            message.includes('main.ts is not reached by context main at head'),
        ),
    );
});

test('moved destinations must reach the target context at both revisions', () => {
    const original = reportFixture();
    const appendIdle = (side) =>
        `${original.review.sources[side]['draw.worker.ts']}\nfunction idleAuditDestination() { return 2; }\n`;
    const data = reportFixture({ 'draw.worker.ts': [appendIdle('base'), appendIdle('head')] });
    const symbolYaml = reportYaml(data).replace(
        '- { at: head, file: draw.worker.ts, lines: "3" }',
        '- { at: head, symbol: idleAuditDestination }',
    );
    assert.ok(
        failures(check(data, symbolYaml)).some((message) =>
            message.includes('no head anchor in code reached by draw.worker at head'),
        ),
    );

    const workerLine = sourceLine(data, 'head', 'draw.worker.ts', 'idleAuditDestination');
    const quoteYaml = reportYaml(data).replace(
        '- { at: head, file: draw.worker.ts, lines: "3" }',
        `- { at: head, file: draw.worker.ts, lines: "${workerLine}", quote: "return 2;" }`,
    );
    assert.ok(
        failures(check(data, quoteYaml)).some((message) =>
            message.includes('no head anchor in code reached by draw.worker at head'),
        ),
    );

    const baseMain = `${original.review.sources.base['main.ts']}\nfunction idleAuditBase() { return 99; }\n`;
    const baseData = reportFixture({ 'main.ts': [baseMain, original.review.sources.head['main.ts']] });
    const baseLine = sourceLine(baseData, 'base', 'main.ts', 'idleAuditBase');
    const baseYaml = reportYaml(baseData).replace(
        '- { at: base, file: main.ts, lines: "3", quote: "paint(1)" }',
        `- { at: base, file: main.ts, lines: "${baseLine}", quote: "return 99;" }`,
    );
    assert.ok(
        failures(check(baseData, baseYaml)).some((message) =>
            message.includes('no base anchor in code reached by main at base'),
        ),
    );
});
