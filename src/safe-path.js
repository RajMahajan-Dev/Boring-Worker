import path from 'node:path';
import { statSync } from 'node:fs';

/**
 * Shared path sanitizers (Sonar jssecurity:S2083).
 * Every user-supplied path is resolved and checked with a
 * startsWith(root + path.sep) prefix test before any fs access,
 * and only the returned sanitized value is used downstream.
 */

function insidePrefix(resolvedRoot) {
  return resolvedRoot.endsWith(path.sep) ? resolvedRoot : resolvedRoot + path.sep;
}

export function isPathInside(root, target) {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(target);
  return resolvedTarget === resolvedRoot
    || resolvedTarget.startsWith(insidePrefix(resolvedRoot));
}

/** Join parts under root; returns null if the result escapes root. */
export function safeJoinInside(root, ...parts) {
  if (typeof root !== 'string' || root.includes('\0')) return null;
  if (parts.some((part) => typeof part !== 'string' || part.includes('\0'))) return null;
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(resolvedRoot, ...parts);
  if (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(insidePrefix(resolvedRoot))) {
    return null;
  }
  return resolvedTarget;
}

/**
 * Resolve a repository path supplied by the operator (CLI).
 * Relative paths resolve against baseDir; absolute paths to other
 * local clones are allowed. Null bytes and non-directories are
 * rejected. When allowedRoot is given (dashboard API), the result
 * must stay inside that root or null is returned.
 */
export function resolveRepositoryPath(input, options = {}) {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed || trimmed.length > 4096 || trimmed.includes('\0')) return null;
  const baseDir = path.resolve(options.baseDir || process.cwd());
  const resolved = path.resolve(baseDir, trimmed);
  const root = options.allowedRoot
    ? path.resolve(options.allowedRoot)
    : path.parse(resolved).root;
  if (resolved !== root && !resolved.startsWith(insidePrefix(root))) return null;
  try {
    if (!statSync(resolved).isDirectory()) return null;
  } catch {
    return null;
  }
  return resolved;
}

/** Resolve a file path that must stay inside an allowed root. */
export function resolveFileInsideRoot(allowedRoot, input) {
  if (typeof input !== 'string' || !input.trim() || input.includes('\0')) return null;
  const root = path.resolve(allowedRoot);
  const resolved = path.resolve(root, input.trim());
  if (resolved !== root && !resolved.startsWith(insidePrefix(root))) return null;
  return resolved;
}

/** Redact secrets and home-directory paths before logging. */
export function redactForLog(value) {
  let text = String(value ?? '');
  text = text.replace(/(token|password|passwd|secret|api[_-]?key|authorization)\s*[:=]\s*\S+/gi, '$1=[redacted]');
  text = text.replace(/bearer\s+\S+/gi, 'Bearer [redacted]');
  text = text.replace(/\b(?:ghp|github_pat|sk|xox[baprs])[-_][A-Za-z0-9-_]{8,}\b/g, '[redacted]');
  text = text.replace(/(?:[A-Za-z]:\\Users\\|\/home\/|\/Users\/)[^\\/\s]+/g, '[home]');
  return text.length > 300 ? `${text.slice(0, 300)}...` : text;
}
