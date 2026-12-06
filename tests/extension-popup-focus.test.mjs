import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../extension/background.js', import.meta.url), 'utf8');
const NONE = -1;
const event = () => {
  const listeners = [];
  return {
    addListener: (fn) => listeners.push(fn),
    fire: (...args) => Promise.all(listeners.map((fn) => fn(...args))),
  };
};
const settle = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

// A Chrome with the given windows and tabs and background.js loaded into it.
// One AutoJob client is connected and has claimed the tab `owned`.
async function chromeWith({windows, tabs, focused, owned, os = 'win'}) {
  const calls = [];
  const state = {
    windows: new Map(windows.map((id) => [id, {id, state: 'normal'}])),
    tabs: new Map(tabs.map((t) => [t.id, {...t}])),
    focused,
    // Windows keeps the foreground with the application in front.
    refuseFocus: false,
  };
  const chrome = {
    runtime: {
      id: 'ext',
      onMessage: event(),
      getManifest: () => ({version: '1'}),
      getPlatformInfo: async () => ({os}),
    },
    storage: {
      session: {
        get: async (key) => (key === 'knownTabs' ? {knownTabs: [owned]} : {}),
        set: async () => {},
        remove: async () => {},
      },
    },
    debugger: {onEvent: event(), onDetach: event()},
    webNavigation: {onCreatedNavigationTarget: event()},
    tabs: {
      onActivated: event(),
      onRemoved: event(),
      get: async (id) => {
        const tab = state.tabs.get(id);
        if (!tab) throw Error('No tab');
        return {...tab};
      },
      query: async ({active}) => [...state.tabs.values()].filter((t) => t.active === active),
      update: async (id, change) => {
        calls.push(['tabs.update', id, {...change}]);
        return chrome.tabs.get(id);
      },
      remove: async () => {},
    },
    windows: {
      WINDOW_ID_NONE: NONE,
      onRemoved: event(),
      onFocusChanged: event(),
      getLastFocused: async () => {
        const id = state.focused === NONE ? [...state.windows.keys()][0] : state.focused;
        return {...state.windows.get(id), focused: id === state.focused};
      },
      get: async (id) => ({...state.windows.get(id), focused: id === state.focused}),
      update: async (id, change) => {
        calls.push(['windows.update', id, {...change}]);
        if (change.state) state.windows.get(id).state = change.state;
        if (change.focused && !state.refuseFocus) state.focused = id;
        else if (change.state === 'minimized' && state.focused === id) state.focused = NONE;
        return chrome.windows.get(id);
      },
    },
  };
  const sockets = [];
  class WebSocket {
    static OPEN = 1;
    readyState = 1;
    sent = [];
    constructor() {
      sockets.push(this);
      setTimeout(() => this.onopen());
    }
    send(data) {
      this.sent.push(JSON.parse(data));
    }
  }
  vm.runInNewContext(source, {
    chrome,
    WebSocket,
    URL,
    crypto,
    navigator: {userAgent: 'test'},
    setTimeout,
  });
  await new Promise((resolve) =>
    chrome.runtime.onMessage.fire(
      {type: 'connect', relayUrl: 'ws://127.0.0.1:1/jev/abcdefghijklmnop'},
      {id: 'ext'},
      resolve,
    ),
  );
  const [socket] = sockets;
  socket.onmessage({data: JSON.stringify({id: 1, method: 'tabs.claim', params: {tabId: owned}})});
  await settle();
  assert.deepEqual(socket.sent.at(-1), {id: 1, result: {}});
  return {chrome, state, calls, socket};
}

// Chrome selects the popup in its window and, with `raise`, focuses that window.
async function popup(env, {sourceTabId, tab, raise}) {
  for (const t of env.state.tabs.values()) if (t.windowId === tab.windowId) t.active = false;
  env.state.tabs.set(tab.id, {...tab, active: true});
  if (!env.state.windows.has(tab.windowId))
    env.state.windows.set(tab.windowId, {id: tab.windowId, state: 'normal'});
  await env.chrome.tabs.onActivated.fire({tabId: tab.id, windowId: tab.windowId});
  if (raise) {
    env.state.focused = tab.windowId;
    await env.chrome.windows.onFocusChanged.fire(tab.windowId);
  }
  await env.chrome.webNavigation.onCreatedNavigationTarget.fire({sourceTabId, tabId: tab.id});
  await settle(400);
}

