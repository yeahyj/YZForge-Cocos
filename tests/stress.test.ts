import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { evaluateStress, runStress } from '../tools/forge/stress.mjs';

const entry = fileURLToPath(new URL('../tools/forge/stress.mjs', import.meta.url));
function cli(...args: string[]) {
    const run = spawnSync(process.execPath, [entry, ...args], { encoding: 'utf8', timeout: 30000 });
    assert.ifError(run.error);
    assert.equal(run.stderr, '');
    return { code: run.status, report: JSON.parse(run.stdout) };
}

it('runs the framework workload in a bounded worker and compares structural and timing baselines', async (t) => {
    const temp = resolve(tmpdir());
    const dir = await mkdtemp(join(temp, 'forge-pressure-'));
    assert.equal(dirname(dir), temp);
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = join(dir, 'baseline.json');
    const { code, report } = cli('--rounds', '4', '--output', file);
    assert.deepEqual(report.diagnostics, []);
    assert.equal(code, 0);
    assert.equal(report.ok, true);
    assert.equal(report.schema, 'forge/stress/v1');
    assert.equal(report.collection, 'natural');
    assert.equal(report.rounds, 4);
    assert.equal(report.rows, 100000);
    const { counts, growth } = report;
    assert.equal(counts.pages, 8);
    assert.equal(counts.popups, 8);
    assert.equal(counts.sessions, 12);
    assert.equal(counts.effects, 8);
    assert(counts.listBindings >= 120);
    for (const key of ['storageFaults', 'resumes', 'loads', 'cancelled', 'releases']) assert.equal(counts[key], 4);
    assert.equal(growth.diskKeys.peak, 4);
    assert.equal(growth.reactiveEdges.peak, 1);
    assert.equal(growth.tasks.peak, 0);
    assert.equal(growth.leases.peak, 0);
    assert.equal(growth.windowNodes.peak, 0);
    for (const stat of Object.values<{ net: number; increasingSteps: number }>(growth)) {
        assert.equal(stat.net, 0);
        assert.equal(stat.increasingSteps, 0);
    }
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), report);
    const repeat = await runStress({ rounds: '4', baseline: file, 'noise-ms': '30000' });
    assert.deepEqual(repeat.diagnostics, []);
    assert.deepEqual(repeat.counts, counts);

    const transient = structuredClone(report);
    transient.growth.scopes.peak++;
    transient.growth.scopes.peakRound = 2;
    const residual = evaluateStress(transient);
    assert.equal(residual.ok, false);
    assert.deepEqual(residual.diagnostics, [
        { metric: 'growth.scopes', round: 2, current: growth.scopes.peak + 1, limit: growth.scopes.first },
    ]);
    const slower = structuredClone(report);
    slower.timing.meanMs = 2 * report.timing.meanMs + 1;
    const rejected = evaluateStress(slower, report);
    assert.equal(rejected.ok, false);
    assert.equal(rejected.diagnostics[0].metric, 'timing.meanMs');
    const extra = structuredClone(report);
    extra.growth.cleanups.peak++;
    extra.growth.cleanups.first++;
    assert.equal(evaluateStress(extra, report).diagnostics[0].metric, 'peak.cleanups');
    const heap = structuredClone(report);
    heap.memory.heapUsed.net = 1025;
    const budget = evaluateStress(heap, undefined, { regression: 25, noiseMs: 0.05, heapBytes: 1024 });
    assert.deepEqual(budget.diagnostics, [{ metric: 'memory.heapUsed.net', current: 1025, limit: 1024 }]);
    assert.throws(() => evaluateStress(report, { ...report, rounds: 3 }), /Incompatible baseline rounds/);
    assert.throws(
        () => evaluateStress(report, { ...report, collection: 'forced' }),
        /Incompatible baseline collection/,
    );
    assert.throws(() => evaluateStress(report, { ...report, ok: false }), /passing stress baseline/);
    assert.throws(() => evaluateStress(report, { ...report, timing: {} }), /Invalid baseline/);
});

it('rejects invalid budgets before starting and exits nonzero on a hard deadline', async () => {
    for (const options of [
        { rounds: '0' },
        { rounds: '0.5' },
        { rounds: '10000001' },
        { 'timeout-ms': '0' },
        { 'timeout-ms': '2147483648' },
        { 'max-regression': '-1' },
        { 'noise-ms': 'NaN' },
        { 'max-heap-growth-mib': '-2' },
    ])
        await assert.rejects(runStress(options), /Invalid --/);
    const { code, report } = cli('--rounds', '10000000', '--timeout-ms', '1');
    assert.equal(code, 1);
    assert.equal(report.ok, false);
    assert.match(report.diagnostics[0], /Stress timeout/);
});
