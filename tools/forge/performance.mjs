import { randomUUID } from 'node:crypto';
import {
    openSync,
    closeSync,
    readFileSync,
    writeFileSync,
    mkdirSync,
    statSync,
    lstatSync,
    renameSync,
    unlinkSync,
} from 'node:fs';
import { dirname, resolve, join } from 'node:path';
import assert from 'node:assert/strict';

export function readReport(filename) {
    return JSON.parse(readFileSync(filename, 'utf8').replace(/^\uFEFF/, ''));
}

export function saveReport(filename, value, protectedPaths = []) {
    assert(filename.endsWith('.json'), 'Expected a .json destination');
    const target = resolve(filename);
    const output = lstatSync(target, { bigint: true, throwIfNoEntry: false });
    const message = 'Choose an output different from the input or baseline';
    if (output) assert(output.isFile(), 'Expected a regular output file');
    for (const path of protectedPaths) {
        if (path === undefined) continue;
        assert(resolve(path).toLowerCase() !== target.toLowerCase(), message);
        if (!output) continue;
        const source = statSync(path, { bigint: true });
        assert(output.dev !== source.dev || output.ino !== source.ino, message);
    }
    const dir = dirname(target);
    mkdirSync(dir, { recursive: true });
    // 同目录替换，避免截断已有文件及其硬链接。独占创建失败时不清理别人的文件。
    const temp = join(dir, '.forge-' + randomUUID() + '.tmp');
    const data = JSON.stringify(value, null, 2) + '\n';
    const file = openSync(temp, 'wx');
    try {
        try {
            writeFileSync(file, data);
        } finally {
            closeSync(file);
        }
        renameSync(temp, target);
    } catch (error) {
        unlinkSync(temp);
        throw error;
    }
}

export function numberOption(values, key, fallback) {
    if (values[key] === undefined) return fallback;
    const n = Number(values[key]);
    assert(values[key].trim() && Number.isFinite(n) && n >= 0, 'Invalid --' + key);
    return n;
}

export function compareMetrics(current, baseline, percent, noise, diagnostics, path = '') {
    if (typeof current === 'number') {
        assert(Number.isFinite(baseline) && baseline >= 0, 'Invalid baseline ' + path);
        const limit = baseline + Math.max(noise, (baseline * percent) / 100);
        if (current > limit) diagnostics.push({ metric: path, current, baseline, limit });
        return;
    }
    assert(
        baseline && typeof baseline === 'object' && Array.isArray(current) === Array.isArray(baseline),
        'Invalid baseline ' + path,
    );
    assert.deepEqual(Object.keys(current).sort(), Object.keys(baseline).sort(), 'Metric mismatch in ' + path);
    for (const key of Object.keys(current))
        compareMetrics(current[key], baseline[key], percent, noise, diagnostics, path + '.' + key);
}

export function compareBench(current, baseline, percent = 25, noiseMs = 0.2) {
    for (const key of ['schema', 'suite', 'node', 'platform', 'arch', 'warmups', 'samples']) {
        assert.equal(current[key], baseline[key], 'Incompatible baseline ' + key);
    }
    const diagnostics = [];
    compareMetrics(current.medianMs, baseline.medianMs, percent, noiseMs, diagnostics, 'medianMs');
    compareMetrics(current.storage, baseline.storage, 0, 0, diagnostics, 'storage');
    return diagnostics;
}
