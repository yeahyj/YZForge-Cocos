import { relative } from 'node:path';

export const toPosixPath = (filePath) => String(filePath).replaceAll('\\', '/');

/** @returns {{ code: string, severity: string, message: string, file?: string, line?: number, column?: number, assetPath?: string, hint?: string }} */
export function createDiagnostic(code, message, options = {}) {
    const { root, severity = 'error', file, line, column, assetPath, hint } = options;
    const item = {
        code,
        severity,
        message,
    };
    if (file) {
        item.file = root ? toPosixPath(relative(root, file)) : toPosixPath(file);
    }
    if (typeof line === 'number') item.line = line;
    if (typeof column === 'number') item.column = column;
    if (assetPath !== undefined) item.assetPath = assetPath;
    if (hint) item.hint = hint;
    return item;
}

export function createCliReport(command, diagnostics, summary = {}) {
    const hasError = diagnostics.some((d) => d.severity === 'error');
    return {
        ok: !hasError,
        command,
        status: hasError ? 'failed' : 'completed',
        summary,
        diagnostics,
    };
}
