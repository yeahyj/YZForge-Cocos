import type { CalendarRules, CalendarUnit } from '../contracts';
import { forgeInvariant } from './errors.ts';

/** 日历上的跨度，如 { unit: 'month', count: 1 } 表示按日历推后一个月。 */

export interface CalendarPeriod {
    /** 按日、周、月或年计算。 */
    readonly unit: CalendarUnit;
    /** 跨度的个数。日期加减支持负数。 */
    readonly count: number;
}

/** 将 UTC 毫秒按指定时区拆出的本地日期、星期与时间。 */
export interface DateParts {
    /** 公历年份，范围 1 至 9999。 */
    readonly year: number;
    /** 月份，一月为 1。 */
    readonly month: number;
    /** 当月第几天，从 1 起算。 */
    readonly day: number;
    /** 星期几，0 为星期日。 */
    readonly weekday: number;
    /** 小时，使用 24 小时制。 */
    readonly hour: number;
    /** 当前小时内的分钟数。 */
    readonly minute: number;
    /** 当前分钟内的秒数。 */
    readonly second: number;
    /** 当前秒内的毫秒数。 */
    readonly millisecond: number;
}

/** 可表示的最早 UTC 毫秒，对应公元 1 年元旦。 */
export const MIN_EPOCH_MS = -62135596800000;
/** 可表示的最晚 UTC 毫秒，对应公元 9999 年最后一毫秒。 */
export const MAX_EPOCH_MS = 253402300799999;
const DAY_MS = 86400000;
const UNITS: readonly CalendarUnit[] = ['day', 'week', 'month', 'year'];

/** 验证时间戳为支持范围内的安全整数 UTC 毫秒，成功返回原值，越界抛错。 */
export function validEpoch(value: number): number {
    forgeInvariant(
        Number.isSafeInteger(value) && value >= MIN_EPOCH_MS && value <= MAX_EPOCH_MS,
        'FORGE_INVALID_TIME',
        'Expected safe integer UTC milliseconds within years 0001–9999',
    );
    return value;
}

/** 补齐并校验时区、每周起点与每日重置分钟数，默认 UTC、周一和零点。 */
export function normalizeCalendarRules(input: CalendarRules = {}): Required<CalendarRules> {
    const result: Required<CalendarRules> = {
        offsetMinutes: input.offsetMinutes ?? 0,
        weekStartsOn: input.weekStartsOn ?? 1,
        resetMinute: input.resetMinute ?? 0,
    };
    forgeInvariant(
        Number.isInteger(result.offsetMinutes) && Math.abs(result.offsetMinutes) <= 840,
        'FORGE_INVALID_TIME_ZONE',
        'offsetMinutes must be an integer in [-840, 840]',
    );
    forgeInvariant(
        Number.isInteger(result.weekStartsOn) && result.weekStartsOn >= 0 && result.weekStartsOn <= 6,
        'FORGE_INVALID_WEEK_START',
        'weekStartsOn must be an integer in [0, 6]',
    );
    forgeInvariant(
        Number.isInteger(result.resetMinute) && result.resetMinute >= 0 && result.resetMinute < 1440,
        'FORGE_INVALID_RESET_TIME',
        'resetMinute must be an integer in [0, 1439]',
    );
    return Object.freeze(result);
}

/** 校验周期单位与整数数量。传 true 时要求数量大于零，非法值抛错。 */
export function validPeriod(period: CalendarPeriod, positiveOnly = false): void {
    forgeInvariant(
        UNITS.includes(period.unit) && Number.isSafeInteger(period.count) && (!positiveOnly || period.count > 0),
        'FORGE_INVALID_CALENDAR_PERIOD',
        'Invalid calendar unit or count',
    );
}

function utcMs(year: number, month: number, day: number, hour = 0, minute = 0, second = 0, ms = 0): number {
    const date = new Date(0);
    date.setUTCFullYear(year, month - 1, day);
    date.setUTCHours(hour, minute, second, ms);
    return date.getTime();
}

