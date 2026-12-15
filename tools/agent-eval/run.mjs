#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import { READER_AGENT_MD } from './cells.mjs';
import { assertOutsideRepo } from './grade.mjs';

export function buildReaderPrompt(workDir, runner = 'gemini') {
    const tool = runner === 'claude' ? 'the Read tool' : 'read_file';
    const qPath = path.join(workDir, 'questions.md');
    const files = fs
        .readdirSync(workDir, { withFileTypes: true })
        .filter((e) => e.isFile() && !e.name.startsWith('.') && e.name !== 'questions.md')
        .map((e) => path.join(workDir, e.name))
        .sort()
        .join(' ');
    const cards = path.join(workDir, 'cards');
    const hasCards = fs.existsSync(cards) && fs.statSync(cards).isDirectory();
    if (hasCards && files) {
        return `This folder holds ${qPath}, primary material (${files}), and on-demand row cards under ${cards}/ (indexed in ${cards}/INDEX.txt, one card per folder at ${cards}/<folder>.txt). Work in two steps with ${tool}: (1) read ${qPath} and the primary material (${files}) first to orient and identify the relevant folders; (2) when a question needs exact unit, partner, edge-kind, or file:line details, open only the specific ${cards}/<folder>.txt files you need on demand (check ${cards}/INDEX.txt only if unsure of a path; do not open all cards). Answer using only these files; don't transcribe them first. Output only the numbered answers, one per question, with no links or citations.`;
    }
    if (hasCards) {
        return `This folder holds ${qPath} and folder cards under ${cards}/ (indexed in ${cards}/INDEX.txt). Read ${qPath} and ${cards}/INDEX.txt with ${tool}, then open only the ${cards}/<folder>.txt files needed to answer. Output only the numbered answers, one per question, with no links or citations.`;
    }
    if (files) {
        return `This folder holds ${qPath} and the material: ${files}. Read each file with ${tool}, using these exact absolute paths. Then answer every question in questions.md using only that material. Answer from the material directly; don't transcribe it first. Output only the numbered answers, one per question, with no links or citations.`;
    }
    return `Read ${qPath} with ${tool}. There is no other material. Answer each question with 'unknown'. Output only the numbered answers.`;
}

/** Model family of the CLI a runner launches; the family is decided by the launched runner, not by the model string. */
export function runnerFamily(runner) {
    const r = String(runner ?? '')
        .trim()
        .toLowerCase();
    if (r === 'claude') return 'claude';
    if (r === 'codex') return 'codex';
    if (r === 'gemini' || r === 'agy' || r === 'antigravity') return 'gemini';
    return 'unknown';
}

export function buildRunnerCommand({ runner = 'gemini', model, prompt, workDir, agyBin, claudeBin, codexBin }) {
    if (runner === 'codex') {
        // Every staged PNG in workDir is attached. `-i` takes variadic values, so the prompt must precede it.
        const images = fs
            .readdirSync(workDir)
            .filter((f) => f.toLowerCase().endsWith('.png'))
            .sort()
            .map((f) => path.join(workDir, f));
        const args = ['exec', '--sandbox', 'read-only', '--skip-git-repo-check', '--json'];
        if (model) args.push('-m', model);
        args.push(prompt);
        for (const img of images) args.push('-i', img);
        return { bin: codexBin ?? process.env.CODEX_BIN ?? 'codex', model: model || 'codex-default', args };
    }
    if (runner === 'claude') {
        const m = model ?? 'claude-sonnet-4-5';
        return {
            bin: claudeBin ?? process.env.CLAUDE_BIN ?? 'claude',
            model: m,
            args: [
                '-p',
                prompt,
                '--model',
                m,
                '--tools',
                'Read',
                '--output-format',
                'json',
                '--strict-mcp-config',
                '--setting-sources',
                'user',
                '--no-session-persistence',
            ],
        };
    }
    const m = model ?? 'gemini-4-hydrogen-medium';
    const localAgy = path.join(os.homedir(), '.local', 'bin', 'agy');
    const defAgy = fs.existsSync(localAgy) ? localAgy : 'agy';
    return {
        bin: agyBin ?? process.env.AGY_BIN ?? defAgy,
        model: m,
        args: [
            '--agent',
            'reader',
            '--settings',
            JSON.stringify({ trustedWorkspaces: [workDir] }),
            '--disable-slash-commands',
            '--model',
            m,
            '--output-format',
            'json',
            '-p',
            prompt,
        ],
    };
}

