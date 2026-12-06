import {blockedRepeat, rememberProgress, progressKey, stalled} from './navigation.mjs';
import {revealInView} from './rendering.mjs';
import {humanClick, replaceFocusedText, ROUTINE_NOTICE} from '../browser/human-input.mjs';
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const normalize = (value) => value.replace(/\s+/g, ' ').trim();
// The control id itself no longer matches the page.
export const stale = {
  status: 'stale',
  executed: false,
  message:
    'The control id is stale; use the returned current controls list. No extra observe is needed.',
};

// Scroll the open popup list one step from an option inside it. Long or
// virtualized lists render only part of their options at a time.
async function scrollOptions(page, node, {top = false} = {}) {
  return page.evaluate(
    ({node, top}) => {
      for (let p = window.__jevFast.nodes.get(node)?.parentElement; p; p = p.parentElement) {
        if (p === document.body || p === document.documentElement) return false;
        if (
          p.scrollHeight <= p.clientHeight + 1 ||
          !/auto|scroll/.test(getComputedStyle(p).overflowY)
        )
          continue;
        const before = p.scrollTop;
        p.scrollTop = top ? 0 : before + Math.max(p.clientHeight * 0.8, 40);
        return p.scrollTop !== before;
      }
      return false;
    },
    {node, top},
  );
}

// Write a query key by key, as a person types into a search field; widgets
// search on those key events. The field is focused, not clicked: a click on an
// open combobox would close its list again.
async function typeQuery(page, element, text) {
  const focused = await element.evaluate((e) => {
    const active = e.getRootNode().activeElement;
    return !!active && (active === e || e.contains(active));
  });
  if (!focused) await element.focus();
  await replaceFocusedText(page, text);
}
const click = (page, point) =>
  humanClick(page, point.x, point.y, undefined, {notice: ROUTINE_NOTICE});

