import type { ScopeContract } from '../contracts';
import { ForgeError, forgeInvariant } from '../core/errors';

export type HttpMethod = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS';

export interface HttpRequest {
    readonly url: string;
    readonly method?: HttpMethod;
    readonly query?: Readonly<Record<string, string | number | boolean | undefined>>;
    readonly headers?: Readonly<Record<string, string>>;
    readonly body?: string;
    readonly timeoutMs?: number;
}

export interface TransportRequest {
    readonly url: string;
    readonly method: HttpMethod;
    readonly headers: Readonly<Record<string, string>>;
    readonly body?: string;
}

export interface HttpResponse {
    readonly status: number;
    readonly headers: Readonly<Record<string, string>>;
    readonly body: string;
}

export interface HttpAbortSignal {
    readonly aborted: boolean;
    readonly reason: unknown;
    throwIfAborted(): void;
    onAbort(listener: (reason: unknown) => void): () => void;
}

export interface HttpTransport {
    send(request: TransportRequest, signal: HttpAbortSignal): Promise<HttpResponse>;
}

export interface HttpClientOptions {
    readonly transport: HttpTransport;
    readonly baseUrl?: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly timeoutMs?: number;
    readonly schedule?: (callback: () => void, delayMs: number) => () => void;
}

export class HttpError extends ForgeError {
    readonly status?: number;
    declare readonly response?: HttpResponse;

    constructor(code: string, message: string, status?: number, response?: HttpResponse, cause?: unknown) {
        super(code, message, status === undefined ? undefined : { status });
        this.name = 'HttpError';
        if (cause !== undefined) Object.defineProperty(this, 'cause', { value: cause });
        this.status = status;
        if (response) {
            Object.defineProperty(this, 'response', {
                value: Object.freeze({
                    status: response.status,
                    headers: normalizeHeaders(response.headers),
                    body: response.body,
                }),
                enumerable: false,
            });
        }
    }
}

export function jsonBody(value: unknown): Pick<HttpRequest, 'body' | 'headers'> {
    let body: string | undefined;
    try {
        body = JSON.stringify(value);
    } catch {
        throw new HttpError('HTTP_REQUEST_INVALID', 'Request body cannot be encoded as JSON');
    }
    forgeInvariant(body !== undefined, 'HTTP_REQUEST_INVALID', 'Request body cannot be encoded as JSON');
    return { body, headers: { 'content-type': 'application/json; charset=utf-8' } };
}

function normalizeHeaders(
    ...sources: Array<Readonly<Record<string, string>> | undefined>
): Readonly<Record<string, string>> {
    const result: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const source of sources) {
        for (const [name, value] of Object.entries(source ?? {})) {
            forgeInvariant(
                /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) && typeof value === 'string' && !/[\r\n]/.test(value),
                'HTTP_REQUEST_INVALID',
                'Invalid HTTP header',
            );
            result[name.toLowerCase()] = value;
        }
    }
    return Object.freeze(result);
}

