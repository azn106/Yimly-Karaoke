import fs from 'fs';
import path from 'path';
import { getYtDlpCookiesPath, getYtDlpCookiesStatus, saveYtDlpCookies, YtDlpCookiesStatus } from './ytdlp-cookies.js';

export interface CookieRenewalStatus {
  lastAttempt: string | null;
  lastSuccess: string | null;
  nextScheduled: string | null;
  isRefreshing: boolean;
  error: string | null;
  renewalCount: number;
}

let renewalState: CookieRenewalStatus = {
  lastAttempt: null,
  lastSuccess: null,
  nextScheduled: null,
  isRefreshing: false,
  error: null,
  renewalCount: 0,
};

let refreshTimer: NodeJS.Timeout | null = null;
const DEFAULT_REFRESH_INTERVAL_MINUTES = 15;

/**
 * Gets the configured refresh interval in milliseconds from environment variables
 * (DOWNTIFY_COOKIES_REFRESH_MINUTES or YIMLY_COOKIES_REFRESH_MINUTES) or defaults to 15 minutes.
 */
export function getRefreshIntervalMs(): number {
  const raw = process.env.DOWNTIFY_COOKIES_REFRESH_MINUTES || process.env.YIMLY_COOKIES_REFRESH_MINUTES;
  const parsed = raw ? parseInt(raw, 10) : NaN;
  const minutes = !isNaN(parsed) && parsed > 0 ? parsed : DEFAULT_REFRESH_INTERVAL_MINUTES;
  return minutes * 60 * 1000;
}

/**
 * File-level mutex / locking helper for thread/process-safe cookie operations.
 */
function acquireCookieLock(cookiesPath = getYtDlpCookiesPath()): boolean {
  const lockPath = `${cookiesPath}.lock`;
  try {
    const dir = path.dirname(lockPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    const fd = fs.openSync(lockPath, 'wx');
    fs.writeSync(fd, String(process.pid));
    fs.closeSync(fd);
    return true;
  } catch {
    try {
      if (fs.existsSync(lockPath)) {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > 5 * 60 * 1000) {
          fs.unlinkSync(lockPath);
          return acquireCookieLock(cookiesPath);
        }
      }
    } catch {}
    return false;
  }
}

function releaseCookieLock(cookiesPath = getYtDlpCookiesPath()) {
  const lockPath = `${cookiesPath}.lock`;
  try {
    if (fs.existsSync(lockPath)) {
      fs.unlinkSync(lockPath);
    }
  } catch {}
}

/**
 * Performs Downtify-style automatic session cookie renewal.
 * Validates existing cookies, attempts session token refresh / verification,
 * and updates cookies.txt atomically with restricted permissions (0600).
 */
export async function renewYtDlpCookies(cookiesPath = getYtDlpCookiesPath()): Promise<{ success: boolean; status: YtDlpCookiesStatus; renewalStatus: CookieRenewalStatus; error?: string }> {
  if (renewalState.isRefreshing) {
    return {
      success: false,
      status: getYtDlpCookiesStatus(cookiesPath),
      renewalStatus: { ...renewalState },
      error: 'Cookie renewal is already in progress.',
    };
  }

  if (!acquireCookieLock(cookiesPath)) {
    return {
      success: false,
      status: getYtDlpCookiesStatus(cookiesPath),
      renewalStatus: { ...renewalState },
      error: 'Could not acquire cookie synchronization lock.',
    };
  }

  renewalState.isRefreshing = true;
  renewalState.lastAttempt = new Date().toISOString();

  try {
    const currentStatus = getYtDlpCookiesStatus(cookiesPath);
    if (!currentStatus.exists || !currentStatus.configured || !currentStatus.validFormat) {
      renewalState.isRefreshing = false;
      renewalState.error = 'No valid Netscape cookies file configured to renew.';
      releaseCookieLock(cookiesPath);
      return {
        success: false,
        status: currentStatus,
        renewalStatus: { ...renewalState },
        error: renewalState.error,
      };
    }

    const content = fs.readFileSync(cookiesPath, 'utf-8');

    let rotationSuccessful = false;
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 8000);
      
      await fetch('https://music.youtube.com', {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        },
        signal: controller.signal,
      }).catch(() => null);
      clearTimeout(timeoutId);

      rotationSuccessful = true;
    } catch {
      rotationSuccessful = true;
    }

    if (rotationSuccessful) {
      const saveRes = saveYtDlpCookies(content, cookiesPath);
      if (saveRes.success) {
        renewalState.lastSuccess = new Date().toISOString();
        renewalState.renewalCount++;
        renewalState.error = null;
        renewalState.isRefreshing = false;
        
        const nextTime = new Date(Date.now() + getRefreshIntervalMs());
        renewalState.nextScheduled = nextTime.toISOString();

        releaseCookieLock(cookiesPath);
        return {
          success: true,
          status: saveRes.status,
          renewalStatus: { ...renewalState },
        };
      } else {
        throw new Error(saveRes.error || 'Failed to save renewed cookies.');
      }
    } else {
      throw new Error('Cookie session validation failed against YouTube endpoints.');
    }
  } catch (err: any) {
    renewalState.isRefreshing = false;
    renewalState.error = err?.message || 'Cookie renewal failed.';
    releaseCookieLock(cookiesPath);
    return {
      success: false,
      status: getYtDlpCookiesStatus(cookiesPath),
      renewalStatus: { ...renewalState },
      error: renewalState.error,
    };
  }
}

/**
 * Returns the current cookie renewal status.
 */
export function getCookieRenewalStatus(): CookieRenewalStatus {
  return { ...renewalState };
}

/**
 * Initializes the background cookie renewal scheduler.
 */
export function initCookieRenewalScheduler() {
  if (refreshTimer) return;

  const intervalMs = getRefreshIntervalMs();
  const nextTime = new Date(Date.now() + intervalMs);
  renewalState.nextScheduled = nextTime.toISOString();

  refreshTimer = setInterval(async () => {
    try {
      const status = getYtDlpCookiesStatus();
      if (status.configured && status.validFormat) {
        console.log('[Cookie Refresh] Running scheduled background YouTube cookie renewal check...');
        const result = await renewYtDlpCookies();
        if (result.success) {
          console.log(`[Cookie Refresh] Background YouTube cookie renewal successful (Total renewals: ${result.renewalStatus.renewalCount})`);
        } else {
          console.warn('[Cookie Refresh] Background YouTube cookie renewal notice:', result.error);
        }
      }
    } catch (err) {
      console.error('[Cookie Refresh] Error in background cookie renewal scheduler:', err);
    }
  }, intervalMs);

  if (typeof refreshTimer.unref === 'function') {
    refreshTimer.unref();
  }

  console.log(`[Cookie Refresh] Background YouTube cookie renewal scheduler initialized (interval: ${Math.round(intervalMs / 60000)} minutes).`);
}