function fromUtcDate(date: Date): DateParts {
    return Object.freeze({
        year: date.getUTCFullYear(),
        month: date.getUTCMonth() + 1,
        day: date.getUTCDate(),
        weekday: date.getUTCDay(),
        hour: date.getUTCHours(),
        minute: date.getUTCMinutes(),
        second: date.getUTCSeconds(),
        millisecond: date.getUTCMilliseconds(),
    });
}

/** 将 UTC 毫秒按给定的时区偏移分钟数拆成年月日、星期和时分秒，默认 UTC。 */
export function parts(epochMs: number, offsetMinutes = 0): DateParts {
    normalizeCalendarRules({ offsetMinutes });
    const result = fromUtcDate(new Date(validEpoch(epochMs) + offsetMinutes * 60000));
    forgeInvariant(result.year >= 1 && result.year <= 9999, 'FORGE_INVALID_TIME', 'Local date outside years 0001–9999');
    return result;
}

const pad = (value: number, len = 2): string => String(value).padStart(len, '0');
const dateString = (p: DateParts): string => `${pad(p.year, 4)}-${pad(p.month)}-${pad(p.day)}`;

/** 将 UTC 毫秒转成以 Z 结尾的 ISO 日期时间字符串。 */
export function toISO(epochMs: number): string {
    return new Date(validEpoch(epochMs)).toISOString();
}

/** 将含 Z 或明确时区偏移的 ISO 时间转成 UTC 毫秒。无效日期会抛错。 */
export function parseISO(text: string): number {
    const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2})$/.exec(text);
    forgeInvariant(
        match,
        'FORGE_INVALID_ISO_TIME',
        'Use YYYY-MM-DDTHH:mm:ss[.SSS]Z or an explicit ±HH:mm timezone offset',
    );
    const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number);
    forgeInvariant(
        year >= 1 && month >= 1 && month <= 12 && day >= 1 && day <= 31 && hour < 24 && minute < 60 && second < 60,
        'FORGE_INVALID_ISO_TIME',
        'Invalid ISO date or time fields',
    );
    let offset = 0;
    if (match[8] !== 'Z') {
        const hours = Number(match[8].slice(1, 3));
        const minutes = Number(match[8].slice(4, 6));
        forgeInvariant(
            minutes < 60 && hours <= 14 && (hours < 14 || minutes === 0),
            'FORGE_INVALID_ISO_TIME',
            'Invalid ISO UTC offset',
        );
        offset = (hours * 60 + minutes) * (match[8][0] === '-' ? -1 : 1);
    }
    const local = utcMs(year, month, day, hour, minute, second, Number((match[7] ?? '').padEnd(3, '0')));
    const verified = fromUtcDate(new Date(local));
    forgeInvariant(
        verified.year === year && verified.month === month && verified.day === day,
        'FORGE_INVALID_ISO_TIME',
        'Calendar date does not exist',
    );
    return validEpoch(local - offset * 60000);
}

/** 按 date、time 或 datetime 格式化时间戳，可指定时区偏移分钟数，默认 UTC。 */
export function format(epochMs: number, style: 'date' | 'time' | 'datetime' = 'datetime', offsetMinutes = 0): string {
    const p = parts(epochMs, offsetMinutes);
    const time = `${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}`;
    return style === 'date' ? dateString(p) : style === 'time' ? time : `${dateString(p)} ${time}`;
}

/** 在给定时区内按日历跨度加减时间。跨月遇到不存在的日期时取目标月最后一天。 */
export function add(epochMs: number, period: CalendarPeriod, offsetMinutes = 0): number {
    validPeriod(period);
    const p = parts(epochMs, offsetMinutes);
    if (period.unit === 'day' || period.unit === 'week') {
        return validEpoch(epochMs + period.count * DAY_MS * (period.unit === 'week' ? 7 : 1));
    }
    const totalMonths = (p.year - 1) * 12 + p.month - 1 + period.count * (period.unit === 'year' ? 12 : 1);
    const year = Math.floor(totalMonths / 12) + 1;
    const month = (((totalMonths % 12) + 12) % 12) + 1;
    forgeInvariant(year >= 1 && year <= 9999, 'FORGE_INVALID_TIME', 'Calendar addition exceeds supported years');
    const lastDay = new Date(utcMs(year, month + 1, 0)).getUTCDate();
    return validEpoch(
        utcMs(year, month, Math.min(p.day, lastDay), p.hour, p.minute, p.second, p.millisecond) - offsetMinutes * 60000,
    );
}

