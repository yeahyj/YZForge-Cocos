import type { StorageBackend } from '@forge/contracts';

export interface StorageCall {
    /** Reset to zero by arm(). Counts attempted operations including the one that fails. */
    readonly index: number;
    readonly op: 'get' | 'set' | 'remove';
    readonly key: string;
}

type Fault = (call: StorageCall, phase: 'before' | 'after') => 'fail' | 'crash' | undefined;

/**
 * A single-process model of synchronous storage. Fail a single call or simulate power loss
 * by making every later access fail too. A fresh process only receives the durable bytes.
 */
export class FaultStorage implements StorageBackend {
    readonly files: Map<string, string>;
    readonly trace: StorageCall[] = [];
    private fault?: Fault;
    private offline = false;

    constructor(files?: Iterable<readonly [string, string]>) {
        this.files = new Map(files);
    }

    arm(fault?: Fault): void {
        this.trace.length = 0;
        this.fault = fault;
    }

    restart(): FaultStorage {
        return new FaultStorage(this.files);
    }

    private boundary(call: StorageCall, phase: 'before' | 'after'): void {
        const failure = this.fault?.(call, phase);
        if (!failure) return;
        if (failure === 'crash') this.offline = true;
        throw Error(`${failure} ${phase} ${call.op} #${call.index} ${call.key}`);
    }

    private begin(op: StorageCall['op'], key: string) {
        if (this.offline) throw Error('process stopped');
        const call = { index: this.trace.length, op, key };
        this.trace.push(call);
        this.boundary(call, 'before');
        return call;
    }

    getItem(key: string): string | null {
        const call = this.begin('get', key);
        const value = this.files.get(key) ?? null;
        this.boundary(call, 'after');
        return value;
    }

    setItem(key: string, value: string): void {
        const call = this.begin('set', key);
        this.files.set(key, value);
        this.boundary(call, 'after');
    }

    removeItem(key: string): void {
        const call = this.begin('remove', key);
        this.files.delete(key);
        this.boundary(call, 'after');
    }
}