// Query + bounded wait + exact selection. No model, selectors from the caller,
// hidden-field writes, keyboard submission, or fuzzy candidate answers.
export async function selectAutocomplete(slot, args, owner, reader) {
  const listOnly = args.option === undefined;
  const saved = slot.controls?.get(args.controlId);
  if (!saved) return stale;
  if (saved.owner !== owner) throw Error('A current controlId of this session is required.');
  const observed = await slot.page.evaluate(reader);
  if (saved.kind !== 'control' || !same(observed?.control_guards?.[saved.node], saved.guard))
    return stale;
  const key = JSON.stringify([
      listOnly ? 'autocomplete-options' : 'autocomplete',
      saved.node,
      args.text,
      args.option,
    ]),
    before = progressKey(observed);
  const selectionKey = listOnly
    ? null
    : JSON.stringify(['autocomplete-select', saved.node, normalize(args.option)]);
  if (!listOnly && (blockedRepeat(slot, key, before) || blockedRepeat(slot, selectionKey, before)))
    return stalled;
  slot.pending = null;
  const handle = await slot.page.evaluateHandle(
      (node) => window.__jevFast.nodes.get(node),
      saved.node,
    ),
    input = handle.asElement();
  let wrote = false,
    clicked = false,
    opened = false,
    typedAhead = false;
  const read = () =>
    input.evaluate((e) => {
      const c = window.__jevFast,
        // A declared search box has no list until it is searched with Enter.
        search =
          e instanceof HTMLInputElement &&
          (e.enterKeyHint === 'search' ||
            e.type === 'search' ||
            e.getAttribute('role') === 'searchbox'),
        widget =
          c.autocomplete(e) ??
          (search ? {options: [], selectedLabels: [], editable: true, value: e.value} : null);
      if (!widget) return null;
      const guard = c.controlGuard(e);
      if (!guard) return null;
      // Query and selected-caption changes are expected during selection;
      // identity, label, ownership and form are not (guard slots 7 and 17).
      // A dropdown button may name itself with its caption ("Country: Denmark");
      // that part of its label (slot 6) changes with the choice too.
      const shown = widget.editable === false ? (widget.value ?? '') : '';
      return {
        identity: guard
          .map((v, i) => (i === 6 && shown && typeof v === 'string' ? v.replace(shown, '') : v))
          .filter((_, i) => i !== 7 && i !== 17),
        value: widget.value ?? e.value,
        announced: c.announced?.(e) ?? '',
        valid: (e.validity?.valid ?? true) && e.getAttribute('aria-invalid') !== 'true',
        ...widget,
        options: widget.options.map((o) => ({...o, point: c.clickPoint(c.nodes.get(o.node))})),
        point: c.clickPoint(e),
      };
    });
  const stop = async (status, message, extra = {}) => {
    const state = await slot.page.evaluate(reader).catch(() => null);
    if (state) {
      const after = progressKey(state);
      rememberProgress(slot, key, after, after);
      if (clicked) rememberProgress(slot, selectionKey, after, after);
    }
    return {status, executed: wrote || clicked || opened, message, ...extra};
  };
  try {
    const initial = await read();
    if (initial?.editable === false && !initial.searchable && args.text !== undefined && listOnly)
      return {
        status: 'unsupported',
        executed: false,
        message:
          'This list has no text field; omit text to list its options, or select one with option.',
      };
    if (!initial)
      return {
        status: 'unsupported',
        executed: false,
        message:
          'No suggestion list is associated with this control; use a native select or an observed click target.',
      };
    await revealInView(slot, input);
    let current = await read();
    // An open popup may cover its own trigger; only a closed one needs a click.
    if (!current || !same(current.identity, initial.identity)) return stale;
    if (!current.expanded) {
      if (!current.point)
        return {
          status: 'stale',
          executed: false,
          message: 'The control is covered; nothing was clicked. Close what covers it, then retry.',
        };
      opened = true;
      await click(slot.page, current.point);
    }
    if ((args.text !== undefined || !listOnly) && initial.editable === false) {
      // A dropdown button: type into the search box its open popup shows.
      const until = Date.now() + 1500;
      while (!(current = await read())?.search && Date.now() < until)
        await new Promise((resolve) => setTimeout(resolve, 100));
      if (!current || !same(current.identity, initial.identity))
        return await stop('stale', 'The control changed; nothing was selected.');
      if (!current.search && listOnly)
        return await stop(
          'unsupported',
          'This dropdown has no search box. Omit text and pass option with the exact label; the tool scrolls a long list to find it. The suggestions below may be only the first part of the list.',
          {suggestions: current.options.map((o) => o.label).slice(0, 20)},
        );
      // With a wanted option the text only aids the search; without a search
      // box the option is picked from the (scrolled) list below.
      if (!current.search) {
        // A long or virtualized list moves to an option typed on its focused
        // trigger (type-ahead, as on a native select). Only the first word is
        // typed: a space picks the highlighted option in such lists.
        const word = normalize(args.option).split(' ')[0];
        if (
          word &&
          !current.options.some((o) => normalize(o.label) === normalize(args.option)) &&
          (await input.evaluate((e) => e.getRootNode().activeElement === e))
        ) {
          wrote = typedAhead = true;
          await slot.page.keyboard.type(word, {delay: 40});
        }
      } else if (args.text !== undefined) {
        const search = await slot.page.evaluateHandle(
          (node) => window.__jevFast.nodes.get(node),
          current.search,
        );
        try {
          wrote = true;
          await typeQuery(slot.page, search.asElement(), args.text);
        } finally {
          await search.dispose();
        }
      }
    } else if (args.text !== undefined) {
      if (current.value !== args.text) {
        wrote = true;
        await typeQuery(slot.page, input, args.text);
      } else await input.focus();
    }
    let match,
      sawOptions = false;
    // Reads the field until the wanted option (or, listing only, any option)
    // shows or waiting() ends; returns a stop result when the field changed.
    const poll = async (waiting) => {
      do {
        current = await read();
        if (!current || !same(current.identity, initial.identity))
          return await stop('stale', 'The field changed; nothing was selected.');
        sawOptions ||= current.options.length > 0;
        if (listOnly) {
          if (current.options.length) return null;
          await new Promise((resolve) => setTimeout(resolve, 100));
          continue;
        }
        const matches = current.options.filter(
          (o) => normalize(o.label) === normalize(args.option),
        );
        if (matches.length > 1)
          return await stop(
            'ambiguous',
            'More than one option has the same name; nothing was selected.',
            {
              suggestions: current.options.map((o) => o.label).slice(0, 20),
            },
          );
        if (matches.length === 1) {
          match = matches[0];
          return null;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      } while (waiting());
      return null;
    };
    // A site may announce suggestions, or mark the field expanded, before its
    // options can be read; wait somewhat longer then, still bounded.
    const started = Date.now();
    const stopped = await poll(
      () =>
        Date.now() < started + 2500 ||
        (Date.now() < started + 6000 &&
          !current.options.length &&
          Boolean(current.announced || current.expanded)),
    );
    if (stopped) return stopped;
    // A search box the page declares as one (enterkeyhint="search",
    // type=search, role=searchbox) lists its results only after Enter. Press
    // it once in the box that holds the typed query, then read again.
    if (!match && !current.options.length && wrote && normalize(String(args.text ?? ''))) {
      const searched = await slot.page
        .evaluate(() => {
          const e = document.activeElement;
          if (
            !(e instanceof HTMLInputElement) ||
            !(
              e.enterKeyHint === 'search' ||
              e.type === 'search' ||
              e.getAttribute('role') === 'searchbox'
            ) ||
            !e.value.trim()
          )
            return false;
          // Enter in a search box inside a form must not submit that form.
          const guard = (event) => event.preventDefault();
          window.__jevSearchGuard = guard;
          document.addEventListener('submit', guard, true);
          return true;
        })
        .catch(() => false);
      if (searched)
        try {
          await slot.page.keyboard.press('Enter');
        } finally {
          await slot.page
            .evaluate(() => {
              document.removeEventListener('submit', window.__jevSearchGuard, true);
              delete window.__jevSearchGuard;
            })
            .catch(() => {});
        }
      if (searched) {
        const pressed = Date.now();
        const again = await poll(() => Date.now() < pressed + 4000);
        if (again) return again;
      }
    }
    // A failed query can filter every shown option away. Clear it once and
    // read the unfiltered list, so the result names the real choices. Without
    // any option seen the query is kept: nothing shows that it filtered.
    let cleared = false;
    if (
      !match &&
      sawOptions &&
      !current.options.length &&
      current.editable !== false &&
      normalize(String(current.value ?? ''))
    ) {
      wrote = cleared = true;
      await typeQuery(slot.page, input, '');
      const until = Date.now() + 1500;
      do {
        current = await read();
        if (!current || !same(current.identity, initial.identity))
          return await stop('stale', 'The field changed; nothing was selected.');
        if (!listOnly) {
          const matches = current.options.filter(
            (o) => normalize(o.label) === normalize(args.option),
          );
          if (matches.length === 1) match = matches[0];
        }
        if (match || current.options.length) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      } while (Date.now() < until);
    }
    // The wanted option, or the full list, may lie below the rendered part.
    // Scroll the popup list from its top in bounded steps; never past its end.
    const seen = new Set(current.options.map((o) => o.label));
    // Type-ahead moved the list to the first option with that word, so the
    // wanted one is there or below it; scroll on from there first. A list that
    // ignored the keys is then read once more from its top.
    for (const fromTop of typedAhead ? [false, true] : [true]) {
      if (match || !current.options.length) break;
      if (fromTop)
        await scrollOptions(slot.page, current.options[0].node, {top: true}).catch(() => false);
      for (let step = 0; step < 60; step++) {
        await new Promise((resolve) => setTimeout(resolve, 120));
        current = await read();
        if (!current || !same(current.identity, initial.identity))
          return await stop('stale', 'The control changed; nothing was selected.');
        for (const o of current.options) seen.add(o.label);
        if (!listOnly) {
          const matches = current.options.filter(
            (o) => normalize(o.label) === normalize(args.option),
          );
          if (matches.length === 1) match = matches[0];
        }
        if (match || !current.options.length) break;
        if (!(await scrollOptions(slot.page, current.options.at(-1).node).catch(() => false)))
          break;
      }
    }
    // The query in the field (a dropdown's caption is not a query).
    const query =
      current.editable === false
        ? normalize(args.text ?? '')
        : normalize(String(current.value ?? ''));
    const unread = current.announced
      ? `The page announces suggestions ("${current.announced}"), but no option could be read from it; nothing was selected. `
      : '';
    if (listOnly)
      return {
        status: 'ready',
        executed: wrote || opened,
        selected: false,
        query: current.value,
        expanded: current.expanded,
        optionCount: seen.size,
        suggestions: [...seen],
        options: current.options.map(({label, selected}) => ({label, selected})),
        message: seen.size
          ? 'Nothing was selected. Call again with option set to the exact label (from suggestions) that matches the proven answer; typed text alone is cleared when the field loses focus.'
          : unread
            ? unread + 'Do not guess; inspect the form or report that the options cannot be read.'
            : query
              ? 'No option is shown for this query. Do not guess; clear the query with text="" to read the list.'
              : 'No option is shown, and the query is empty. Do not guess; type the start of the proven answer as text, or report that the field offers no options.',
      };
    if (!match)
      return await stop(
        'needs_selection',
        cleared && seen.size
          ? `No option matches "${args.text ?? args.option}"; the query was cleared and suggestions is the full list this field offers. Pick the option with the same meaning as the proven answer, or ask/report if none fits; do not search again for a value that is not offered.`
          : seen.size
            ? 'No option matches exactly, also after scrolling the whole list. Pick the returned option with the same meaning as the proven answer; do not repeat the same query.'
            : unread
              ? unread +
                'Do not repeat the same query; inspect the form, or report that the options cannot be read.'
              : `No option was shown${query ? ` for "${query}"` : ''}; nothing was selected. Do not repeat the same query; try a shorter query the proven answer starts with, or report that the field offers no matching option.`,
        {suggestions: [...seen].slice(0, 300), ...(cleared ? {query: ''} : {})},
      );
    // A dropdown list, or an option outside the visible part of the popup
    // (a long list opened without a query), is scrolled into view first.
    if (current.editable === false || !match.point) {
      const optionHandle = await slot.page.evaluateHandle(
        (node) => window.__jevFast.nodes.get(node),
        match.node,
      );
      try {
        await revealInView(slot, optionHandle.asElement());
      } finally {
        await optionHandle.dispose();
      }
      const fresh = await read();
      if (!fresh || !same(fresh.identity, initial.identity))
        return await stop('stale', 'The list changed; nothing was selected.');
    }
    // Recheck the same option immediately before clicking. Never use an old point.
    const point = await input.evaluate((e, {node, label}) => {
      const c = window.__jevFast,
        widget = c.autocomplete(e),
        option = widget?.options.find((o) => o.node === node && o.label === label);
      return option ? c.clickPoint(c.nodes.get(node)) : null;
    }, match);
    if (!point)
      return await stop(
        'stale',
        'The option is covered or the target changed; it was not clicked.',
      );
    let moved = false;
    try {
      await humanClick(
        slot.page,
        point.x,
        point.y,
        async () => {
          const now = await input.evaluate((e, {node, label}) => {
            const c = window.__jevFast,
              option = c.autocomplete(e)?.options.find((o) => o.node === node && o.label === label);
            return option ? c.clickPoint(c.nodes.get(node)) : null;
          }, match);
          moved = !now || Math.hypot(now.x - point.x, now.y - point.y) > 4;
          if (moved) throw Error('The option moved.');
        },
        {notice: ROUTINE_NOTICE},
      );
    } catch (error) {
      if (moved)
        return await stop('stale', 'The option moved or became covered; it was not clicked.');
      clicked = true;
      throw error;
    }
    clicked = true;
    await new Promise((resolve) => setTimeout(resolve, 100));
    // A field an earlier submit marked invalid may keep that mark until the
    // next submit; a valid selection then cannot clear it. It still needs the
    // exact option shown or selected.
    const validAfter = (state) => state.valid || initial.valid === false;
    const verifyUntil = Date.now() + 1000;
    let actual,
      verified = false;
    do {
      const state = await read();
      // A multiple choice adds a chip and may keep its list open.
      const chip = state?.selectedLabels?.find((l) => normalize(l) === normalize(match.label));
      actual = chip || state?.selectedLabels?.[0] || state?.value;
      verified =
        !!state &&
        same(state.identity, initial.identity) &&
        normalize(actual) === normalize(match.label) &&
        validAfter(state) &&
        (!state.expanded || Boolean(chip));
      if (verified) {
        if (state.expanded) await input.press('Escape');
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    } while (Date.now() < verifyUntil);
    // Some widgets display a shortened value (e.g. +49 for Germany +49), or
    // none the reader recognises. Reopen the same observed control and require
    // the exact option's selected state; never infer a match from a substring
    // or the click itself.
    if (!verified) {
      let state = await read();
      if (
        state &&
        validAfter(state) &&
        !state.expanded &&
        same(state.identity, initial.identity) &&
        state.point
      ) {
        await click(slot.page, state.point);
        const until = Date.now() + 1000;
        let selected = false;
        do {
          state = await read();
          const matches =
            state?.options.filter((o) => normalize(o.label) === normalize(match.label)) ?? [];
          selected =
            !!state &&
            same(state.identity, initial.identity) &&
            matches.length === 1 &&
            matches[0].selected === true;
          if (selected) break;
          await new Promise((resolve) => setTimeout(resolve, 100));
        } while (Date.now() < until);
        await input.press('Escape');
        state = await read();
        verified =
          selected &&
          !!state &&
          same(state.identity, initial.identity) &&
          validAfter(state) &&
          !state.expanded;
        actual = state?.selectedLabels?.[0] || state?.value;
      }
    }
    slot.history.push({action: match.label, kind: 'select', operation: 'AUTOCOMPLETE'});
    slot.history = slot.history.slice(-60);
    const selection = {label: match.label, actual, verified};
    if (!verified)
      return await stop(
        'uncertain',
        'The option was clicked, but its acceptance could not be verified. Inspect the returned form evidence; do not blindly repeat the action.',
        {selection},
      );
    return {
      status: 'ready',
      executed: true,
      selection,
      message:
        'The autocomplete selection was verified. Use the returned current observation; no extra observe or screenshot is needed.',
    };
  } catch (error) {
    if (!wrote && !clicked && !opened) throw error;
    return await stop(
      'uncertain',
      'Could not verify the autocomplete result; inspect the returned observation. ' +
        error.message.split('\n')[0],
    );
  } finally {
    await handle.dispose();
  }
}
