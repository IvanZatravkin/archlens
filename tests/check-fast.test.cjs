const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
    DEFAULT_TEST_CONCURRENCY,
    STATIC_CONCURRENCY,
    STATIC_STEPS,
    resolveTestConcurrency,
    runCheckFast,
} = require('../scripts/check-fast.cjs');

test('resolveTestConcurrency defaults to 4 and validates ARCHLENS_TEST_CONCURRENCY', () => {
    assert.equal(DEFAULT_TEST_CONCURRENCY, 4);
    assert.equal(resolveTestConcurrency({}), 4);
    assert.equal(resolveTestConcurrency({ ARCHLENS_TEST_CONCURRENCY: '   ' }), 4);
    assert.equal(resolveTestConcurrency({ ARCHLENS_TEST_CONCURRENCY: ' 2 ' }), 2);
    for (const bad of ['0', '-1', '1.5', 'abc']) {
        assert.throws(
            () => resolveTestConcurrency({ ARCHLENS_TEST_CONCURRENCY: bad }),
            /Invalid ARCHLENS_TEST_CONCURRENCY/,
        );
    }
});

test('runCheckFast bounds static steps to 2 at a time and caps node --test concurrency', async () => {
    let active = 0;
    let maxStaticActive = 0;
    const calls = [];
    const logs = [];

    const passed = await runCheckFast({
        env: {},
        log: (line) => logs.push(line),
        runStep: async (label, command, args) => {
            calls.push({ label, command, args });
            if (label !== 'node tests') {
                active++;
                maxStaticActive = Math.max(maxStaticActive, active);
                await new Promise((resolve) => setTimeout(resolve, 15));
                active--;
            }
            return true;
        },
    });

    assert.equal(passed, true);
    assert.equal(STATIC_CONCURRENCY, 2);
    assert.equal(maxStaticActive, 2);
    assert.deepEqual(STATIC_STEPS, ['format:check', 'lint', 'lint:architecture', 'check:context', 'build']);
    assert.deepEqual(
        calls.slice(0, STATIC_STEPS.length).map((call) => call.label),
        STATIC_STEPS,
    );
    const testCall = calls[STATIC_STEPS.length];
    assert.equal(testCall.label, 'node tests');
    assert.equal(testCall.args[0], '--test');
    assert.equal(testCall.args[1], '--test-concurrency=4');
    assert.match(logs[0], /^check:fast passed in /);

    const overrideCalls = [];
    await runCheckFast({
        env: { ARCHLENS_TEST_CONCURRENCY: '2' },
        log: () => {},
        runStep: async (label, command, args) => {
            overrideCalls.push({ label, command, args });
            return true;
        },
    });
    assert.equal(overrideCalls.at(-1).command, process.execPath);
    assert.equal(overrideCalls.at(-1).args[1], '--test-concurrency=2');

    const failCalls = [];
    const failed = await runCheckFast({
        env: {},
        log: () => {},
        runStep: async (label) => {
            failCalls.push(label);
            return label !== 'lint';
        },
    });
    assert.equal(failed, false);
    assert.equal(failCalls.includes('node tests'), false);
});
