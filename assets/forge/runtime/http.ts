import type { ScopeContract } from '../contracts';
import { ForgeError, forgeInvariant } from '../core/errors';

/** 框架 HTTP 客户端接受的请求方法。 */
export type HttpMethod = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS';
/** 一次业务请求。可传相对路径、查询参数、请求头和已编码的请求体。 */
export interface HttpRequest {
    /** 完整地址，或相对于客户端 baseUrl 的路径。 */
    readonly url: string;
    /** 请求方法，默认 GET。 */
    readonly method?: HttpMethod;
    /** 自动编码到 URL 的查询字段，undefined 字段会被忽略。 */
    readonly query?: Readonly<Record<string, string | number | boolean | undefined>>;
    /** 本次请求使用的请求头，覆盖同名默认值。 */
    readonly headers?: Readonly<Record<string, string>>;
    /** 已序列化的文本请求体，发送 JSON 可用 jsonBody。 */
    readonly body?: string;
    /** 覆盖客户端默认超时，单位毫秒。 */
    readonly timeoutMs?: number;
}
/** 客户端完成地址拼接和默认值合并后传给传输层的请求。 */
export interface TransportRequest {
    /** 已经拼接查询参数的最终地址。 */
    readonly url: string;
    /** 已确定的 HTTP 方法。 */
    readonly method: HttpMethod;
    /** 合并后的请求头。 */
    readonly headers: Readonly<Record<string, string>>;
    /** 可选的文本请求体。 */
    readonly body?: string;
}
/** 传输层返回的原始 HTTP 响应，body 为文本。 */
export interface HttpResponse {
    /** HTTP 状态码。 */
    readonly status: number;
    /** 服务端响应头。 */
    readonly headers: Readonly<Record<string, string>>;
    /** 原始响应文本，JSON 解码可交给 HttpClient.json。 */
    readonly body: string;
}
/** 将超时或作用域释放通知到底层网络或渠道操作。 */
export interface HttpAbortSignal {
    /** 请求是否已经取消。 */
    readonly aborted: boolean;
    /** 取消原因，供错误处理和诊断。 */
    readonly reason: unknown;
    /** 如果请求已取消，立即抛出取消原因。 */
    throwIfAborted(): void;
    /** 订阅取消通知，返回解除监听的函数。 */
    onAbort(listener: (reason: unknown) => void): () => void;
}
/** 把已准备好的请求发送给实际宿主，并响应取消信号。 */
export interface HttpTransport {
    /** 发送本次请求，将响应状态、响应头和文本返回给客户端。 */
    send(request: TransportRequest, signal: HttpAbortSignal): Promise<HttpResponse>;
}
/** 配置传输后端、默认地址、请求头及超时时间。 */
export interface HttpClientOptions {
    /** 执行实际网络 I/O 的传输实现。 */
    readonly transport: HttpTransport;
    /** 拼接相对路径时使用的基础 URL。 */
    readonly baseUrl?: string;
    /** 所有请求共享的默认请求头。 */
    readonly headers?: Readonly<Record<string, string>>;
    /** 请求的默认超时毫秒数。 */
    readonly timeoutMs?: number;
    /** 可替换的超时调度函数，应返回取消计时的函数。 */
    readonly schedule?: (callback: () => void, delayMs: number) => () => void;
}

/** 请求构造、网络、HTTP 状态或解码失败时使用的框架异常。 */
export class HttpError extends ForgeError {
    /** 已收到响应时关联的 HTTP 状态码。 */
    readonly status?: number;
    /** 可取得的原始响应，便于检查服务端错误内容。 */
    declare readonly response?: HttpResponse;
    /** 传入稳定错误码与消息，可附上状态码、响应及原始原因。 */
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
/** 将值序列化为 JSON 并返回 body 与 content-type，可展开到 HttpRequest 中。 */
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

/** 带作用域取消和超时的 HTTP 客户端。要使用强类型响应时通过 json 提供解码函数。 */
export class HttpClient {
    private readonly defaults: Readonly<Record<string, string>>;
    private readonly defaultTimeout: number;
    private readonly base: string;
    private pending = 0;
    /** 传入实际传输层，可同时设置基础地址和通用请求参数。 */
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

    /** 发送请求并取回文本响应。超时、owner 释放或非成功 HTTP 状态会拒绝。 */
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

    /** 解析 JSON，再将结果交给 decode 校验并转换为业务类型。 */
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
    /** 返回目前尚未结束的请求数。 */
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

/** 使用 XMLHttpRequest 实现可取消的传输层，可注入工厂供宿主或测试使用。 */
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

/** 小游戏宿主的 request 能力，供 HTTP 适配器接入。 */
export interface MiniGameRequestApi {
    /** 发起宿主请求，通过回调返回响应或错误，并提供可取消的任务句柄。 */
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

/** 把小游戏的 request 接口包装成 HttpTransport，可用于微信或具有兼容接口的宿主。 */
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

/** 按指定渠道或当前可用宿主选择传输实现，普通浏览器使用 XMLHttpRequest。 */
export function createPlatformHttpTransport(channel?: 'wechat' | 'douyin'): HttpTransport {
    const host = globalThis as typeof globalThis & { wx?: MiniGameRequestApi; tt?: MiniGameRequestApi };
    if (channel !== 'wechat' && host.tt?.request) return createWechatTransport(host.tt, 'Douyin');
    if (channel !== 'douyin' && host.wx?.request) return createWechatTransport(host.wx, 'WeChat');
    if (typeof XMLHttpRequest !== 'undefined') return createXhrTransport();
    return {
        send: () => Promise.reject(new HttpError('HTTP_TRANSPORT_UNAVAILABLE', 'HTTP transport must be injected')),
    };
}