function isAbsoluteHttpUrl(url: string): boolean {
    return /^https?:\/\/(?:\[[0-9a-f:.]+\]|[^\s/@?#:\\]+)(?::\d{1,5})?(?:[/?][^\s#\\]*)?$/i.test(url);
}

function validateTimeoutMs(value: number): number {
    forgeInvariant(
        Number.isFinite(value) && value > 0 && value <= 2147483647,
        'HTTP_REQUEST_INVALID',
        'Timeout must be a positive finite millisecond duration',
    );
    return value;
}

function createScopeAbortController(owner: ScopeContract): {
    readonly signal: HttpAbortSignal;
    abort: (reason: unknown) => void;
    dispose: () => void;
} {
    let aborted = owner.disposed;
    let reason: unknown = aborted ? new ForgeError('FORGE_SCOPE_DISPOSED', 'Scope already disposed') : undefined;
    const listeners = new Set<(r: unknown) => void>();

    const abort = (nextReason: unknown) => {
        if (aborted) return;
        aborted = true;
        reason = nextReason;
        for (const fn of Array.from(listeners)) {
            listeners.delete(fn);
            fn(reason);
        }
    };

    const detachOwner = aborted
        ? () => {}
        : owner.onDispose(() => {
              abort(new ForgeError('FORGE_SCOPE_DISPOSED', `Scope "${owner.label}" disposed during HTTP request`));
          });

    return {
        signal: {
            get aborted() {
                return aborted;
            },
            get reason() {
                return reason;
            },
            throwIfAborted() {
                if (aborted) throw reason;
            },
            onAbort(listener) {
                if (aborted) {
                    listener(reason);
                    return () => {};
                }
                listeners.add(listener);
                return () => {
                    listeners.delete(listener);
                };
            },
        },
        abort,
        dispose() {
            detachOwner();
            listeners.clear();
        },
    };
}

export class HttpClient {
    private readonly defaults: Readonly<Record<string, string>>;
    private readonly defaultTimeout: number;
    private readonly base: string;
    private pending = 0;

    constructor(private readonly options: HttpClientOptions) {
        this.options = Object.freeze({ ...options });
        this.base = options.baseUrl?.replace(/\/+$/, '') ?? '';
        forgeInvariant(
            !this.base || (isAbsoluteHttpUrl(this.base) && !this.base.includes('?')),
            'HTTP_REQUEST_INVALID',
            'baseUrl must be an absolute http(s) URL without query parameters',
        );
        this.defaults = normalizeHeaders(options.headers);
        this.defaultTimeout = validateTimeoutMs(options.timeoutMs ?? 10000);
    }

    request(input: HttpRequest, owner: ScopeContract): Promise<HttpResponse> {
        if (owner.disposed) {
            return Promise.reject(new ForgeError('FORGE_SCOPE_DISPOSED', `Scope "${owner.label}" is disposed`));
        }
        const method = input.method ?? 'GET';
        forgeInvariant(
            ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(method),
            'HTTP_REQUEST_INVALID',
            'Invalid HTTP method',
        );
        forgeInvariant(
            input.body === undefined || (typeof input.body === 'string' && method !== 'GET' && method !== 'HEAD'),
            'HTTP_REQUEST_INVALID',
            'GET/HEAD cannot carry a body',
        );
        const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(input.url);
        forgeInvariant(!hasScheme || isAbsoluteHttpUrl(input.url), 'HTTP_REQUEST_INVALID', 'Invalid absolute URL');
        let url = hasScheme ? input.url : `${this.base}/${input.url.replace(/^\//, '')}`;
        forgeInvariant(
            isAbsoluteHttpUrl(url) &&
                !input.url.startsWith('//') &&
                !input.url.includes('#') &&
                !input.url.includes('\\'),
            'HTTP_REQUEST_INVALID',
            'Invalid request URL',
        );
        const origin = (value: string) => /^https?:\/\/[^/?#]+/i.exec(value)?.[0].toLowerCase();
        forgeInvariant(
            !this.base || origin(url) === origin(this.base),
            'HTTP_REQUEST_INVALID',
            'Cross-origin request rejected',
        );

        const query = Object.entries(input.query ?? {})
            .filter(([, value]) => value !== undefined)
            .map(([key, value]) => {
                forgeInvariant(
                    ['string', 'number', 'boolean'].includes(typeof value) &&
                        (typeof value !== 'number' || Number.isFinite(value)),
                    'HTTP_REQUEST_INVALID',
                    'Invalid query parameter',
                );
                return `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`;
            })
            .join('&');
        if (query) url += `${url.includes('?') ? '&' : '?'}${query}`;

        const request: TransportRequest = Object.freeze({
            url,
            method,
            headers: normalizeHeaders(this.defaults, input.headers),
            body: input.body,
        });
        const duration = validateTimeoutMs(input.timeoutMs ?? this.defaultTimeout);
        const controller = createScopeAbortController(owner);
        const schedule =
            this.options.schedule ??
            ((callback, delayMs) => {
                const timer = setTimeout(callback, delayMs);
                return () => clearTimeout(timer);
            });

        let timedOut = false;
        const clearTimer = schedule(() => {
            timedOut = true;
            controller.abort(new HttpError('HTTP_TIMEOUT', 'HTTP request timed out'));
        }, duration);

        this.pending++;
        const rawTask = (async () => {
            controller.signal.throwIfAborted();
            let abortReject!: (err: unknown) => void;
            const abortPromise = new Promise<never>((_resolve, reject) => {
                abortReject = reject;
            });
            const offAbort = controller.signal.onAbort((r) => abortReject(r));
            try {
                const response = await Promise.race([
                    this.options.transport.send(request, controller.signal),
                    abortPromise,
                ]);
                controller.signal.throwIfAborted();
                if (
                    !Number.isInteger(response.status) ||
                    response.status < 100 ||
                    response.status > 599 ||
                    typeof response.body !== 'string'
                ) {
                    throw new HttpError('HTTP_NETWORK', 'Invalid transport response');
                }
                const normalized: HttpResponse = Object.freeze({
                    status: response.status,
                    headers: normalizeHeaders(response.headers),
                    body: response.body,
                });
                if (normalized.status < 200 || normalized.status >= 300) {
                    throw new HttpError(
                        'HTTP_STATUS',
                        `HTTP status ${normalized.status}`,
                        normalized.status,
                        normalized,
                    );
                }
                return normalized;
            } catch (error) {
                if (timedOut) throw new HttpError('HTTP_TIMEOUT', 'HTTP request timed out');
                if (controller.signal.aborted) throw controller.signal.reason;
                if (error instanceof HttpError) throw error;
                throw new HttpError('HTTP_NETWORK', 'Network transport failed', undefined, undefined, error);
            } finally {
                offAbort();
                clearTimer();
                controller.dispose();
                this.pending--;
            }
        })();

        return owner.guardAsync(rawTask, undefined, 'http-request');
    }

    async json<T>(input: HttpRequest, owner: ScopeContract, decode: (value: unknown) => T): Promise<T> {
        const response = await this.request(input, owner);
        if (owner.disposed) {
            throw new ForgeError('FORGE_SCOPE_DISPOSED', `Scope "${owner.label}" disposed before JSON decode`);
        }
        try {
            const value: unknown = response.body.length ? JSON.parse(response.body) : undefined;
            const decoded = decode(value);
            if (decoded && typeof (decoded as unknown as Promise<unknown>).then === 'function') {
                void Promise.resolve(decoded).catch(() => {});
                throw new Error('Async decoder forbidden');
            }
            return decoded;
        } catch {
            throw new HttpError('HTTP_DECODE', 'Invalid JSON or response schema');
        }
    }

    inspect(): { readonly pending: number } {
        return { pending: this.pending };
    }
}

function parseRawHeaders(raw: string): Readonly<Record<string, string>> {
    const result: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const line of raw.split(/\r?\n/)) {
        const colon = line.indexOf(':');
        if (colon <= 0) continue;
        const key = line.slice(0, colon).trim().toLowerCase();
        const value = line.slice(colon + 1).trim();
        result[key] = result[key] ? `${result[key]}, ${value}` : value;
    }
    return Object.freeze(result);
}

export function createXhrTransport(
    factory: () => XMLHttpRequest = () => new XMLHttpRequest(),
    withCredentials = false,
): HttpTransport {
    return {
        send: (request, signal) => {
            signal.throwIfAborted();
            return new Promise<HttpResponse>((resolve, reject) => {
                const xhr = factory();
                let done = false;
                let detach = () => {};
                const finish = (error?: unknown, response?: HttpResponse) => {
                    if (done) return;
                    done = true;
                    detach();
                    xhr.onload = xhr.onerror = xhr.onabort = xhr.ontimeout = null;
                    if (error) reject(error);
                    else resolve(response!);
                };
                try {
                    xhr.open(request.method, request.url, true);
                    xhr.responseType = 'text';
                    xhr.withCredentials = withCredentials;
                    for (const [key, value] of Object.entries(request.headers)) xhr.setRequestHeader(key, value);
                    xhr.onload = () => {
                        try {
                            finish(undefined, {
                                status: xhr.status,
                                body: xhr.responseText,
                                headers: parseRawHeaders(xhr.getAllResponseHeaders()),
                            });
                        } catch {
                            finish(new HttpError('HTTP_NETWORK', 'Failed reading XHR response'));
                        }
                    };
                    xhr.onerror = () => finish(new HttpError('HTTP_NETWORK', 'Network connection failed'));
                    xhr.onabort = () => finish(signal.reason ?? new HttpError('HTTP_NETWORK', 'XHR aborted'));
                    xhr.ontimeout = () => finish(new HttpError('HTTP_TIMEOUT', 'XHR timed out'));
                    detach = signal.onAbort((reason) => {
                        finish(reason);
                        try {
                            xhr.abort();
                        } catch {
                            /* Already settled */
                        }
                    });
                    if (!done) xhr.send(request.body ?? null);
                } catch (error) {
                    finish(error);
                }
            });
        },
    };
}

export interface MiniGameRequestApi {
    request(options: {
        url: string;
        method: string;
        data?: string;
        header: Readonly<Record<string, string>>;
        dataType: 'text' | 'string';
        responseType: 'text';
        success(response: { statusCode: number; data: string; header: Record<string, string> }): void;
        fail(error: unknown): void;
    }): { abort(): void };
}

export function createWechatTransport(api: MiniGameRequestApi, platformLabel = 'MiniGame'): HttpTransport {
    return {
        send: (request, signal) => {
            signal.throwIfAborted();
            return new Promise<HttpResponse>((resolve, reject) => {
                let done = false;
                let detach = () => {};
                let task: { abort(): void } | undefined;
                const finish = (error?: unknown, response?: HttpResponse) => {
                    if (done) return;
                    done = true;
                    detach();
                    if (error) reject(error);
                    else resolve(response!);
                };
                detach = signal.onAbort((reason) => {
                    finish(reason);
                    task?.abort();
                });
                try {
                    task = api.request({
                        url: request.url,
                        method: request.method,
                        data: request.body,
                        header: request.headers,
                        dataType: platformLabel === 'Douyin' ? 'string' : 'text',
                        responseType: 'text',
                        success: (response) =>
                            finish(undefined, {
                                status: response.statusCode,
                                body: response.data,
                                headers: parseRawHeaders(
                                    Object.entries(response.header ?? {})
                                        .map(([key, value]) => `${key}: ${value}`)
                                        .join('\n'),
                                ),
                            }),
                        fail: (cause) =>
                            finish(
                                signal.reason ??
                                    new HttpError(
                                        'HTTP_NETWORK',
                                        `${platformLabel} request failed`,
                                        undefined,
                                        undefined,
                                        cause,
                                    ),
                            ),
                    });
                    if (signal.aborted) task.abort();
                } catch (error) {
                    finish(error);
                }
            });
        },
    };
}

export function createPlatformHttpTransport(channel?: 'wechat' | 'douyin'): HttpTransport {
    const host = globalThis as typeof globalThis & { wx?: MiniGameRequestApi; tt?: MiniGameRequestApi };
    if (channel !== 'wechat' && host.tt?.request) return createWechatTransport(host.tt, 'Douyin');
    if (channel !== 'douyin' && host.wx?.request) return createWechatTransport(host.wx, 'WeChat');
    if (typeof XMLHttpRequest !== 'undefined') return createXhrTransport();
    return {
        send: () => Promise.reject(new HttpError('HTTP_TRANSPORT_UNAVAILABLE', 'HTTP transport must be injected')),
    };
}
