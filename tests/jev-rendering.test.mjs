import test from 'node:test';
import assert from 'node:assert/strict';
import {acquireTabRendering} from '../app/jev/rendering.mjs';
import {waitForDocument} from '../app/jev/document.mjs';
import {JevBrowser} from '../app/jev/browser.mjs';

test('nested observations cannot suspend rendering before the parent form operation finishes', async () => {
  const commands = [];
  const slot = {
    page: {evaluate: async () => true},
    cdp: {send: async (method, args) => commands.push(args.enabled)},
  };
  const release = await acquireTabRendering(slot);
  try {
    let reads = 0;
    slot.page.evaluate = async () => ({
      url: 'https://fixture.test',
      loading: ++reads === 1,
      hidden: true,
    });
    await waitForDocument(slot, {attempts: 2, wait: async () => {}});
    assert.deepEqual(commands, [true]);
  } finally {
    await release();
  }
  assert.deepEqual(commands, [true, false]);
  await release();
  assert.deepEqual(commands, [true, false]);
});

test('rendering sessions are independent per tab and restore after the last concurrent user', async () => {
  const commands = [[], []],
    slots = commands.map((log) => ({
      page: {evaluate: async () => true},
      cdp: {send: async (method, args) => log.push(args.enabled)},
    }));
  const [first, nested, other] = await Promise.all([
    acquireTabRendering(slots[0]),
    acquireTabRendering(slots[0]),
    acquireTabRendering(slots[1]),
  ]);
  await first();
  assert.deepEqual(commands, [[true], [true]]);
  await other();
  assert.deepEqual(commands, [[true], [true, false]]);
  await nested();
  assert.deepEqual(commands, [
    [true, false],
    [true, false],
  ]);
});

test('cancelled or failed preparation restores rendering before returning the error', async () => {
  for (const outcome of ['abort', 'failure']) {
    const abort = new AbortController(),
      commands = [];
    const slot = {
      page: {evaluate: async () => true},
      cdp: {
        send: async (method, {enabled}) => {
          commands.push(enabled);
          if (enabled) {
            if (outcome === 'abort') abort.abort();
            else throw Error('CDP failed');
          }
        },
      },
    };
    await assert.rejects(
      acquireTabRendering(slot, {signal: abort.signal}),
      outcome === 'abort' ? {name: 'AbortError'} : /CDP failed/,
    );
    assert.deepEqual(commands, [true, false]);
  }
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(
    acquireTabRendering(
      {page: {evaluate: () => assert.fail('Already cancelled')}},
      {signal: abort.signal},
    ),
    {name: 'AbortError'},
  );
});

test('foreground tabs keep their normal focus state', async () => {
  const release = await acquireTabRendering({
    page: {evaluate: async () => false},
    cdp: {send: () => assert.fail('Foreground page needs no emulation')},
  });
  await release();
});

test('unresponsive visibility, enable and cleanup commands have a bounded lifetime', async () => {
  for (const stuck of ['visibility', 'enable', 'cleanup']) {
    const commands = [],
      never = new Promise(() => {});
    const slot = {
      page: {evaluate: () => (stuck === 'visibility' ? never : Promise.resolve(true))},
      cdp: {
        send: async (method, {enabled, state}) => {
          commands.push(state ?? enabled);
          if (stuck === (enabled ? 'enable' : 'cleanup') && !state) return never;
        },
      },
    };
    // A page whose scripts do not answer is woken and rendered as a hidden tab.
    if (stuck !== 'enable') {
      const release = await acquireTabRendering(slot, {timeoutMs: 10, busyMs: 10});
      await release();
    } else
      await assert.rejects(acquireTabRendering(slot, {timeoutMs: 10, busyMs: 10}), {
        code: 'TAB_RENDER_TIMEOUT',
      });
    assert.deepEqual(commands, stuck === 'visibility' ? ['active', true, false] : [true, false]);
    // Timed-out sessions cannot block later operations on the same tab.
    slot.page.evaluate = async () => false;
    await (
      await acquireTabRendering(slot, {timeoutMs: 10, busyMs: 10})
    )();
  }
});

