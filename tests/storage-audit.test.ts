import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { PersistKey } from '@forge/contracts';
import { TransactionalPersistStore, exportSave, inspectSave, verifySaveMigration, writeDualSlot } from '@forge/core';
import { FaultStorage } from './helpers/fault-storage';

const prefix = 'game:v2:';
const key: PersistKey<string> = {
    id: 'progress/secret',
    version: 1,
    defaultValue: () => '',
    validate: (v): v is string => typeof v === 'string',
};
const backup = prefix + '@backup/' + encodeURIComponent(key.id);
const primary = prefix + key.id;
const wal = prefix + '@wal';

it('summarizes missing, damaged, stale and conflicting copies without exposing values, keys or players', () => {
    const disk = new FaultStorage();
    writeDualSlot(disk, prefix, key, 'private', 1);
    writeDualSlot(disk, prefix, key, 'updated', 2);
    writeDualSlot(disk, prefix, { ...key, id: 'damaged' }, 'private', 1);
    disk.files.set(prefix + 'damaged', 'truncated');
    disk.files.set(prefix + '@backup/%', 'invalid escape');
    disk.files.set(prefix + 'missing', disk.files.get(primary)!);
    disk.files.set(prefix + 'diverged', disk.files.get(backup)!);
    writeDualSlot(disk, 'other:', key, 'another value', 1);
    disk.files.set(prefix + '@backup/diverged', disk.files.get('other:' + key.id)!);
    disk.files.set(prefix + '@ns/player/private', 'subtree');
    disk.arm();
    const before = new Map(disk.files);
    const report = inspectSave(disk, prefix, disk.files.keys());
    assert.deepEqual(report, {
        journal: 'absent',
        records: 4,
        physicalSlots: 8,
        damagedSlots: 2,
        missingReplicas: 1,
        differentSequences: 1,
        conflicts: 1,
    });
    assert.ok(Object.isFrozen(report));
    assert.ok(
        disk.trace.every((call) => call.op === 'get' && call.key.startsWith(prefix) && !call.key.includes('player')),
    );
    assert.deepEqual(disk.files, before);
});

it('exports only the requested namespace, preserving raw bytes and excluding pending in-memory preferences', () => {
    const disk = new FaultStorage();
    const root = TransactionalPersistStore.open(disk, prefix);
    const owner = root.in('A/1');
    const rival = root.in('A/10');
    for (const tx of [root, owner, rival, owner.in('child')]) tx.transaction(() => tx.set(key, tx.prefix));
    const local = owner.prefix;
    assert.throws(() => exportSave(owner, local, disk.files.keys()), { code: 'FORGE_STORAGE_BACKEND_INVALID' });
    owner.set(key, 'not on disk');
    disk.files.set(local + 'damaged', 'broken');
    disk.arm();
    const copy = exportSave(disk, local, [...disk.files.keys(), local + key.id]);
    assert.ok(Object.isFrozen(copy) && Object.isFrozen(copy.entries) && copy.entries.every(Object.isFrozen));
    assert.equal(copy.format, 'forge-snapshot-v1');
    assert.equal(copy.prefix, local);
    assert.equal(copy.entries.length, 3);
    assert.ok(disk.trace.every((call) => call.op === 'get' && call.key.startsWith(local)));
    assert.equal(owner.pendingCount, 1);
    assert.equal(owner.get(key), 'not on disk');
    const restored = new FaultStorage(copy.entries);
    assert.equal(restored.files.get(local + 'damaged'), 'broken');
    assert.equal(TransactionalPersistStore.open(restored, local).get(key), local);
    assert.throws(() => exportSave(disk, prefix + '@ns/', disk.files.keys()), { code: 'FORGE_STORAGE_PREFIX' });
    assert.throws(() => exportSave(disk, '', disk.files.keys()), { code: 'FORGE_STORAGE_PREFIX' });
    root.dispose();
});

it('inspects a pending WAL without draining it and preserves enough data for cold replay', (t) => {
    t.mock.method(console, 'error', () => {});
    const disk = new FaultStorage();
    const tx = TransactionalPersistStore.open(disk, prefix);
    writeDualSlot(disk, prefix, { ...key, id: 'removed' }, 'old', 1);
    disk.arm(({ op, key }) => (op !== 'get' && key !== wal ? 'fail' : undefined));
    tx.transaction(() => {
        tx.remove({ ...key, id: 'removed' });
        tx.set(key, 'new');
    });
    assert.equal(tx.inspect().journalPending, true);
    const before = new Map(disk.files);
    disk.arm();
    assert.deepEqual(inspectSave(disk, prefix, disk.files.keys()), {
        journal: 'pending',
        records: 1,
        physicalSlots: 3,
        damagedSlots: 0,
        missingReplicas: 0,
        differentSequences: 0,
        conflicts: 0,
    });
    const copy = exportSave(disk, prefix, disk.files.keys());
    assert.deepEqual(new Map(copy.entries), before);
    assert.deepEqual(disk.files, before);
    assert.ok(disk.trace.every((call) => call.op === 'get'));
    assert.equal(tx.inspect().journalPending, true);
    const next = TransactionalPersistStore.open(new FaultStorage(copy.entries), prefix);
    assert.equal(next.get(key), 'new');
    assert.equal(next.read({ ...key, id: 'removed' }).status, 'defaulted');
    assert.equal(next.inspect().journalPending, false);
    tx.dispose();
});

