import assert from 'node:assert/strict';
import { it } from 'node:test';
import { createDouyinRecorder } from '../assets/forge/runtime/douyin-recorder';
import { createOperationController } from '../assets/forge/runtime/http';
import type { MiniGameRecorder } from '../assets/forge/runtime/channel-ads';

function recording(earlyStop: 'throws' | 'ignored' | 'confirmed', failFirstActiveStop = false) {
    let started: (() => void) | undefined;
    let stopped: Parameters<MiniGameRecorder['onStop']>[0] | undefined;
    let failed: Parameters<MiniGameRecorder['onError']>[0] | undefined;
    let running = false;
    const manager: MiniGameRecorder = {
        start() {},
        stop() {
            if (!running && earlyStop === 'throws') throw Error('not ready');
            if (!running && earlyStop === 'ignored') return;
            if (running && failFirstActiveStop) {
                failFirstActiveStop = false;
                throw Error('still starting');
            }
            running = false;
            stopped?.({ videoPath: 'clip', duration: 5 });
        },
        onStart(cb) {
            started = cb;
        },
        offStart(cb) {
            if (started === cb) started = undefined;
        },
        onStop(cb) {
            stopped = cb;
        },
        offStop(cb) {
            if (stopped === cb) stopped = undefined;
        },
        onError(cb) {
            failed = cb;
        },
        offError(cb) {
            if (failed === cb) failed = undefined;
        },
    };
    const open = () =>
        createDouyinRecorder({ shareAppMessage() {}, getGameRecorderManager: () => manager }, () => ({
            title: '',
            topic: '',
        }))!;
    const binding = open();
    const controller = createOperationController();
    const starting = binding.recorder.start(controller.signal);
    return {
        binding,
        open,
        controller,
        starting,
        confirmStart() {
            running = true;
            started?.();
        },
        confirmError() {
            failed?.('unavailable');
        },
        assertStopped() {
            assert.equal(running, false);
        },
        assertDetached() {
            assert.deepEqual([started, stopped, failed], [undefined, undefined, undefined]);
        },
    };
}

it('stops a late host recording after abort, even if the first stop was ineffective', async () => {
    for (const behavior of ['throws', 'ignored'] as const) {
        const host = recording(behavior);
        host.controller.abort(Error('cancel'));
        await assert.rejects(host.starting, /cancel/);
        host.confirmStart();
        host.assertStopped();
        assert.equal(host.binding.recorder.snapshot().state, 'idle');
        assert.equal(host.binding.recorder.snapshot().videoPath, undefined);
        const signal = createOperationController().signal;
        const retry = host.binding.recorder.start(signal);
        host.confirmStart();
        await retry;
        assert.equal((await host.binding.recorder.stop(signal)).status, 'ready');
        host.binding.stop();
        host.assertDetached();
    }
});

it('keeps late callbacks away from a new SDK session until the interrupted host has drained', async () => {
    const host = recording('ignored', true);
    const signal = createOperationController().signal;
    host.binding.stop();
    await assert.rejects(host.starting, { code: 'FORGE_SCOPE_DISPOSED' });
    const next = host.open();
    await assert.rejects(next.recorder.start(signal), { code: 'SDK_BUSY' });
    host.confirmStart();
    await Promise.resolve();
    host.assertStopped();
    host.assertDetached();
    const retry = next.recorder.start(signal);
    host.confirmStart();
    await retry;
    next.stop();
    host.assertStopped();
    host.assertDetached();
});

it('rolls back a partial registration and trusts synchronous recorder confirmations over a later throw', async () => {
    let start!: () => void, stop!: () => void;
    let blocked = true,
        detached = 0;
    const manager: MiniGameRecorder = {
        onStart(cb) {
            start = cb;
        },
        offStart() {
            detached++;
        },
        onStop(cb) {
            if (blocked) throw Error('no listener');
            stop = () => cb({ duration: 4, videoPath: 'clip' });
        },
        onError() {},
        start() {
            start();
            throw Error('after onStart');
        },
        stop() {
            stop();
            throw Error('after onStop');
        },
    };
    const binding = createDouyinRecorder({ shareAppMessage() {}, getGameRecorderManager: () => manager }, () => ({
        title: '',
        topic: '',
    }))!;
    const signal = createOperationController().signal;
    await assert.rejects(binding.recorder.start(signal), /no listener/);
    assert.equal(detached, 1);
    blocked = false;
    await binding.recorder.start(signal);
    assert.equal(binding.recorder.snapshot().state, 'recording');
    assert.equal((await binding.recorder.stop(signal)).status, 'ready');
    assert.equal(binding.recorder.snapshot().state, 'idle');
    binding.stop();
    assert.equal(detached, 2);
});

it('covers late start and error after SDK shutdown, then detaches all recorder listeners', async () => {
    for (const event of ['start', 'error', 'confirmed']) {
        const host = recording(event === 'confirmed' ? 'confirmed' : 'ignored');
        host.binding.stop();
        await assert.rejects(host.starting, { code: 'FORGE_SCOPE_DISPOSED' });
        if (event === 'start') host.confirmStart();
        if (event === 'error') host.confirmError();
        host.assertStopped();
        host.assertDetached();
    }
});

it('releases the shared recorder after the recording limit when the host never acknowledges cancellation', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const host = recording('ignored');
    host.binding.stop();
    await assert.rejects(host.starting, { code: 'FORGE_SCOPE_DISPOSED' });
    t.mock.timers.tick(300_000);
    host.assertDetached();
    const next = host.open();
    const retry = next.recorder.start(createOperationController().signal);
    host.confirmStart();
    await retry;
    next.stop();
    host.assertStopped();
    host.assertDetached();
});
