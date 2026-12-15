import assert from 'node:assert/strict';
import { it } from 'node:test';
import { Scope, SystemClockDriver, TransactionalPersistStore } from '@forge/core';
import { createSdkScenario, GameSdk, standaloneGameConfig } from '@forge/runtime/channels';
import { memory } from './helpers/ledger-memory.ts';

for (const pause of ['query', 'verify', 'finish'] as const) {
    it('stops recovery at SDK shutdown during ' + pause + ' and resumes only in the next session', async () => {
        const { disk } = memory();
        const journal = TransactionalPersistStore.open(disk, 'test:');
        const store = journal.openLedger({
            ledgerId: 'money',
            initialState: () => 0,
            validateState: (n): n is number => Number.isSafeInteger(n),
        });
        const events: string[] = [];
        const tx = { orderId: 'first', productId: 'coins', channelToken: 'platform' };
        let notify!: () => void, resume!: () => void;
        const entered = new Promise<void>((resolve) => {
            notify = resolve;
        });
        const release = new Promise<void>((resolve) => {
            resume = resolve;
        });
        let pending = true;
        async function step(name: string) {
            events.push(name);
            if (name === pause) {
                notify();
                await release;
            }
        }
        async function start() {
            const owner = new Scope();
            const sdk = new GameSdk({
                owner,
                adapter: createSdkScenario().adapter,
                config: standaloneGameConfig,
                runtime: { platform: 'web', preview: true },
                clock: new SystemClockDriver(),
            });
            await sdk.initialize();
            const purchases = sdk.createPurchases<number, number>({
                store,
                channel: 'scenario',
                recipientId: 'A',
                driver: {
                    async requestPayment() {
                        throw Error('unexpected cashier');
                    },
                    async queryUnfinishedTransactions() {
                        await step('query');
                        return pending ? [tx] : [];
                    },
                    async finishTransaction() {
                        await step('finish');
                        pending = false;
                    },
                },
                async verifyWithServer() {
                    await step('verify');
                    return { status: 'valid', recipientId: 'A' };
                },
                buildFallbackPayload: () => 7,
                applyGrant: (n, delta) => n + delta,
            });
            return { sdk, owner, purchases };
        }
        const first = await start();
        const recovery = first.purchases.recoverPendingOrders();
        await entered;
        const closed = first.sdk.close();
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(first.sdk.inspect().phase, 'closing');
        assert.ok(first.sdk.inspect().requests.physical > 0);
        await assert.rejects(first.purchases.recoverPendingOrders(), { code: 'FORGE_SCOPE_DISPOSED' });
        resume();
        await closed;
        first.owner.dispose();
        assert.equal(await recovery, pause === 'finish' ? 1 : 0);
        assert.equal(store.getState(), pause === 'finish' ? 7 : 0);
        assert.equal(first.sdk.inspect().requests.physical, 0);
        await assert.rejects(first.purchases.recoverPendingOrders(), { code: 'FORGE_SCOPE_DISPOSED' });
        await assert.rejects(first.purchases.purchase('new', 'coins', 1), { code: 'FORGE_SCOPE_DISPOSED' });
        assert.deepEqual(
            events,
            ['query', 'verify', 'finish'].slice(0, ['query', 'verify', 'finish'].indexOf(pause) + 1),
        );
        const next = await start();
        assert.equal(await next.purchases.recoverPendingOrders(), pause === 'finish' ? 0 : 1);
        assert.equal(await next.purchases.recoverPendingOrders(), 0);
        assert.equal(events.filter((step) => step === 'finish').length, 1);
        assert.equal(store.getState(), 7);
        await next.sdk.close();
        next.owner.dispose();
        journal.dispose();
    });
}
