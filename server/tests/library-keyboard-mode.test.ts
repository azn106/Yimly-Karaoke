import { test } from 'node:test';
import assert from 'node:assert';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import {
  detectLibraryKeyboardMode,
  getLibraryKeyboardModePreference,
  LIBRARY_KEYBOARD_MODE_STORAGE_KEY,
  saveLibraryKeyboardModePreference,
  type LibraryKeyboardCapabilities,
} from '../../src/utils/libraryKeyboardMode.ts';

// Bootstrap a DOM before loading react-dom/client so React detects native input events instead of IE8 attachEvent fallback.
const bootstrapDom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost:3000' });
const prevBootWindow = (globalThis as any).window;
const prevBootDoc = (globalThis as any).document;
(globalThis as any).window = bootstrapDom.window;
(globalThis as any).document = bootstrapDom.window.document;
const { createRoot } = await import('react-dom/client');
const { default: GuestRoom } = await import('../../src/components/GuestRoom.tsx');
const { default: RoomSession } = await import('../../src/pages/RoomSession.tsx');
(globalThis as any).window = prevBootWindow;
(globalThis as any).document = prevBootDoc;
bootstrapDom.window.close();

function installDomEnv(options?: {
  userAgent?: string;
  platform?: string;
  maxTouchPoints?: number;
  coarsePointer?: boolean;
  finePointer?: boolean;
  noPointer?: boolean;
  localStorageSeed?: Record<string, string>;
  fetchHandler?: (url: string, init?: RequestInit) => Promise<Response>;
}) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost:3000/rooms/session-1?role=host',
  });

  const saved = {
    window: (globalThis as any).window,
    document: (globalThis as any).document,
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
    HTMLElement: (globalThis as any).HTMLElement,
    HTMLInputElement: (globalThis as any).HTMLInputElement,
    HTMLSelectElement: (globalThis as any).HTMLSelectElement,
    HTMLButtonElement: (globalThis as any).HTMLButtonElement,
    Node: (globalThis as any).Node,
    KeyboardEvent: (globalThis as any).KeyboardEvent,
    MouseEvent: (globalThis as any).MouseEvent,
    Event: (globalThis as any).Event,
    StorageEvent: (globalThis as any).StorageEvent,
    localStorage: (globalThis as any).localStorage,
    fetch: (globalThis as any).fetch,
    WebSocket: (globalThis as any).WebSocket,
    requestAnimationFrame: (globalThis as any).requestAnimationFrame,
    cancelAnimationFrame: (globalThis as any).cancelAnimationFrame,
    getComputedStyle: (globalThis as any).getComputedStyle,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as any).IS_REACT_ACT_ENVIRONMENT,
  };

  if (options?.userAgent !== undefined) {
    Object.defineProperty(dom.window.navigator, 'userAgent', {
      value: options.userAgent,
      configurable: true,
    });
  }
  if (options?.platform !== undefined) {
    Object.defineProperty(dom.window.navigator, 'platform', {
      value: options.platform,
      configurable: true,
    });
  }
  if (options?.maxTouchPoints !== undefined) {
    Object.defineProperty(dom.window.navigator, 'maxTouchPoints', {
      value: options.maxTouchPoints,
      configurable: true,
    });
  }

  dom.window.matchMedia = ((query: string) => {
    const matches =
      (query === '(pointer: coarse)' && Boolean(options?.coarsePointer)) ||
      (query === '(pointer: fine)' && Boolean(options?.finePointer)) ||
      (query === '(pointer: none)' && Boolean(options?.noPointer));
    return {
      matches,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    } as MediaQueryList;
  }) as any;

  dom.window.scrollTo = () => {};

  if (options?.localStorageSeed) {
    for (const [k, v] of Object.entries(options.localStorageSeed)) {
      dom.window.localStorage.setItem(k, v);
    }
  }

  class MockWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    readyState = 1;
    onopen: (() => void) | null = null;
    onmessage: ((ev: any) => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(_url: string) {
      setTimeout(() => this.onopen?.(), 0);
    }
    send() {}
    close() {
      this.readyState = 3;
    }
  }

  const defaultFetch = async (url: string) => {
    if (url.includes('/validate')) {
      return new Response(
        JSON.stringify({
          valid: true,
          session: { id: 'session-1', roomCode: '123456', status: 'active' },
          queue: [],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/state')) {
      return new Response(
        JSON.stringify({
          session: { id: 'session-1', roomCode: '123456', status: 'active' },
          queue: [],
          playback: null,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/api/karaoke/songs')) {
      return new Response(
        JSON.stringify([
          { id: 1, title: 'Snooze', artist: 'SZA', duration: 200, hasLrc: true },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/api/karaoke/search')) {
      return new Response(
        JSON.stringify({
          library: [{ id: 1, title: 'Snooze', artist: 'SZA', duration: 200, hasLrc: true }],
          external: [],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/api/settings/lyrics')) {
      return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.includes('/api/settings/background-music')) {
      return new Response(JSON.stringify({ enabled: false }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.includes('/api/settings/karaoke-defaults')) {
      return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  (globalThis as any).window = dom.window;
  (globalThis as any).document = dom.window.document;
  Object.defineProperty(globalThis, 'navigator', {
    value: dom.window.navigator,
    configurable: true,
  });
  (globalThis as any).HTMLElement = dom.window.HTMLElement;
  (globalThis as any).HTMLInputElement = dom.window.HTMLInputElement;
  (globalThis as any).HTMLSelectElement = dom.window.HTMLSelectElement;
  (globalThis as any).HTMLButtonElement = dom.window.HTMLButtonElement;
  (globalThis as any).Node = dom.window.Node;
  (globalThis as any).KeyboardEvent = dom.window.KeyboardEvent;
  (globalThis as any).MouseEvent = dom.window.MouseEvent;
  (globalThis as any).Event = dom.window.Event;
  (globalThis as any).StorageEvent = dom.window.StorageEvent;
  (globalThis as any).localStorage = dom.window.localStorage;
  (globalThis as any).fetch = options?.fetchHandler ?? defaultFetch;
  (globalThis as any).WebSocket = MockWebSocket;
  (globalThis as any).getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
  (globalThis as any).requestAnimationFrame = (cb: FrameRequestCallback) =>
    setTimeout(() => cb(Date.now()), 0) as unknown as number;
  (globalThis as any).cancelAnimationFrame = (id: number) => clearTimeout(id);
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

  return {
    dom,
    restore: () => {
      (globalThis as any).window = saved.window;
      (globalThis as any).document = saved.document;
      if (saved.navigator) {
        Object.defineProperty(globalThis, 'navigator', saved.navigator);
      }
      (globalThis as any).HTMLElement = saved.HTMLElement;
      (globalThis as any).HTMLInputElement = saved.HTMLInputElement;
      (globalThis as any).HTMLSelectElement = saved.HTMLSelectElement;
      (globalThis as any).HTMLButtonElement = saved.HTMLButtonElement;
      (globalThis as any).Node = saved.Node;
      (globalThis as any).KeyboardEvent = saved.KeyboardEvent;
      (globalThis as any).MouseEvent = saved.MouseEvent;
      (globalThis as any).Event = saved.Event;
      (globalThis as any).StorageEvent = saved.StorageEvent;
      (globalThis as any).localStorage = saved.localStorage;
      (globalThis as any).fetch = saved.fetch;
      (globalThis as any).WebSocket = saved.WebSocket;
      (globalThis as any).requestAnimationFrame = saved.requestAnimationFrame;
      (globalThis as any).cancelAnimationFrame = saved.cancelAnimationFrame;
      (globalThis as any).getComputedStyle = saved.getComputedStyle;
      (globalThis as any).IS_REACT_ACT_ENVIRONMENT = saved.IS_REACT_ACT_ENVIRONMENT;
      dom.window.close();
    },
  };
}

function setReactInputValue(el: HTMLInputElement | HTMLSelectElement, value: string) {
  const win = el.ownerDocument.defaultView!;
  const isSelect = el instanceof win.HTMLSelectElement;
  const proto = isSelect ? win.HTMLSelectElement.prototype : win.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new win.Event(isSelect ? 'change' : 'input', { bubbles: true }));
}

function assignLayoutGeometry(container: HTMLElement) {
  const searchInput = container.querySelector<HTMLElement>('[data-tv-id="library-search"], [data-tv-id="guest-library-search"]');
  const modeSelect = container.querySelector<HTMLElement>('[data-tv-id="library-keyboard-mode"], [data-tv-id="guest-library-keyboard-mode"]');
  const closeBtn = container.querySelector<HTMLElement>('[data-tv-id="library-close"]');
  const mockRect = (left: number, top: number, width: number, height: number): DOMRect =>
    ({
      left,
      top,
      width,
      height,
      right: left + width,
      bottom: top + height,
      x: left,
      y: top,
      toJSON: () => ({}),
    } as DOMRect);

  if (modeSelect) {
    Object.defineProperty(modeSelect, 'offsetWidth', { value: 100, configurable: true });
    Object.defineProperty(modeSelect, 'offsetHeight', { value: 30, configurable: true });
    modeSelect.getBoundingClientRect = () => mockRect(200, 16, 100, 30);
  }
  if (closeBtn) {
    Object.defineProperty(closeBtn, 'offsetWidth', { value: 36, configurable: true });
    Object.defineProperty(closeBtn, 'offsetHeight', { value: 36, configurable: true });
    closeBtn.getBoundingClientRect = () => mockRect(320, 14, 36, 36);
  }
  if (searchInput) {
    Object.defineProperty(searchInput, 'offsetWidth', { value: 300, configurable: true });
    Object.defineProperty(searchInput, 'offsetHeight', { value: 40, configurable: true });
    searchInput.getBoundingClientRect = () => mockRect(20, 70, 300, 40);
  }

  const rows: Array<[string[], number]> = [
    [['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'], 125],
    [['q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p'], 160],
    [['a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l'], 195],
    [['z', 'x', 'c', 'v', 'b', 'n', 'm', 'backspace'], 230],
    [['clear', 'space', 'search'], 265],
  ];
  for (const [keys, top] of rows) {
    keys.forEach((keyName, idx) => {
      const btn = container.querySelector<HTMLElement>(`[data-tv-id="kb-key-${keyName}"]`);
      if (!btn) return;
      const width = keyName === 'space' ? 160 : keyName === 'backspace' || keyName === 'clear' || keyName === 'search' ? 60 : 28;
      const left = 20 + idx * 32 + (keyName === 'space' ? 40 : keyName === 'search' ? 180 : 0);
      Object.defineProperty(btn, 'offsetWidth', { value: width, configurable: true });
      Object.defineProperty(btn, 'offsetHeight', { value: 28, configurable: true });
      btn.getBoundingClientRect = () => mockRect(left, top, width, 28);
    });
  }
}

test('detectLibraryKeyboardMode classifies TVs, tablets, phones, and desktops like Yimzo', () => {
  // 1. Android phone & iPhone default to System keyboard
  assert.strictEqual(
    detectLibraryKeyboardMode({ userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Mobile Safari/537.36' }),
    'system'
  );
  assert.strictEqual(
    detectLibraryKeyboardMode({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)' }),
    'system'
  );

  // 2. Android tablet defaults to On-screen keyboard
  assert.strictEqual(
    detectLibraryKeyboardMode({ userAgent: 'Mozilla/5.0 (Linux; Android 14; SM-X900) AppleWebKit/537.36' }),
    'ui'
  );
  assert.strictEqual(
    detectLibraryKeyboardMode({ userAgent: 'Mozilla/5.0 (Linux; Android 14; SM-X900) Mobile Safari/537.36' }),
    'ui'
  );

  // 3. iPad defaults to On-screen keyboard (including desktop-mode iPadOS Safari)
  assert.strictEqual(
    detectLibraryKeyboardMode({ userAgent: 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)', platform: 'iPad', maxTouchPoints: 5 }),
    'ui'
  );
  assert.strictEqual(
    detectLibraryKeyboardMode({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X)', platform: 'MacIntel', maxTouchPoints: 5 }),
    'ui'
  );

  // 4. TV/remote environments default to On-screen keyboard
  assert.strictEqual(
    detectLibraryKeyboardMode({ userAgent: 'Mozilla/5.0 (Linux; Android 11; Android TV) AppleWebKit/537.36' }),
    'ui'
  );
  assert.strictEqual(
    detectLibraryKeyboardMode({ userAgent: 'Mozilla/5.0 (Linux; GoogleTV)' }),
    'ui'
  );
  assert.strictEqual(
    detectLibraryKeyboardMode({ userAgent: 'Mozilla/5.0 (SMART-TV; Tizen 7.0)' }),
    'ui'
  );
  assert.strictEqual(
    detectLibraryKeyboardMode({ userAgent: 'Mozilla/5.0 (Web0S; Linux/SmartTV)' }),
    'ui'
  );
  assert.strictEqual(
    detectLibraryKeyboardMode({
      userAgent: 'Mozilla/5.0 (Linux; U; EmbeddedBrowser)',
      maxTouchPoints: 0,
      noPointer: true,
      coarsePointer: false,
      finePointer: false,
    }),
    'ui'
  );

  // 5. Desktop computers (including touch laptops with fine pointer & pointerless Linux desktops) default to System keyboard
  const touchLaptop: LibraryKeyboardCapabilities = {
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
    platform: 'Win32',
    maxTouchPoints: 10,
    coarsePointer: true,
    finePointer: true,
  };
  assert.strictEqual(detectLibraryKeyboardMode(touchLaptop), 'system');
  assert.strictEqual(
    detectLibraryKeyboardMode({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36', platform: 'Linux x86_64' }),
    'system'
  );
  assert.strictEqual(
    detectLibraryKeyboardMode({
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64)',
      platform: 'Linux x86_64',
      maxTouchPoints: 0,
      noPointer: true,
      coarsePointer: false,
      finePointer: false,
    }),
    'system'
  );
  assert.strictEqual(
    detectLibraryKeyboardMode({
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; ARM64; Touch)',
      platform: 'Win32',
      maxTouchPoints: 10,
      coarsePointer: true,
      finePointer: false,
    }),
    'ui'
  );
});

test('libraryKeyboardMode preference persists in localStorage and survives reload', () => {
  const env = installDomEnv();
  try {
    assert.strictEqual(getLibraryKeyboardModePreference(), 'auto');

    saveLibraryKeyboardModePreference('ui');
    assert.strictEqual(env.dom.window.localStorage.getItem(LIBRARY_KEYBOARD_MODE_STORAGE_KEY), 'ui');
    assert.strictEqual(getLibraryKeyboardModePreference(), 'ui');

    saveLibraryKeyboardModePreference('system');
    assert.strictEqual(env.dom.window.localStorage.getItem(LIBRARY_KEYBOARD_MODE_STORAGE_KEY), 'system');
    assert.strictEqual(getLibraryKeyboardModePreference(), 'system');

    saveLibraryKeyboardModePreference('auto');
    assert.strictEqual(env.dom.window.localStorage.getItem(LIBRARY_KEYBOARD_MODE_STORAGE_KEY), null);
    assert.strictEqual(getLibraryKeyboardModePreference(), 'auto');
  } finally {
    env.restore();
  }
});

test('RoomSession Host Add Songs supports TV auto-detection, mode override persistence, cursor-aware typing, and TV remote navigation', async () => {
  const searchUrls: string[] = [];
  const env1 = installDomEnv({
    userAgent: 'Mozilla/5.0 (Linux; Android 11; Android TV) AppleWebKit/537.36',
    noPointer: true,
    fetchHandler: async (url: string) => {
      if (url.includes('/api/karaoke/search')) {
        searchUrls.push(url);
      }
      if (url.includes('/validate')) {
        return new Response(
          JSON.stringify({
            valid: true,
            session: { id: 'session-1', roomCode: '123456', status: 'active' },
            queue: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/state')) {
        return new Response(
          JSON.stringify({
            session: { id: 'session-1', roomCode: '123456', status: 'active' },
            queue: [],
            playback: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/api/karaoke/songs')) {
        return new Response(JSON.stringify([{ id: 1, title: 'Snooze', artist: 'SZA', duration: 200, hasLrc: true }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/api/karaoke/search')) {
        return new Response(
          JSON.stringify({ library: [{ id: 1, title: 'Snooze', artist: 'SZA', duration: 200, hasLrc: true }], external: [] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  });

  const container = env1.dom.window.document.getElementById('root')!;
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        React.createElement(
          MemoryRouter,
          { initialEntries: ['/rooms/session-1?role=host'] },
          React.createElement(
            Routes,
            null,
            React.createElement(Route, { path: '/rooms/:sessionId', element: React.createElement(RoomSession) })
          )
        )
      );
    });
    await act(async () => {
      await new Promise(r => setTimeout(r, 30));
    });

    const addSongBtn = container.querySelector<HTMLButtonElement>('[data-tv-id="header-add-song-button"]');
    assert.ok(addSongBtn, 'Expected Add Song button on host room');

    await act(async () => {
      addSongBtn.click();
    });
    await act(async () => {
      await new Promise(r => setTimeout(r, 70));
    });

    const searchInput = container.querySelector<HTMLInputElement>('[data-tv-id="library-search"]')!;
    const modeSelect = container.querySelector<HTMLSelectElement>('[data-tv-id="library-keyboard-mode"]')!;
    assert.ok(searchInput && modeSelect);
    assert.strictEqual(modeSelect.value, 'auto');
    assert.strictEqual(searchInput.getAttribute('inputmode'), 'none', 'TV mode suppresses native keyboard');
    assert.ok(container.querySelector('[data-tv-keyboard="add-songs"]'), 'On-screen keyboard should auto-open on TV');

    // Cursor-aware insertion & selection replacement while input stays focused
    await act(async () => {
      searchInput.focus();
    });
    for (const keyId of ['kb-key-s', 'kb-key-z', 'kb-key-a']) {
      await act(async () => {
        container.querySelector<HTMLButtonElement>(`[data-tv-id="${keyId}"]`)!.click();
        await new Promise(r => setTimeout(r, 5));
      });
    }
    assert.strictEqual(searchInput.value, 'sza');

    await act(async () => {
      searchInput.setSelectionRange(1, 2); // select 'z'
      container.querySelector<HTMLButtonElement>('[data-tv-id="kb-key-o"]')!.click();
      await new Promise(r => setTimeout(r, 5));
    });
    assert.strictEqual(searchInput.value, 'soa');

    await act(async () => {
      searchInput.setSelectionRange(1, 1);
      container.querySelector<HTMLButtonElement>('[data-tv-id="kb-key-n"]')!.click();
      await new Promise(r => setTimeout(r, 5));
    });
    assert.strictEqual(searchInput.value, 'snoa');

    // Space + Backspace + Search submit
    await act(async () => {
      searchInput.setSelectionRange(4, 4);
      container.querySelector<HTMLButtonElement>('[data-tv-id="kb-key-space"]')!.click();
      await new Promise(r => setTimeout(r, 5));
    });
    await act(async () => {
      searchInput.setSelectionRange(5, 5);
      container.querySelector<HTMLButtonElement>('[data-tv-id="kb-key-1"]')!.click();
      await new Promise(r => setTimeout(r, 5));
    });
    assert.strictEqual(searchInput.value, 'snoa 1');

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-tv-id="kb-key-backspace"]')!.click();
      await new Promise(r => setTimeout(r, 5));
    });
    assert.strictEqual(searchInput.value, 'snoa ');

    // TV remote navigation: D-pad inside keyboard & SELECT key on search input
    assignLayoutGeometry(container);
    const keyQ = container.querySelector<HTMLButtonElement>('[data-tv-id="kb-key-q"]')!;
    await act(async () => {
      keyQ.focus();
      env1.dom.window.dispatchEvent(
        new env1.dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', keyCode: 39, bubbles: true, cancelable: true })
      );
    });
    assert.strictEqual(env1.dom.window.document.activeElement?.getAttribute('data-tv-id'), 'kb-key-w');

    // D-pad on <select> should NOT be intercepted so native select options work on TV remote
    await act(async () => {
      modeSelect.focus();
      const selectDpad = new env1.dom.window.KeyboardEvent('keydown', {
        key: 'ArrowDown',
        keyCode: 40,
        bubbles: true,
        cancelable: true,
      });
      env1.dom.window.dispatchEvent(selectDpad);
      assert.strictEqual(selectDpad.defaultPrevented, false);
    });

    // Back closes keyboard first before closing Add Songs panel
    await act(async () => {
      keyQ.focus();
      env1.dom.window.dispatchEvent(
        new env1.dom.window.KeyboardEvent('keydown', { key: 'Escape', keyCode: 27, bubbles: true, cancelable: true })
      );
    });
    assert.strictEqual(container.querySelector('[data-tv-keyboard="add-songs"]'), null);
    assert.ok(container.querySelector('[data-tv-id="library-search"]'), 'Add Songs panel stays open after first Back');
    assert.strictEqual(env1.dom.window.document.activeElement, searchInput);

    // Explicit TV remote SELECT on searchInput reopens keyboard & focuses kb-key-q
    await act(async () => {
      env1.dom.window.dispatchEvent(
        new env1.dom.window.KeyboardEvent('keydown', { key: 'Select', keyCode: 23, bubbles: true, cancelable: true })
      );
    });
    assert.ok(container.querySelector('[data-tv-keyboard="add-songs"]'), 'SELECT reopens keyboard in UI mode');
    assert.strictEqual(env1.dom.window.document.activeElement?.getAttribute('data-tv-id'), 'kb-key-q');

    // Search button submits query
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-tv-id="kb-key-search"]')!.click();
    });
    await act(async () => {
      await new Promise(r => setTimeout(r, 30));
    });
    assert.ok(searchUrls.some(u => u.includes('q=snoa')), 'Expected search request for typed query');

    // Reopen keyboard via click, switch to System mode, verify query is preserved and preference saved
    await act(async () => {
      searchInput.click();
    });
    assert.ok(container.querySelector('[data-tv-keyboard="add-songs"]'));

    await act(async () => {
      setReactInputValue(modeSelect, 'system');
    });
    assert.strictEqual(modeSelect.value, 'system');
    assert.strictEqual(searchInput.value, 'snoa ', 'Switching mode preserves search query');
    assert.strictEqual(searchInput.getAttribute('inputmode'), 'search');
    assert.strictEqual(container.querySelector('[data-tv-keyboard="add-songs"]'), null);
    assert.strictEqual(env1.dom.window.localStorage.getItem(LIBRARY_KEYBOARD_MODE_STORAGE_KEY), 'system');

    // Clear resets query cleanly when switched back to On-screen mode
    await act(async () => {
      setReactInputValue(modeSelect, 'ui');
    });
    await act(async () => {
      await new Promise(r => setTimeout(r, 70));
    });
    assert.strictEqual(searchInput.value, 'snoa ', 'Switching back to UI mode still preserves search query');
    assert.ok(container.querySelector('[data-tv-keyboard="add-songs"]'));
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-tv-id="kb-key-clear"]')!.click();
    });
    assert.strictEqual(searchInput.value, '');

    // Persist 'system' for reload test below
    await act(async () => {
      setReactInputValue(modeSelect, 'system');
    });
  } finally {
    await act(async () => {
      root.unmount();
    });
    env1.restore();
  }

  // Simulate page reload on TV with 'system' persisted in localStorage
  const envReload = installDomEnv({
    userAgent: 'Mozilla/5.0 (Linux; Android 11; Android TV) AppleWebKit/537.36',
    noPointer: true,
    localStorageSeed: { [LIBRARY_KEYBOARD_MODE_STORAGE_KEY]: 'system' },
  });
  const reloadContainer = envReload.dom.window.document.getElementById('root')!;
  const reloadRoot = createRoot(reloadContainer);
  try {
    await act(async () => {
      reloadRoot.render(
        React.createElement(
          MemoryRouter,
          { initialEntries: ['/rooms/session-1?role=host'] },
          React.createElement(
            Routes,
            null,
            React.createElement(Route, { path: '/rooms/:sessionId', element: React.createElement(RoomSession) })
          )
        )
      );
    });
    await act(async () => {
      await new Promise(r => setTimeout(r, 30));
    });

    await act(async () => {
      reloadContainer.querySelector<HTMLButtonElement>('[data-tv-id="header-add-song-button"]')!.click();
    });
    await act(async () => {
      await new Promise(r => setTimeout(r, 70));
    });

    const modeSelect = reloadContainer.querySelector<HTMLSelectElement>('[data-tv-id="library-keyboard-mode"]')!;
    const searchInput = reloadContainer.querySelector<HTMLInputElement>('[data-tv-id="library-search"]')!;
    assert.strictEqual(modeSelect.value, 'system', 'Persisted system preference restored on reload');
    assert.strictEqual(searchInput.getAttribute('inputmode'), 'search');
    assert.strictEqual(reloadContainer.querySelector('[data-tv-keyboard="add-songs"]'), null);
  } finally {
    await act(async () => {
      reloadRoot.unmount();
    });
    envReload.restore();
  }
});

test('GuestRoom Add Song defaults to System keyboard on Android phone and On-screen keyboard on iPad/TV without losing query', async () => {
  // 1. Android phone -> System mode by default, click does not open mini keyboard
  const phoneEnv = installDomEnv({
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Mobile Safari/537.36',
    coarsePointer: true,
    maxTouchPoints: 5,
  });
  try {
    const container = phoneEnv.dom.window.document.getElementById('root')!;
    const root = createRoot(container);

    await act(async () => {
      root.render(
        React.createElement(GuestRoom, {
          sessionId: 'session-1',
          roomCode: '123456',
          guestUsername: 'Guest',
          controllerId: 'ctrl-1',
          queue: [],
          onRefreshState: () => {},
        })
      );
    });

    const buttons = Array.from(container.querySelectorAll('button')) as HTMLButtonElement[];
    const addBtn = buttons.find(b => b.textContent?.includes('ADD SONG'))!;
    await act(async () => {
      addBtn.click();
    });

    const searchInput = container.querySelector<HTMLInputElement>('[data-tv-id="guest-library-search"]')!;
    const modeSelect = container.querySelector<HTMLSelectElement>('[data-tv-id="guest-library-keyboard-mode"]')!;
    assert.strictEqual(modeSelect.value, 'auto');
    assert.strictEqual(searchInput.getAttribute('inputmode'), 'search');
    assert.strictEqual(container.querySelector('[data-tv-keyboard="add-songs"]'), null);

    // Manually switching phone user to On-screen mode keeps query and renders mini keyboard
    await act(async () => {
      setReactInputValue(searchInput, 'test');
      setReactInputValue(modeSelect, 'ui');
    });
    await act(async () => {
      searchInput.click();
    });
    assert.strictEqual(searchInput.value, 'test');
    assert.strictEqual(searchInput.getAttribute('inputmode'), 'none');
    assert.ok(container.querySelector('[data-tv-keyboard="add-songs"]'));

    await act(async () => {
      root.unmount();
    });
  } finally {
    phoneEnv.restore();
  }

  // 2. iPad -> On-screen mode by default, suppresses native keyboard
  const ipadEnv = installDomEnv({
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
    platform: 'MacIntel',
    maxTouchPoints: 5,
    coarsePointer: true,
  });
    const container = ipadEnv.dom.window.document.getElementById('root')!;
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          React.createElement(GuestRoom, {
            sessionId: 'session-1',
            roomCode: '123456',
            guestUsername: 'Guest',
            controllerId: 'ctrl-1',
            queue: [],
            onRefreshState: () => {},
          })
        );
      });

      const buttons = Array.from(container.querySelectorAll('button')) as HTMLButtonElement[];
      const addBtn = buttons.find(b => b.textContent?.includes('ADD SONG'))!;
      await act(async () => {
        addBtn.click();
      });

      const searchInput = container.querySelector<HTMLInputElement>('[data-tv-id="guest-library-search"]')!;
      assert.strictEqual(searchInput.getAttribute('inputmode'), 'none');
      assert.ok(container.querySelector('[data-tv-keyboard="add-songs"]'));

      await act(async () => {
        searchInput.focus();
      });
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-tv-id="kb-key-a"]')!.click();
        await new Promise(r => setTimeout(r, 5));
      });
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-tv-id="kb-key-b"]')!.click();
        await new Promise(r => setTimeout(r, 5));
      });
      assert.strictEqual(searchInput.value, 'ab');

      // Escape closes keyboard first without closing Add Song sheet
      await act(async () => {
        ipadEnv.dom.window.dispatchEvent(
          new ipadEnv.dom.window.KeyboardEvent('keydown', { key: 'Escape', keyCode: 27, bubbles: true, cancelable: true })
        );
      });
      assert.strictEqual(container.querySelector('[data-tv-keyboard="add-songs"]'), null);
      assert.ok(container.querySelector('[data-add-song-sheet="true"]'));
    } finally {
      await act(async () => {
        root.unmount();
      });
      ipadEnv.restore();
    }
});