test('a frozen tab is woken even when each browser command takes time', async () => {
  const commands = [];
  const slot = {
    page: {evaluate: () => new Promise(() => {})},
    cdp: {
      send: async (method, {enabled, state}) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        commands.push(state ?? enabled);
      },
    },
  };
  const release = await acquireTabRendering(slot, {timeoutMs: 20});
  await release();
  assert.deepEqual(commands, ['active', true, false]);
});

test('a busy background tab answering after the short bound still gets rendering', async () => {
  const commands = [];
  const slot = {
    page: {evaluate: () => new Promise(() => {})},
    cdp: {
      send: async (method, {enabled, state}) => {
        await new Promise((resolve) => setTimeout(resolve, 30));
        commands.push(state ?? enabled);
      },
    },
  };
  const release = await acquireTabRendering(slot, {timeoutMs: 10});
  await release();
  assert.deepEqual(commands, ['active', true, false]);
});

test('cancellation interrupts a pending rendering command and still restores the tab', async () => {
  const abort = new AbortController(),
    commands = [];
  let started;
  const pending = new Promise((resolve) => {
    started = resolve;
  });
  const slot = {
    page: {evaluate: async () => true},
    cdp: {
      send: async (method, {enabled}) => {
        commands.push(enabled);
        if (enabled) {
          started();
          return new Promise(() => {});
        }
      },
    },
  };
  const operation = acquireTabRendering(slot, {signal: abort.signal});
  await pending;
  abort.abort();
  await assert.rejects(operation, {name: 'AbortError'});
  assert.deepEqual(commands, [true, false]);
});

test('cancelling before the first browser call does not inspect or activate the tab', async () => {
  const abort = new AbortController();
  const slot = {
    page: {evaluate: () => assert.fail('Cancelled read')},
    cdp: {send: () => assert.fail('Cancelled activation')},
  };
  const pending = acquireTabRendering(slot, {signal: abort.signal});
  abort.abort();
  await assert.rejects(pending, {name: 'AbortError'});
});

test('cancelling one waiter does not cancel another operation sharing that tab', async () => {
  const commands = [],
    abort = new AbortController();
  let ready, started;
  const prepared = new Promise((resolve) => {
      started = resolve;
    }),
    pending = new Promise((resolve) => {
      ready = resolve;
    });
  const slot = {
    page: {evaluate: async () => true},
    cdp: {
      send: async (method, {enabled}) => {
        commands.push(enabled);
        if (enabled) {
          started();
          await pending;
        }
      },
    },
  };
  const parent = acquireTabRendering(slot);
  await prepared;
  const nested = acquireTabRendering(slot, {signal: abort.signal});
  abort.abort();
  await assert.rejects(nested, {name: 'AbortError'});
  assert.deepEqual(commands, [true]);
  ready();
  const release = await parent;
  await release();
  assert.deepEqual(commands, [true, false]);
});

test('foreign worker tabs are rejected before rendering or inspecting their DOM', async () => {
  const client = new JevBrowser('/unused'),
    slot = {
      id: 'foreign',
      page: {
        url: () => 'https://fixture.test',
        isClosed: () => false,
        evaluate: () => assert.fail('Foreign page read'),
      },
      cdp: {send: () => assert.fail('Foreign page emulated')},
    };
  client.tabs.set(slot.id, slot);
  client.context = async () => ({});
  client.reconcileJobs = async () => {};
  await assert.rejects(
    client.callTool({name: 'browser_observe', arguments: {tabId: slot.id}}, 'worker', {
      multiWorker: true,
    }),
    /another worker/,
  );
});

