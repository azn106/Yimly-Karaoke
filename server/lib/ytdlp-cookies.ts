import fs from 'fs';
import path from 'path';
import { isTestEnvironment } from './auth-config.js';
import { resolveDataDir } from './paths.js';

export const DEFAULT_YTDLP_COOKIES_PATH = '/data/yt-dlp/cookies.txt';
export const MAX_COOKIES_FILE_BYTES = 5 * 1024 * 1024; // 5 MiB

export interface YtDlpCookiesValidationResult {
  valid: boolean;
  cookieCount: number;
  normalizedContent?: string;
  error?: string;
}

export interface YtDlpCookiesStatus {
  configured: boolean;
  exists: boolean;
  readable: boolean;
  validFormat: boolean;
  cookieCount: number;
  updatedAt: string | null;
  path: string;
  error: string | null;
}

/**
 * Resolves the persistent path for yt-dlp's cookies.txt.
 * Uses YTDLP_COOKIES_PATH when configured (Docker sets YTDLP_COOKIES_PATH=/data/yt-dlp/cookies.txt).
 * In isolated test runs where YTDLP_COOKIES_PATH is unset, keeps cookies inside DATA_DIR.
 */
export function getYtDlpCookiesPath(): string {
  const configured = process.env.YTDLP_COOKIES_PATH;
  if (configured && configured.trim().length > 0) {
    return path.resolve(configured.trim());
  }
  if (isTestEnvironment()) {
    return path.join(resolveDataDir(), 'yt-dlp', 'cookies.txt');
  }
  return DEFAULT_YTDLP_COOKIES_PATH;
}

/**
 * Ensures the parent directory for cookies.txt exists with restricted permissions (0700).
 * Never creates or overwrites an existing cookies.txt file.
 */
export function ensureYtDlpCookiesDir(cookiesPath = getYtDlpCookiesPath()): boolean {
  const dir = path.dirname(cookiesPath);
  try {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // Ignore chmod failures on filesystems that do not support POSIX mode bits (e.g. Windows bind mounts)
    }
    return true;
  } catch (err: any) {
    console.warn(`[yt-dlp cookies] Unable to ensure cookie directory "${dir}":`, err?.message || err);
    return false;
  }
}

/**
 * Validates that a string conforms to the Netscape HTTP Cookie File format.
 * Supports standard `#HttpOnly_` prefixed rows and requires at least one valid cookie entry.
 * Never includes cookie contents in returned error messages.
 */