/** 返回该时间所在游戏日、周、月或年的起点，以 UTC 毫秒表示。会应用重置时间和周起点规则。 */
export function startOf(epochMs: number, unit: CalendarUnit, rules: CalendarRules = {}): number {
    validPeriod({ unit, count: 1 });
    const r = normalizeCalendarRules(rules);
    const shiftMs = (r.offsetMinutes - r.resetMinute) * 60000;
    const p = fromUtcDate(new Date(validEpoch(epochMs) + shiftMs));
    let start = utcMs(p.year, p.month, p.day);
    if (unit === 'week') start -= ((p.weekday - r.weekStartsOn + 7) % 7) * DAY_MS;
    if (unit === 'month') start = utcMs(p.year, p.month, 1);
    if (unit === 'year') start = utcMs(p.year, 1, 1);
    return validEpoch(start - shiftMs);
}

/** 求本周期结束、下一周期开始的 UTC 毫秒，可用于安排刷新。 */
export function nextBoundary(epochMs: number, unit: CalendarUnit, rules: CalendarRules = {}): number {
    const normalized = normalizeCalendarRules(rules);
    return add(startOf(epochMs, unit, normalized), { unit, count: 1 }, normalized.offsetMinutes);
}

/** 根据周期起始日期和重置规则生成稳定字符串，适合作为周期奖励的标识。 */
export function periodKey(epochMs: number, unit: CalendarUnit, rules: CalendarRules = {}): string {
    const r = normalizeCalendarRules(rules);
    const date = dateString(parts(startOf(epochMs, unit, r), r.offsetMinutes));
    return `${unit}:${date}:o${r.offsetMinutes}:w${r.weekStartsOn}:r${r.resetMinute}`;
}

/** 生成当前游戏日的唯一键。传入同一套规则可用于判断每日补给是否已领。 */
export function dayKey(epochMs: number, rules: CalendarRules = {}): string {
    return periodKey(epochMs, 'day', rules);
}

/** 取得按时区和重置时间校正后的连续日序号，两日序号之差即跨越的游戏日数。 */
export function dayIndex(epochMs: number, rules: CalendarRules = {}): number {
    const r = normalizeCalendarRules(rules);
    const shiftMs = (r.offsetMinutes - r.resetMinute) * 60000;
    return Math.floor((validEpoch(epochMs) + shiftMs) / DAY_MS);
}

/** 判断两个 UTC 毫秒时间戳在给定规则下是否属于同一个日、周、月或年。 */
export function isSamePeriod(aMs: number, bMs: number, unit: CalendarUnit, rules?: CalendarRules): boolean {
    return startOf(aMs, unit, rules) === startOf(bMs, unit, rules);
}

/** 将剩余毫秒显示成 HH:mm:ss，正数向上取整到秒，负数按零显示。 */
export function formatDuration(milliseconds: number): string {
    forgeInvariant(Number.isFinite(milliseconds), 'FORGE_INVALID_DURATION', 'Duration must be finite');
    const seconds = Math.ceil(Math.max(0, milliseconds) / 1000);
    return `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}`;
}

/** 日历工具集合，集中提供时间格式化、周期计算与业务日键生成函数。 */
export const calendar = Object.freeze({
    toISO,
    parseISO,
    parts,
    format,
    add,
    startOf,
    nextBoundary,
    periodKey,
    dayKey,
    dayIndex,
    isSamePeriod,
    formatDuration,
    normalizeCalendarRules,
});