/** Last assistant text in `codex exec --json` event output; falls back to the raw stdout when no event carries text. */
export function parseCodexAnswer(stdout) {
    const text = String(stdout ?? '');
    let lastText = '';
    for (const line of text.trim().split(/\r?\n/u)) {
        if (!line.trimStart().startsWith('{')) continue;
        try {
            const ev = JSON.parse(line);
            if (typeof ev.response === 'string' && ev.response.trim()) lastText = ev.response;
            else if (typeof ev.result === 'string' && ev.result.trim()) lastText = ev.result;
            else if (typeof ev.item?.text === 'string' && ev.item.text.trim()) lastText = ev.item.text;
            else if (typeof ev.message?.content === 'string' && ev.message.content.trim()) {
                lastText = ev.message.content;
            } else if (Array.isArray(ev.item?.content)) {
                const joined = ev.item.content
                    .map((c) => c?.text ?? '')
                    .filter(Boolean)
                    .join('\n');
                if (joined.trim()) lastText = joined;
            }
        } catch {
            // Non-JSON diagnostic lines are skipped.
        }
    }
    return lastText || text;
}

export function parseRunnerOutput({ stdout, runner = 'gemini', cell, model, exitCode, wallSeconds }) {
    const text = String(stdout ?? '');
    let cli = {};
    let ans;
    if (runner === 'codex') {
        ans = parseCodexAnswer(text);
    } else {
        try {
            const lines = text
                .trim()
                .split(/\r?\n/)
                .filter((l) => l.trimStart().startsWith('{'));
            cli = lines.length ? JSON.parse(lines.at(-1)) : {};
            ans = cli.response ?? cli.result ?? '';
        } catch {
            // Output that is not a JSON envelope is kept as the raw answer text.
            ans = text;
        }
    }
    const u = cli.usage ?? {};
    const input =
        runner === 'claude'
            ? (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0)
            : (u.input_tokens ?? null);
    const output = u.output_tokens ?? null;
    // agy's output_tokens already includes thinking_tokens.
    const total = u.total_tokens ?? (input !== null && output !== null ? input + output : null);
    return {
        cell,
        runner,
        model,
        exit_code: exitCode,
        status: cli.status ?? (exitCode === 0 ? 'SUCCESS' : 'ERROR'),
        answer: ans,
        result: ans,
        input_tokens: input,
        output_tokens: output,
        thinking_tokens: u.thinking_tokens ?? u.output_tokens_details?.thinking_tokens ?? null,
        cache_read_tokens: u.cache_read_tokens ?? u.cache_read_input_tokens ?? null,
        total_tokens: total,
        num_turns: cli.num_turns ?? null,
        duration_seconds: cli.duration_seconds ?? (cli.duration_ms != null ? cli.duration_ms / 1000 : null),
        wall_seconds: Math.round(wallSeconds * 1000) / 1000,
        cost_usd: cli.total_cost_usd ?? cli.cost_usd ?? null,
        conversation_id: cli.conversation_id ?? cli.session_id ?? null,
        usage: u,
    };
}

function defaultSpawn({ bin, args, cwd, timeoutMs = 900_000 }) {
    return new Promise((resolve, reject) => {
        const child = spawn(bin, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '',
            stderr = '',
            timedOut = false;
        const timer = setTimeout(() => {
            timedOut = true;
            child.kill('SIGKILL');
        }, timeoutMs);
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (c) => (stdout += c));
        child.stderr.on('data', (c) => (stderr += c));
        child.on('error', (err) => {
            clearTimeout(timer);
            reject(err);
        });
        child.on('close', (code) => {
            clearTimeout(timer);
            resolve({ exitCode: timedOut ? 124 : (code ?? 1), stdout, stderr });
        });
    });
}