export function validateNetscapeCookiesContent(rawContent: string): YtDlpCookiesValidationResult {
  if (typeof rawContent !== 'string') {
    return { valid: false, cookieCount: 0, error: 'Cookie content must be text.' };
  }

  if (Buffer.byteLength(rawContent, 'utf-8') > MAX_COOKIES_FILE_BYTES) {
    return { valid: false, cookieCount: 0, error: 'Cookie file exceeds the 5 MB maximum size.' };
  }

  if (rawContent.includes('\0')) {
    return { valid: false, cookieCount: 0, error: 'Cookie file contains invalid binary data.' };
  }

  const normalized = rawContent.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalized.split('\n');

  let cookieCount = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) continue;

    // Netscape HttpOnly entries start with "#HttpOnly_"
    const isHttpOnly = line.startsWith('#HttpOnly_');
    if (trimmed.startsWith('#') && !isHttpOnly) {
      continue;
    }

    const effectiveLine = isHttpOnly ? line.slice('#HttpOnly_'.length) : line;
    const fields = effectiveLine.split('\t');

    if (fields.length !== 7) {
      return {
        valid: false,
        cookieCount: 0,
        error: `Invalid Netscape cookie format on line ${i + 1}: expected 7 tab-separated fields.`,
      };
    }

    const [domain, includeSubdomains, cookiePath, secureFlag, expiryRaw, name] = fields;

    if (!domain || /\s/.test(domain)) {
      return {
        valid: false,
        cookieCount: 0,
        error: `Invalid Netscape cookie domain on line ${i + 1}.`,
      };
    }

    const upperSub = includeSubdomains.toUpperCase();
    if (upperSub !== 'TRUE' && upperSub !== 'FALSE') {
      return {
        valid: false,
        cookieCount: 0,
        error: `Invalid Netscape cookie domain flag on line ${i + 1}.`,
      };
    }

    if (!cookiePath || !cookiePath.startsWith('/')) {
      return {
        valid: false,
        cookieCount: 0,
        error: `Invalid Netscape cookie path on line ${i + 1}.`,
      };
    }

    const upperSecure = secureFlag.toUpperCase();
    if (upperSecure !== 'TRUE' && upperSecure !== 'FALSE') {
      return {
        valid: false,
        cookieCount: 0,
        error: `Invalid Netscape cookie secure flag on line ${i + 1}.`,
      };
    }

    if (!/^\d+(?:\.\d+)?$/.test(expiryRaw)) {
      return {
        valid: false,
        cookieCount: 0,
        error: `Invalid Netscape cookie expiration timestamp on line ${i + 1}.`,
      };
    }

    if (!name || /[\r\n\t]/.test(name)) {
      return {
        valid: false,
        cookieCount: 0,
        error: `Invalid Netscape cookie name on line ${i + 1}.`,
      };
    }

    cookieCount++;
  }

  if (cookieCount === 0) {
    return {
      valid: false,
      cookieCount: 0,
      error: 'Cookie file does not contain any valid Netscape cookie entries.',
    };
  }

  const finalNormalized = normalized.endsWith('\n') ? normalized : `${normalized}\n`;
  return {
    valid: true,
    cookieCount,
    normalizedContent: finalNormalized,
  };
}

/**
 * Inspects the configured cookies.txt file for existence, readability, and Netscape format validity.
 * Never logs or returns cookie contents.
 */
export function getYtDlpCookiesStatus(cookiesPath = getYtDlpCookiesPath()): YtDlpCookiesStatus {
  if (!fs.existsSync(cookiesPath)) {
    return {
      configured: false,
      exists: false,
      readable: false,
      validFormat: false,
      cookieCount: 0,
      updatedAt: null,
      path: cookiesPath,
      error: null,
    };
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(cookiesPath);
  } catch {
    return {
      configured: false,
      exists: true,
      readable: false,
      validFormat: false,
      cookieCount: 0,
      updatedAt: null,
      path: cookiesPath,
      error: 'Cookie file cannot be inspected.',
    };
  }

  if (!stat.isFile()) {
    return {
      configured: false,
      exists: true,
      readable: false,
      validFormat: false,
      cookieCount: 0,
      updatedAt: null,
      path: cookiesPath,
      error: 'Configured cookie path is not a regular file.',
    };
  }

  let content: string;
  try {
    fs.accessSync(cookiesPath, fs.constants.R_OK);
    if (stat.size > MAX_COOKIES_FILE_BYTES) {
      return {
        configured: false,
        exists: true,
        readable: true,
        validFormat: false,
        cookieCount: 0,
        updatedAt: stat.mtime.toISOString(),
        path: cookiesPath,
        error: 'Cookie file exceeds the 5 MB maximum size.',
      };
    }
    content = fs.readFileSync(cookiesPath, 'utf-8');
  } catch {
    return {
      configured: false,
      exists: true,
      readable: false,
      validFormat: false,
      cookieCount: 0,
      updatedAt: stat.mtime.toISOString(),
      path: cookiesPath,
      error: 'Cookie file is not readable.',
    };
  }

  const validation = validateNetscapeCookiesContent(content);
  if (!validation.valid) {
    return {
      configured: false,
      exists: true,
      readable: true,
      validFormat: false,
      cookieCount: 0,
      updatedAt: stat.mtime.toISOString(),
      path: cookiesPath,
      error: validation.error || 'Invalid Netscape cookie format.',
    };
  }

  return {
    configured: true,
    exists: true,
    readable: true,
    validFormat: true,
    cookieCount: validation.cookieCount,
    updatedAt: stat.mtime.toISOString(),
    path: cookiesPath,
    error: null,
  };
}

