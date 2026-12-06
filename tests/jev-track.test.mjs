import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {JevBrowser} from '../app/jev/browser.mjs';

// A page whose setup failed once (for example while it was navigating) is
// tracked again on the next call instead of failing forever.
test('a failed tab setup is not cached', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'jev-track-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const client = new JevBrowser(directory, {
    connection: 'separate',
    headless: true,
    config: async () => ({}),
    choose: async () => {
      throw Error('No model required');
    },
  });
  const page = {
    on() {},
    addInitScript: async () => {},
    evaluate: async () => {},
    isClosed: () => false,
  };
  let attempts = 0;
  const context = {
    newCDPSession: async () => {
      if (attempts++ === 0) throw Error('frame.evaluateHandle: Execution context was destroyed');
      return {send: async () => ({targetInfo: {targetId: 'TAB1'}})};
    },
  };
  await assert.rejects(client.track(context, page), /context was destroyed/);
  const slot = await client.track(context, page);
  assert.equal(slot.id, 'TAB1');
  assert.equal(await client.track(context, page), slot);
});

// A task resumed after the user solved a CAPTCHA on the retained tab reads the
// check from the page again instead of inheriting the previous run's handoff.
test('a new run on a tab starts with a fresh verification budget', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'jev-track-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const client = new JevBrowser(directory, {
    connection: 'separate',
    headless: true,
    config: async () => ({}),
    choose: async () => {
      throw Error('No model required');
    },
  });
  client.noteTab = () => {};
  client.persistTabs = async () => {};
  const slot = {id: 'TAB1', page: {url: () => 'https://example.com/apply'}};
  const state = {automationWorkspaceId: 'w1'};
  await client.claimAutomationTab(slot, 'run-1', state);
  Object.assign(slot, {
    verification: {state: 'required', handoff: true, attempts: 2},
    verificationCheckboxAttempt: 'https://captcha.example/anchor',
    captchaDocument: {id: 1, url: 'https://example.com/apply'},
  });
  await client.claimAutomationTab(slot, 'run-1', state);
  assert.equal(slot.verification.handoff, true);
  await client.claimAutomationTab(slot, 'run-2', state);
  assert.equal(slot.verification, undefined);
  assert.equal(slot.verificationCheckboxAttempt, undefined);
  assert.equal(slot.captchaDocument, undefined);
});