export async function runIsolatedPrompt({
    cell = 'isolated',
    runner = 'claude',
    model,
    prompt,
    files = {},
    timeoutMs = 900_000,
    agyBin,
    claudeBin,
    codexBin,
    spawnImpl = defaultSpawn,
}) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-eval-reader-'));
    try {
        for (const [relDest, srcPath] of Object.entries(files)) {
            if (!srcPath) continue;
            const target = path.join(tmp, relDest);
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.cpSync(srcPath, target, { recursive: true });
        }
        const agentMd = path.join(tmp, '.agents', 'agents', 'reader.md');
        if (!fs.existsSync(agentMd)) {
            fs.mkdirSync(path.dirname(agentMd), { recursive: true });
            fs.writeFileSync(agentMd, READER_AGENT_MD);
        }
        const builtPrompt = typeof prompt === 'function' ? prompt(tmp, runner) : prompt;
        const cmd = buildRunnerCommand({
            runner,
            model,
            prompt: builtPrompt,
            workDir: tmp,
            agyBin,
            claudeBin,
            codexBin,
        });
        const t0 = performance.now();
        const { exitCode, stdout, stderr } = await spawnImpl({
            bin: cmd.bin,
            args: cmd.args,
            cwd: tmp,
            timeoutMs,
            cell,
        });
        const rec = parseRunnerOutput({
            stdout,
            runner,
            cell,
            model: cmd.model,
            exitCode,
            wallSeconds: (performance.now() - t0) / 1000,
        });
        return { rec, stderr };
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
}

export async function runCells({
    cellsDir,
    outDir,
    runner = 'gemini',
    model,
    reps = 5,
    parallel = 1,
    timeoutMs = 900_000,
    agyBin,
    claudeBin,
    spawnImpl = defaultSpawn,
}) {
    const resolvedCells = assertOutsideRepo(cellsDir, 'cells directory');
    const resolvedOut = assertOutsideRepo(outDir, 'runs output directory');
    fs.mkdirSync(resolvedOut, { recursive: true });
    const names = fs
        .readdirSync(resolvedCells, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
        .map((e) => e.name)
        .sort();
    const jobs = names.flatMap((name) => {
        const src = path.join(resolvedCells, name);
        if (/-r\d+$/.test(name)) return [{ runId: name, src }];
        if (name === 'empty' || name.endsWith('-empty')) return [{ runId: `${name}-r1`, src }];
        return Array.from({ length: reps }, (_, i) => ({ runId: `${name}-r${i + 1}`, src }));
    });
    const records = new Array(jobs.length);
    let cursor = 0;
    async function worker() {
        while (cursor < jobs.length) {
            const idx = cursor++;
            const job = jobs[idx];
            const { rec, stderr } = await runIsolatedPrompt({
                cell: job.runId,
                runner,
                model,
                prompt: (workDir, r) => buildReaderPrompt(workDir, r),
                files: { '.': job.src },
                timeoutMs,
                agyBin,
                claudeBin,
                spawnImpl,
            });
            fs.writeFileSync(path.join(resolvedOut, `${job.runId}.json`), JSON.stringify(rec, null, 1) + '\n');
            if (stderr) fs.writeFileSync(path.join(resolvedOut, `${job.runId}.err`), stderr);
            records[idx] = rec;
        }
    }
    await Promise.all(Array.from({ length: Math.min(parallel, Math.max(1, jobs.length)) }, () => worker()));
    return records;
}

if (import.meta.main) {
    const { values } = parseArgs({
        options: {
            cells: { type: 'string' },
            out: { type: 'string' },
            runner: { type: 'string' },
            model: { type: 'string' },
            reps: { type: 'string' },
            parallel: { type: 'string' },
        },
    });
    const recs = await runCells({
        cellsDir: values.cells,
        outDir: values.out,
        runner: values.runner ?? 'gemini',
        model: values.model,
        reps: values.reps !== undefined ? Number.parseInt(values.reps, 10) : 5,
        parallel: values.parallel !== undefined ? Number.parseInt(values.parallel, 10) : 1,
    });
    console.log(`Completed ${recs.length} reader runs in ${values.out}`);
}