/**
 * Returns the active cookies.txt path if and only if a valid, readable Netscape cookie file exists.
 * Otherwise returns null so yt-dlp continues cleanly without invalid cookie arguments.
 */
export function getActiveYtDlpCookiesPath(cookiesPath = getYtDlpCookiesPath()): string | null {
  const status = getYtDlpCookiesStatus(cookiesPath);
  if (status.configured) {
    return status.path;
  }
  if (status.exists && status.error) {
    console.warn(`[yt-dlp cookies] Ignoring cookie file at "${status.path}": ${status.error}`);
  }
  return null;
}

/**
 * Returns `['--cookies', path]` when a valid, readable cookie file is present, or `[]` otherwise.
 */
export function getYtDlpCookieArgs(cookiesPath?: string): string[] {
  const activePath = getActiveYtDlpCookiesPath(cookiesPath);
  return activePath ? ['--cookies', activePath] : [];
}

/**
 * Validates and atomically writes/replaces the persistent Netscape cookies.txt file
 * with restricted permissions (0600 on file, 0700 on directory).
 * Preserves any existing valid file if validation fails.
 */
export function saveYtDlpCookies(
  rawContent: string,
  cookiesPath = getYtDlpCookiesPath()
): { success: boolean; status: YtDlpCookiesStatus; error?: string } {
  const validation = validateNetscapeCookiesContent(rawContent);
  if (!validation.valid || !validation.normalizedContent) {
    return {
      success: false,
      status: getYtDlpCookiesStatus(cookiesPath),
      error: validation.error || 'Invalid Netscape cookie format.',
    };
  }

  if (!ensureYtDlpCookiesDir(cookiesPath)) {
    return {
      success: false,
      status: getYtDlpCookiesStatus(cookiesPath),
      error: 'Unable to create persistent cookie directory.',
    };
  }

  const dir = path.dirname(cookiesPath);
  const tempPath = path.join(dir, `.cookies.tmp.${process.pid}.${Date.now()}`);

  try {
    fs.writeFileSync(tempPath, validation.normalizedContent, { encoding: 'utf-8', mode: 0o600 });
    try {
      fs.chmodSync(tempPath, 0o600);
    } catch {
      // Ignore chmod on filesystems without POSIX permissions
    }
    fs.renameSync(tempPath, cookiesPath);
    try {
      fs.chmodSync(cookiesPath, 0o600);
    } catch {
      // Ignore chmod on filesystems without POSIX permissions
    }
    return {
      success: true,
      status: getYtDlpCookiesStatus(cookiesPath),
    };
  } catch (err: any) {
    try {
      if (fs.existsSync(tempPath)) {
        fs.unlinkSync(tempPath);
      }
    } catch {
      // Ignore temp cleanup failure
    }
    console.error(`[yt-dlp cookies] Failed saving cookie file at "${cookiesPath}":`, err?.message || err);
    return {
      success: false,
      status: getYtDlpCookiesStatus(cookiesPath),
      error: 'Failed to store cookie file on persistent storage.',
    };
  }
}

/**
 * Explicitly removes the persistent cookies.txt file if present.
 */
export function deleteYtDlpCookies(
  cookiesPath = getYtDlpCookiesPath()
): { success: boolean; status: YtDlpCookiesStatus; error?: string } {
  try {
    if (fs.existsSync(cookiesPath)) {
      const stat = fs.statSync(cookiesPath);
      if (!stat.isFile()) {
        return {
          success: false,
          status: getYtDlpCookiesStatus(cookiesPath),
          error: 'Configured cookie path is not a regular file.',
        };
      }
      fs.unlinkSync(cookiesPath);
    }
    return {
      success: true,
      status: getYtDlpCookiesStatus(cookiesPath),
    };
  } catch (err: any) {
    console.error(`[yt-dlp cookies] Failed deleting cookie file at "${cookiesPath}":`, err?.message || err);
    return {
      success: false,
      status: getYtDlpCookiesStatus(cookiesPath),
      error: 'Failed to delete cookie file.',
    };
  }
}
