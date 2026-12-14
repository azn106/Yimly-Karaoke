export type LibraryKeyboardMode = 'auto' | 'ui' | 'system';
export type ResolvedLibraryKeyboardMode = Exclude<LibraryKeyboardMode, 'auto'>;

export const LIBRARY_KEYBOARD_MODE_STORAGE_KEY = 'yimly_library_keyboard_mode_v1';

export interface LibraryKeyboardCapabilities {
  userAgent?: string;
  platform?: string;
  maxTouchPoints?: number;
  coarsePointer?: boolean;
  finePointer?: boolean;
  noPointer?: boolean;
}

export function detectLibraryKeyboardMode(
  capabilities: LibraryKeyboardCapabilities = getBrowserCapabilities(),
): ResolvedLibraryKeyboardMode {
  const userAgent = capabilities.userAgent ?? '';
  const platform = capabilities.platform ?? '';
  const maxTouchPoints = capabilities.maxTouchPoints ?? 0;

  // Smart TVs and TV streaming devices use the on-screen keyboard with D-pad navigation.
  if (/(android\s?tv|google\s?tv|smart-tv|smarttv|hbbtv|tizen|web0s|webos|aft[a-z0-9]*|bravia|netcast|roku|appletv)/i.test(userAgent)) {
    return 'ui';
  }

  // A pointerless, non-touch browser is typical of a TV remote-only environment.
  const desktopPlatform = /(windows|win32|win64|macintosh|macintel|x86_64|amd64|i[3-6]86)/i.test(`${platform} ${userAgent}`);
  if (
    capabilities.noPointer === true &&
    capabilities.coarsePointer !== true &&
    capabilities.finePointer !== true &&
    maxTouchPoints === 0 &&
    !desktopPlatform
  ) {
    return 'ui';
  }

  // iPadOS may identify itself as macOS; multi-touch distinguishes it from a Mac.
  const isIPad = /ipad/i.test(userAgent) ||
    /ipad/i.test(platform) ||
    (platform === 'MacIntel' && maxTouchPoints > 1);
  const isAndroidTablet = /android/i.test(userAgent) && (
    !/mobile/i.test(userAgent) ||
    /tablet|sm-[tx]\d|lenovo\s?tb-|pixel\s?tablet|nexus\s?[79]|nexus\s?10|mediapad|matepad/i.test(userAgent)
  );
  if (isIPad || isAndroidTablet) {
    return 'ui';
  }

  // Phones always use the native/system keyboard, including Android phones.
  if (/(iphone|ipod|android.*mobile|windows phone|mobile safari)/i.test(userAgent)) {
    return 'system';
  }

  // Touch-first devices with no fine pointer are treated as tablets.
  // Touch-enabled laptops with a fine pointer remain on the system/physical keyboard path.
  if (
    maxTouchPoints > 1 &&
    capabilities.coarsePointer === true &&
    capabilities.finePointer !== true
  ) {
    return 'ui';
  }

  // Desktop browsers (including touch-enabled Windows laptops) use physical/system input.
  return 'system';
}

export function getLibraryKeyboardModePreference(): LibraryKeyboardMode {
  try {
    const stored = window.localStorage.getItem(LIBRARY_KEYBOARD_MODE_STORAGE_KEY);
    return stored === 'ui' || stored === 'system' ? stored : 'auto';
  } catch {
    return 'auto';
  }
}

export function saveLibraryKeyboardModePreference(mode: LibraryKeyboardMode): void {
  try {
    if (mode === 'auto') {
      window.localStorage.removeItem(LIBRARY_KEYBOARD_MODE_STORAGE_KEY);
    } else {
      window.localStorage.setItem(LIBRARY_KEYBOARD_MODE_STORAGE_KEY, mode);
    }
  } catch {
    // Storage may be unavailable in private browsing or embedded TV browsers.
  }
}

function getBrowserCapabilities(): LibraryKeyboardCapabilities {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return {};
  const media = (query: string) => {
    try {
      return window.matchMedia(query).matches;
    } catch {
      return false;
    }
  };
  return {
    userAgent: navigator.userAgent,
    platform: navigator.platform,
    maxTouchPoints: navigator.maxTouchPoints ?? 0,
    coarsePointer: media('(pointer: coarse)'),
    finePointer: media('(pointer: fine)'),
    noPointer: media('(pointer: none)'),
  };
}
