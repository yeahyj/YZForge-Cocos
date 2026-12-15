import type { ScopeContract } from '../contracts';
import { ForgeError } from '../core/errors.ts';
import { type LaunchInfo, SdkError, type SdkPlatformRegistration, type SdkRuntime } from './sdk-contracts.ts';

/** 检测已登记的平台，合并实际宿主与预览标记。没有匹配时采用传入的默认环境。 */
export function resolveSdkRuntime(
    fallback: SdkRuntime,
    platforms: readonly SdkPlatformRegistration[] = [],
): SdkRuntime {
    const ids = new Set<string>();
    for (const platform of platforms) {
        if (!/^[a-z][a-z0-9_-]*$/.test(platform.id) || ids.has(platform.id)) {
            throw new SdkError('SDK_PLATFORM_INVALID', '平台登记 ID 无效或重复');
        }
        ids.add(platform.id);
    }
    const available = platforms.filter((platform) => platform.isAvailable());
    if (available.length > 1) {
        throw new SdkError('SDK_PLATFORM_AMBIGUOUS', '多个自定义平台同时命中宿主检测');
    }
    return Object.freeze({ ...fallback, platform: available[0]?.id ?? fallback.platform });
}

/** 构造带作用域名称和操作背景的已释放错误。 */
export function scopeDisposedError(scope: ScopeContract, context = 'SDK operation'): ForgeError {
    return new ForgeError('FORGE_SCOPE_DISPOSED', `Scope "${scope.label}" disposed during ${context}`, {
        scopeId: scope.id,
        label: scope.label,
    });
}

/** 判断错误是否代表所属作用域已释放。 */
export function isScopeDisposedError(error: unknown): boolean {
    return error instanceof ForgeError && error.code === 'FORGE_SCOPE_DISPOSED';
}

/** 返回无额外查询参数的启动信息，供没有平台入口信息时使用。 */
export const emptyLaunch = (): LaunchInfo => Object.freeze({ query: Object.freeze({}) });