test('navigation during rendering preparation retries only the read in the new document', async () => {
  const client = new JevBrowser('/unused'),
    commands = [];
  let reads = 0,
    observations = 0;
  const slot = {
    page: {
      isClosed: () => false,
      evaluate: async () => {
        if (++reads === 1) throw Error('Execution context was destroyed');
        return true;
      },
    },
    cdp: {send: async (method, {enabled}) => commands.push(enabled)},
  };
  client.observeOnce = async () => {
    observations++;
    return {text: 'Fresh document'};
  };
  assert.deepEqual(await client.observe(slot), {text: 'Fresh document'});
  assert.equal(observations, 1);
  assert.deepEqual(commands, [true, false]);
});

test('revealing a control in a background tab runs with rendering enabled and restores it afterwards', async () => {
  const {revealInView} = await import('../app/jev/rendering.mjs');
  for (const hidden of [true, false]) {
    const commands = [],
      scrolled = [];
    const slot = {
      page: {evaluate: async () => hidden},
      cdp: {send: async (method, {enabled}) => commands.push(enabled)},
    };
    await revealInView(slot, {
      scrollIntoViewIfNeeded: async (options) => {
        scrolled.push({...options, during: [...commands]});
      },
      // The covered-element check runs in the page; nothing covers it here.
      evaluate: async () => {},
    });
    assert.deepEqual(scrolled, [{timeout: 2000, during: hidden ? [true] : []}]);
    assert.deepEqual(commands, hidden ? [true, false] : []);
  }
  const slot = {
      page: {evaluate: async () => true},
      cdp: {send: async (method, {enabled}) => commands.push(enabled)},
    },
    commands = [];
  await assert.rejects(
    revealInView(slot, {
      scrollIntoViewIfNeeded: async () => {
        throw Error('Timeout 2000ms exceeded');
      },
    }),
    /Timeout/,
  );
  assert.deepEqual(commands, [true, false], 'a failed reveal still restores the tab');
});

test('a hidden tab renders through focus emulation without coming forward', async () => {
  const calls = [];
  const slot = {
    page: {
      evaluate: async () => true,
      bringToFront: async () => calls.push('bringToFront'),
    },
    cdp: {send: async (method, {enabled}) => calls.push(enabled)},
  };
  const release = await acquireTabRendering(slot);
  assert.deepEqual(calls, [true]);
  await release();
  assert.deepEqual(calls, [true, false]);
});

test('a hidden tab keeps drawing frames for the operation so mouse moves are not held back', async () => {
  const commands = [],
    listeners = new Map();
  const slot = {
    page: {evaluate: async () => true},
    cdp: {
      send: async (method, args) => commands.push([method, args?.enabled ?? args?.sessionId]),
      on: (event, listener) => listeners.set(event, listener),
      off: (event, listener) => {
        if (listeners.get(event) === listener) listeners.delete(event);
      },
    },
  };
  const release = await acquireTabRendering(slot);
  listeners.get('Page.screencastFrame')({sessionId: 7});
  await release();
  assert.deepEqual(commands, [
    ['Emulation.setFocusEmulationEnabled', true],
    ['Page.startScreencast', undefined],
    ['Page.screencastFrameAck', 7],
    ['Page.stopScreencast', undefined],
    ['Emulation.setFocusEmulationEnabled', false],
  ]);
  assert.equal(listeners.size, 0);
});

test('a tab that cannot start a screencast still renders through focus emulation', async () => {
  const commands = [];
  const slot = {
    page: {evaluate: async () => true},
    cdp: {
      send: async (method, args) => {
        commands.push(method);
        if (method === 'Page.startScreencast') throw Error('Not supported');
      },
      on: () => {},
      off: () => {},
    },
  };
  const release = await acquireTabRendering(slot);
  await release();
  assert.deepEqual(commands, [
    'Emulation.setFocusEmulationEnabled',
    'Page.startScreencast',
    'Emulation.setFocusEmulationEnabled',
  ]);
});