// Window 1 is the AutoJob window: its home tab 10 is selected and tab 11 works
// in the background. Window 9 is the user's own window with tab 90.
const layout = {
  windows: [1, 9],
  tabs: [
    {id: 10, windowId: 1, active: true},
    {id: 11, windowId: 1, active: false},
    {id: 90, windowId: 9, active: true},
  ],
  owned: 11,
};

test('a background popup gives the tab and window focus back to the user', async () => {
  const env = await chromeWith({...layout, focused: 9});
  await popup(env, {sourceTabId: 11, tab: {id: 12, windowId: 1}, raise: true});
  assert.deepEqual(env.calls, [
    ['tabs.update', 10, {active: true}],
    ['windows.update', 9, {focused: true}],
  ]);
});

test('a background popup window is minimized while another application has the focus', async () => {
  const env = await chromeWith({...layout, focused: NONE});
  await popup(env, {sourceTabId: 11, tab: {id: 20, windowId: 2}, raise: true});
  assert.deepEqual(env.calls, [['windows.update', 2, {state: 'minimized'}]]);
});

test('a popup of the page the user is looking at stays in front', async () => {
  for (const tab of [
    {id: 12, windowId: 1},
    {id: 20, windowId: 2},
  ]) {
    const env = await chromeWith({
      ...layout,
      tabs: [
        {id: 10, windowId: 1, active: false},
        {id: 11, windowId: 1, active: true},
        {id: 90, windowId: 9, active: true},
      ],
      focused: 1,
    });
    await popup(env, {sourceTabId: 11, tab, raise: tab.windowId !== 1});
    assert.deepEqual(env.calls, []);
  }
});

test('focusing a minimized window opens it again', async () => {
  const env = await chromeWith({...layout, focused: 9});
  env.state.windows.get(1).state = 'minimized';
  env.socket.onmessage({
    data: JSON.stringify({id: 2, method: 'windows.update', params: {windowId: 1, focused: true}}),
  });
  await settle();
  assert.deepEqual(env.calls, [['windows.update', 1, {focused: true, state: 'normal'}]]);
});

// The app asks for the record's tab while it is in front of Chrome.
async function focusRefused(os, windowState) {
  const env = await chromeWith({...layout, focused: NONE, os});
  env.state.refuseFocus = true;
  env.state.windows.get(1).state = windowState;
  env.socket.onmessage({
    data: JSON.stringify({id: 2, method: 'windows.update', params: {windowId: 1, focused: true}}),
  });
  await settle(200);
  assert.deepEqual(env.socket.sent.at(-1), {id: 2, result: {}});
  return env;
}

test('a window Windows keeps behind the app is restored on top in its own size', async () => {
  for (const windowState of ['normal', 'maximized']) {
    const env = await focusRefused('win', windowState);
    assert.deepEqual(env.calls, [
      ['windows.update', 1, {focused: true}],
      ['windows.update', 1, {state: 'minimized'}],
      ['windows.update', 1, {state: windowState, focused: true}],
    ]);
  }
});

test('a full-screen window or another system keeps its window as it is', async () => {
  for (const [os, windowState] of [
    ['win', 'fullscreen'],
    ['mac', 'normal'],
  ]) {
    const env = await focusRefused(os, windowState);
    assert.deepEqual(env.calls, [['windows.update', 1, {focused: true}]]);
  }
});

test('a window Chrome raises just after the popup event still goes back', async () => {
  const env = await chromeWith({...layout, focused: 9});
  env.state.tabs.get(10).active = false;
  env.state.tabs.set(12, {id: 12, windowId: 1, active: true});
  await env.chrome.tabs.onActivated.fire({tabId: 12, windowId: 1});
  const handled = env.chrome.webNavigation.onCreatedNavigationTarget.fire({
    sourceTabId: 11,
    tabId: 12,
  });
  await settle(100);
  env.state.focused = 1;
  await env.chrome.windows.onFocusChanged.fire(1);
  await handled;
  assert.deepEqual(env.calls, [
    ['tabs.update', 10, {active: true}],
    ['windows.update', 9, {focused: true}],
  ]);
});