function log(entries: unknown[], version = 2) {
    const disk = new FaultStorage();
    const payload: PersistKey<unknown[]> = { id: 'log', version, validate: Array.isArray, defaultValue: () => [] };
    writeDualSlot(disk, prefix, payload, entries, 1);
    return disk.files.get(prefix + 'log')!;
}

it('applies the same WAL validation as cold recovery without touching evidence or the live coordinator', () => {
    const disk = new FaultStorage();
    const tx = TransactionalPersistStore.open(disk, prefix);
    for (const [raw, expected] of [
        ['malformed', 'corrupted'],
        [log([], 3), 'incompatible'],
        [log([[primary, 'malformed']]), 'corrupted'],
        [
            log([
                [primary, null],
                [primary, null],
            ]),
            'corrupted',
        ],
        [log([[prefix + '@backup/%61', null]]), 'corrupted'],
        [log([[prefix + '@ns/A/key', null]]), 'corrupted'],
    ] as const) {
        disk.files.set(wal, raw);
        assert.equal(inspectSave(disk, prefix, []).journal, expected);
        assert.deepEqual(exportSave(disk, prefix, []).entries, [[wal, raw]]);
        assert.equal(tx.inspect().journalPending, false);
        const reboot = disk.restart();
        assert.throws(() => TransactionalPersistStore.open(reboot, prefix), {
            code: expected === 'incompatible' ? 'FORGE_STORAGE_INCOMPATIBLE' : 'FORGE_STORAGE_CORRUPT',
        });
        assert.equal(reboot.files.get(wal), raw);
    }
});

it('rejects unstable key lists, WAL changes and failed reads instead of exporting incomplete copies', () => {
    const disk = new FaultStorage();
    assert.throws(() => exportSave(disk, prefix, [primary]), { code: 'FORGE_STORAGE_SNAPSHOT_CHANGED' });
    disk.arm(({ index }, phase) => {
        if (index === 0 && phase === 'after') disk.files.set(wal, 'changed');
        return undefined;
    });
    assert.throws(() => inspectSave(disk, prefix, []), { code: 'FORGE_STORAGE_SNAPSHOT_CHANGED' });
    disk.arm(() => 'fail');
    assert.throws(() => exportSave(disk, prefix, []), /fail before get/);
});

it('runs every migration step on an isolated JSON copy and verifies that the target version reloads', () => {
    const sample = { version: 1, value: { score: 8 } };
    const current: PersistKey<string> = {
        ...key,
        version: 3,
        migrations: {
            1: (value) => ++(value as { score: number }).score,
            2: (value) => 'score=' + String(value),
        },
    };
    assert.equal(verifySaveMigration(current, sample), 'score=9');
    assert.equal(sample.value.score, 8);
    assert.equal(verifySaveMigration(current, { version: 2, value: 8 }), 'score=8');
    assert.equal(verifySaveMigration(current, { version: 3, value: 'ok' }), 'ok');
});

it('rejects incomplete, future, invalid, asynchronous or nondeterministic migration paths', () => {
    const sample = { version: 1, value: 'data' };
    const current = { ...key, version: 2 };
    const run = (step: (v: unknown) => unknown) => verifySaveMigration({ ...current, migrations: { 1: step } }, sample);
    assert.throws(() => verifySaveMigration(current, sample), { code: 'FORGE_STORAGE_MIGRATION_MISSING' });
    assert.throws(() => verifySaveMigration(current, { ...sample, version: 3 }), {
        code: 'FORGE_STORAGE_INCOMPATIBLE',
    });
    assert.throws(() => run(() => 3), { code: 'FORGE_STORAGE_INVALID' });
    assert.throws(() => run(async () => 'never'), { code: 'FORGE_ASYNC_FORBIDDEN' });
    assert.throws(() => run(() => Promise.resolve('never')), { code: 'FORGE_ASYNC_FORBIDDEN' });
    let i = 0;
    assert.throws(() => run(() => String(i++)), { code: 'FORGE_STORAGE_MIGRATION_UNSTABLE' });
});
