// @ts-check
// LinkedIn site extension: a site exception the user explicitly requested
// (2026-10-05). Since 2026-10-19 a scan reads LinkedIn only in the user's
// signed-in browser, like a person browsing: the results page lists its cards
// (dom.collect/results) and each new posting opens on its own page
// (dom.listing). LinkedIn's logged-out jobs-guest API is no longer read; it
// refused after a few dozen requests an hour. Everything after the read
// (known listings, assessment, evidence, queue) stays generic. The results
// page shows one posting at a time beside its cards (dom.pane): a scan clicks
// each new card there and opens a posting's own page only when the pane does
// not show it.
import {listingPage} from './listing.mjs';
import {cardCollector} from '../sources/card-collector.mjs';
import {SearchValueError} from './search.mjs';
import {LINKEDIN_COUNTRIES} from './linkedin-countries.mjs';

// Saved searches keep the address they were made with: the jobs-guest search
// (until 2026-10-19), the classic /jobs/search/ or the 2026 /jobs/search-results/.
const SEARCH_PATHS = new Set([
  '/jobs-guest/jobs/api/seeMoreJobPostings/search',
  '/jobs/search',
  '/jobs/search/',
  '/jobs/search-results',
  '/jobs/search-results/',
]);
// The signed-in results page lists 25 cards.
export const LINKEDIN_PAGE_SIZE = 25;
// Page views of the user's account: 5-7.5 s apart and at most 240 an hour
// (doubled twice at the user's request on 2026-10-19: 20-30 s and 60 an hour
// from 2026-10-12, then 10-15 s and 120 an hour, drew no block). Results pages
// and postings share this budget (the worker's browser budget for the site).
// A card click on the results page loads no page, only the posting it shows:
// 2.5-5 s apart, like a person reading the list, and at most 480 an hour.
export const LINKEDIN_PACING = {
  minIntervalMs: 5000,
  jitterMs: 2500,
  budget: {requests: 240, windowMs: 60 * 60000},
  pane: {minIntervalMs: 2500, jitterMs: 2500, budget: {requests: 480, windowMs: 60 * 60000}},
};

const linkedInHost = (host) => host === 'linkedin.com' || host.endsWith('.linkedin.com');
// What a LinkedIn address is: a job search, a posting (with its job ID), or none.
export function linkedInAddress(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || !linkedInHost(url.hostname)) return null;
  if (SEARCH_PATHS.has(url.pathname)) return {kind: 'search', url: url.href};
  const id =
    url.pathname.match(/^\/jobs\/view\/(?:[^/]*-)?(\d{6,})\/?$/)?.[1] ??
    url.pathname.match(/^\/jobs-guest\/jobs\/api\/jobPosting\/(\d{6,})\/?$/)?.[1];
  return id ? {kind: 'detail', id, url: url.href} : null;
}

// A saved search address as the search the collector pages through, from its
// first page.
export function linkedInSearchUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || !linkedInHost(url.hostname))
    throw Error('A LinkedIn address is required.');
  if (!SEARCH_PATHS.has(url.pathname))
    throw Error(
      'The LinkedIn collector pages through job search addresses; save a search recipe with the search template.',
    );
  url.searchParams.delete('start');
  return url.href;
}

// The 2026 signed-in search (/jobs/search-results/) drops the location,
// work mode and sort parameters of the older addresses (observed 2026-10-19).
// It keeps keywords, start and f_TPR (posted within), takes the location as a
// geoId, and reads a work mode written into the keywords ("… remote"). Results
// come in relevance order.
const fold = (text) =>
  text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
// Every country by its names (linkedin-countries.mjs), plus the worldwide search.
/** @type {Map<string, number>} */
const GEO_IDS = new Map();
for (const [geoId, ...names] of Object.values(LINKEDIN_COUNTRIES))
  for (const name of names) GEO_IDS.set(fold(String(name)), Number(geoId));
for (const [name, geoId] of Object.entries({
  deutschland: 101282230,
  usa: 103644278,
  us: 103644278,
  uk: 101165590,
  worldwide: 92000000,
}))
  GEO_IDS.set(name, geoId);
// A location that names a country ("Germany", "the Netherlands") is its geoId.
// A place within one ("Berlin, Germany", "New Jersey") has its own geoId,
// which the source learns in the browser (search-learning.mjs); searching its
// whole country instead widened a city search without saying so.
const geoIdOf = (location) => GEO_IDS.get(fold(location)) ?? null;
// A place's geoIds from the lookup behind LinkedIn's location field, best
// match first (one request per learned value). The hits carry no names, so
// the learning trial checks that the results follow the place. Clicking the
// location field in the AI search kept failing (JOBLOOP-H/J/N/12/13).
// ADMIN_DIVISION_1 covers states and constituent countries (England,
// California, Bavaria); without it the lookup offered only places inside them.
/** @param {string} field @param {string} value @param {{signal?: AbortSignal, fetch?: typeof globalThis.fetch}} [options] */
export async function linkedInGeoSuggestions(
  field,
  value,
  {signal, fetch = globalThis.fetch} = {},
) {
  if (field !== 'location' || !String(value ?? '').trim()) return [];
  const url = new URL('https://www.linkedin.com/jobs-guest/api/typeaheadHits');
  url.searchParams.set('typeaheadType', 'GEO');
  url.searchParams.set(
    'geoTypes',
    'POPULATED_PLACE,ADMIN_DIVISION_1,ADMIN_DIVISION_2,MARKET_AREA,COUNTRY_REGION',
  );
  url.searchParams.set('query', String(value).trim());
  const timeout = AbortSignal.timeout(10000);
  const response = await fetch(url, {
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!response.ok) return [];
  const hits = await response.json();
  return (Array.isArray(hits) ? hits : [])
    .map((hit) => String(hit?.id ?? ''))
    .filter((id) => /^\d+$/.test(id))
    .slice(0, 3)
    .map((id) => ({param: 'geoId', value: id}));
}
const WORK_MODES = {1: 'on-site', 2: 'remote', 3: 'hybrid'};
// The signed-in results page for a saved search address, at the same offset.
export function linkedInSignedInSearch(value) {
  const saved = new URL(value).searchParams,
    open = new URL('https://www.linkedin.com/jobs/search-results/');
  const modes = (saved.get('f_WT') ?? '')
    .split(',')
    .map((mode) => WORK_MODES[mode.trim()])
    .filter(Boolean);
  const keywords = [saved.get('keywords') ?? '', ...modes].join(' ').trim();
  if (keywords) open.searchParams.set('keywords', keywords);
  const location = saved.get('location')?.trim(),
    geoId = saved.get('geoId') ?? (location ? geoIdOf(location) : null);
  if (location && !geoId)
    throw new SearchValueError(
      'location',
      location,
      `LinkedIn takes a search location only as a geoId, and the app knows the geoId of countries only, not of "${location}". Choose the location in LinkedIn's own location field: the results address then carries its geoId=… parameter.`,
    );
  if (geoId) open.searchParams.set('geoId', String(geoId));
  for (const key of ['f_TPR', 'start'])
    if (saved.get(key)) open.searchParams.set(key, saved.get(key));
  return open.href;
}

// One posting page open in the browser (logged in or not), or the posting the
// results page's pane shows. Runs inside the page, so it is self-contained.
// The signed-in layout (observed 2026-10-19) has generated class names and no
// h1: its description sits in the "about the job" component, which carries the
// job ID (key), and the tab title reads "Title | Company | LinkedIn". The guest
// layout keeps its named classes. Styled Unicode letters become plain (NFKC).
// The people the posting shows (its hiring team and others LinkedIn suggests
// reaching out to) come along: each is a profile link holding the name, the
// connection degree, the headline and LinkedIn's reason ("School alum from …").
// Since 2026-11 the "about the job" component carries a random key: its
// heading marks it, and the job ID comes from the posting's other
// JobDetails_…_<ID> components or from its own address.
export function collectLinkedInPosting() {
  const clean = (value) =>
    String(value ?? '')
      .normalize('NFKC')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n\s*\n\s*\n+/g, '\n\n')
      .trim();
  const text = (selectors) => {
    for (const selector of selectors) {
      const value = clean(document.querySelector(selector)?.innerText);
      if (value) return value;
    }
    return '';
  };
  // The company is the part before "LinkedIn"; a title may hold " | " itself.
  const tab = document.title.split(' | ').map(clean);
  const fromTab =
    tab.length >= 3 && tab.at(-1) === 'LinkedIn' ? [tab.slice(0, -2).join(' | '), tab.at(-2)] : [];
  const section = document.querySelector('[componentkey^="JobDetailsPeopleWhoCanHelpSlot_"]'),
    people = new Map(),
    degree = /^(?:•\s*)?(?:1st|2nd|3rd\+?)$/i,
    controls = /^(?:Message|Connect|Follow|Show all|View profile)$/i;
  for (const link of section?.querySelectorAll('a[href*="/in/"]') ?? []) {
    const profileUrl = String(/** @type {HTMLAnchorElement} */ (link).href).split(/[?#]/)[0],
      lines = String(/** @type {HTMLElement} */ (link).innerText ?? '')
        .split('\n')
        .map(clean)
        .filter(Boolean);
    const name = (lines[0] ?? '').replace(/\s*•\s*(?:1st|2nd|3rd\+?)$/i, '').trim();
    if (!name || (people.get(profileUrl)?.name.length ?? 0) > name.length) continue;
    const rest = lines.slice(1).filter((line) => !degree.test(line) && !controls.test(line));
    // A hiring team card starts with its heading; the section around it does not.
    let hiringTeam = false;
    for (
      let node = link.parentElement;
      node && node !== section.parentElement;
      node = node.parentElement
    )
      if (/^Meet the hiring team/i.test(clean(/** @type {HTMLElement} */ (node).innerText))) {
        hiringTeam = true;
        break;
      }
    people.set(profileUrl, {
      name,
      profileUrl,
      degree:
        (lines.find((line) => degree.test(line) || / • (?:1st|2nd|3rd)/.test(line)) ?? '').match(
          /1st|2nd|3rd\+?/,
        )?.[0] ?? '',
      headline: rest[0] ?? '',
      insight: rest[1] ?? '',
      hiringTeam,
    });
  }
  const heading = [...document.querySelectorAll('h1, h2, h3')].find((node) =>
      /^(?:About the job|Info zum Job|Über den Job|À propos de l’offre d’emploi|Acerca del empleo|Over de vacature|İş hakkında)$/i.test(
        clean(/** @type {HTMLElement} */ (node).textContent),
      ),
    ),
    about =
      document.querySelector('[componentkey^="JobDetails_AboutTheJob_"]') ??
      heading?.closest('[componentkey]') ??
      null;
  return {
    url: location.href,
    key:
      [...document.querySelectorAll('[componentkey^="JobDetails"]')]
        .map((node) => node.getAttribute('componentkey')?.match(/^JobDetails_\w+?_(\d+)$/)?.[1])
        .find(Boolean) ??
      String(location.pathname ?? '').match(/^\/jobs\/view\/(?:[^/]*-)?(\d+)\/?$/)?.[1] ??
      null,
    title:
      text([
        '.job-details-jobs-unified-top-card__job-title h1',
        '.job-details-jobs-unified-top-card__job-title',
        '.top-card-layout__title',
        'main h1',
        'h1',
      ]) ||
      fromTab[0] ||
      '',
    company:
      text([
        '.job-details-jobs-unified-top-card__company-name a',
        '.job-details-jobs-unified-top-card__company-name',
        '.topcard__org-name-link',
      ]) ||
      fromTab[1] ||
      '',
    location: text([
      '.job-details-jobs-unified-top-card__primary-description-container .tvm__text',
      '.job-details-jobs-unified-top-card__bullet',
      '.topcard__flavor--bullet',
    ]),
    description:
      clean(
        /** @type {HTMLElement | null} */ (
          about?.querySelector('[data-testid="expandable-text-box"]')
        )?.innerText,
      ) ||
      text([
        '[componentkey^="JobDetails_AboutTheJob_"]',
        '#job-details',
        '.jobs-description__content .jobs-box__html-content',
        '.jobs-description-content__text',
        '.show-more-less-html__markup',
        '.description__text',
      ]),
    closed: /No longer accepting applications/i.test(document.body?.innerText ?? ''),
    people: [...people.values()],
  };
}
// A posting is read only with its own description; a short block is a
// placeholder or a login prompt, not the listing. The description's expand
// button ("… more") is not part of it.
export function readLinkedInPosting(raw) {
  const description = String(raw?.description ?? '')
    .trim()
    .replace(/\n\s*\.{3}\s*(?:more|mehr)$/i, '')
    .trim();
  if (!raw?.title || description.length < 200) return null;
  const people = (Array.isArray(raw.people) ? raw.people : [])
    .filter((person) => person?.name && person.profileUrl)
    .slice(0, 6)
    .map((person) => ({
      name: String(person.name).slice(0, 120),
      profileUrl: String(person.profileUrl),
      headline: String(person.headline ?? '').slice(0, 200),
      // Why the listing shows this person: its hiring team, or LinkedIn's
      // suggestion with its reason and the connection degree.
      hiringTeam: person.hiringTeam === true,
      insight: [person.degree ? `${person.degree}-degree connection` : '', person.insight]
        .filter(Boolean)
        .join(' · ')
        .slice(0, 200),
    }));
  return {
    title: raw.title,
    company: raw.company || null,
    location: raw.location || null,
    description,
    fields: {},
    closed: Boolean(raw.closed),
    ...(people.length ? {people} : {}),
  };
}

// The signed-in results page (/jobs/search-results/). Runs inside the page, so it is self-contained. The list renders only the
// cards near the viewport, but every list item carries its job ID; a card
// not rendered yet gives its ID alone and the posting read fills it in.
// Styled Unicode letters become plain (NFKC).
export function collectLinkedInResults() {
  if (!location.pathname.startsWith('/jobs/search')) return null;
  const clean = (value) =>
    String(value ?? '')
      .normalize('NFKC')
      .replace(/\s+/g, ' ')
      .trim();
  const jobs = new Map();
  // A card reads title (often twice, once marked "(Verified job)"), company,
  // location, then dates and badges.
  const add = (id, card) => {
    if (!id) return;
    const job = jobs.get(id) ?? {id, title: '', company: '', location: ''};
    const lines = [
      ...new Set(
        String(card?.innerText ?? '')
          .split('\n')
          .map((line) => clean(line).replace(/\s*\(Verified job\)$/i, ''))
          .filter(Boolean),
      ),
    ];
    const link = card?.querySelector?.('a[href*="/jobs/view/"]');
    job.title ||= clean(link?.getAttribute('aria-label') || link?.innerText) || lines[0] || '';
    const rest = lines.filter((line) => line !== job.title);
    job.company ||= rest[0] ?? '';
    job.location ||= rest[1] ?? '';
    jobs.set(id, job);
  };
  // The 2026 layout marks each card with its job ID; the older one put it on
  // the list item.
  for (const item of document.querySelectorAll('[componentkey^="job-card-component-ref-"]'))
    if (!item.parentElement?.closest('[componentkey^="job-card-component-ref-"]'))
      add(item.getAttribute('componentkey').match(/(\d+)$/)?.[1], item);
  for (const item of document.querySelectorAll('[data-occludable-job-id], [data-job-id]'))
    add(item.getAttribute('data-occludable-job-id') || item.getAttribute('data-job-id'), item);
  for (const link of document.querySelectorAll('a[href*="/jobs/view/"]'))
    add(
      /** @type {HTMLAnchorElement} */ (link).href.match(/\/jobs\/view\/(?:[^/?#]*-)?(\d+)/)?.[1],
      link.closest('li') ?? link.parentElement,
    );
  const text = document.querySelector('main')?.innerText ?? document.body?.innerText ?? '';
  return {
    url: location.href,
    jobs: [...jobs.values()],
    noResults: /No matching jobs found|Keine passenden Jobs/i.test(text),
  };
}
// The card of a job ID on the results page, to show it in the pane. Runs
// inside the page, so it is self-contained.
export function linkedInCard(key) {
  return (
    document.querySelector(`[componentkey="job-card-component-ref-${key}"][role="button"]`) ??
    document.querySelector(`[componentkey="job-card-component-ref-${key}"]`) ??
    document.querySelector(`[data-occludable-job-id="${key}"], [data-job-id="${key}"]`)
  );
}
const signedInResults = (raw) => {
  if (!raw?.jobs || (!raw.jobs.length && !raw.noResults)) return null;
  const address = new URL(raw.url),
    start = Number(address.searchParams.get('start') ?? 0) || 0,
    next = new URL(address);
  next.searchParams.set('start', String(start + raw.jobs.length));
  const number = Math.floor(start / LINKEDIN_PAGE_SIZE) + 1;
  return {
    listings: raw.jobs.map((job) => ({
      ...job,
      url: `https://www.linkedin.com/jobs/view/${job.id}/`,
      text: [job.title, job.company, job.location].filter(Boolean).join(' · '),
    })),
    pagination: [
      {text: String(number), url: address.href, kind: 'link', current: true, disabled: false},
      ...(raw.jobs.length >= LINKEDIN_PAGE_SIZE
        ? [
            {
              text: String(number + 1),
              url: next.href,
              kind: 'link',
              current: false,
              disabled: false,
            },
          ]
        : []),
    ],
  };
};
// The cards of a signed-in results page in the collector's terms: the next
// page continues the saved search address at the offset after these cards.
export function linkedInBrowserCards(page, url) {
  if (page?.siteExtension !== 'linkedin') return null;
  const jobs = (page.links ?? [])
    .filter((link) => link.listing && link.id)
    .map((link) => ({
      url: link.url,
      title: link.title || '',
      company: link.company || '',
      location: link.location || '',
    }));
  const saved = new URL(url),
    start = Number(saved.searchParams.get('start') ?? 0) || 0;
  if (!jobs.length && !page.pagination?.length) return null;
  const nextUrl =
    jobs.length >= LINKEDIN_PAGE_SIZE
      ? (saved.searchParams.set('start', String(start + jobs.length)), saved.href)
      : null;
  return {
    url,
    jobs,
    page: Math.floor(start / LINKEDIN_PAGE_SIZE) + 1,
    totalPages: null,
    nextUrl,
    complete: !nextUrl,
  };
}

// Result pages hold cards only, so the app opens each new posting itself at
// the pacing above and hands the agent ready review batches (a collector).
// Both open in the user's signed-in browser.
const collector = cardCollector({
  templateId: 'job-search',
  searchUrl: linkedInSearchUrl,
  listingIn: 'browser',
  cardsInBrowser: {open: linkedInSignedInSearch, read: linkedInBrowserCards},
  detail: (job) => ({
    ...listingPage({
      browser: 'LinkedIn (signed-in browser)',
      url: job.url,
      title: job.company ? `${job.title} @ ${job.company}` : job.title,
      description: job.description,
      fields: {
        company: job.company,
        location: job.location,
        postedAt: job.publishedAt,
        ...job.criteria,
      },
      notes: job.closed ? ['No longer accepting applications.'] : [],
      people: job.people,
    }),
    cells: {company: job.company, location: job.location},
  }),
});

// Job-search scans use the collector; other reads (records, other templates)
// open the page in the browser, where the same page readers apply.
export default {
  id: 'linkedin',
  // The browser pacing of the collector's page views, shown on the Sources page.
  pacing: LINKEDIN_PACING,
  suggestSearchValue: linkedInGeoSuggestions,
  matches: (value) => {
    try {
      const u = new URL(value);
      return u.protocol === 'https:' && linkedInHost(u.hostname);
    } catch {
      return false;
    }
  },
  collector,
  // One posting under every address LinkedIn gives it (country hosts, title
  // slugs, the guest endpoint): its job ID.
  listingKey: (url) => {
    const posting = linkedInAddress(url);
    return posting?.kind === 'detail' ? `https://www.linkedin.com/jobs/view/${posting.id}` : null;
  },
  // A posting opened in the browser (the collector's listing reads).
  dom: {
    listing: {
      handles: (url) => linkedInAddress(url)?.kind === 'detail',
      // Signed in, a country host with a title slug (de.linkedin.com/jobs/view/
      // senior-…-4437671367) shows an error page; the plain job address works.
      open: (url) => {
        const posting = linkedInAddress(url);
        return posting?.kind === 'detail'
          ? `https://www.linkedin.com/jobs/view/${posting.id}/`
          : url;
      },
      collect: collectLinkedInPosting,
      read: readLinkedInPosting,
    },
    // The signed-in results page (the collector's result pages).
    collect: collectLinkedInResults,
    results: signedInResults,
    // The posting a card shows beside the 2026 results page, read like its
    // own page (the key is on its "about the job" component).
    pane: {
      handles: (url) =>
        linkedInAddress(url)?.kind === 'search' &&
        new URL(url).pathname.startsWith('/jobs/search-results'),
      key: (url) => {
        const posting = linkedInAddress(url);
        return posting?.kind === 'detail' ? posting.id : null;
      },
      card: linkedInCard,
      collect: collectLinkedInPosting,
      read: readLinkedInPosting,
    },
  },
  // The search address and the filters it accepts (observed 2026-10-19); the
  // collector opens it as the signed-in results page (linkedInSignedInSearch).
  search: {
    template: 'https://www.linkedin.com/jobs/search/?keywords={query}&location={location}',
    pagination: 'url_param',
    filters: [
      {param: 'f_WT', label: 'Work mode', values: {1: 'On-site', 2: 'Remote', 3: 'Hybrid'}},
      {
        param: 'f_TPR',
        label: 'Posted',
        values: {r86400: 'Last 24 hours', r604800: 'Last week', r2592000: 'Last month'},
      },
    ],
    notes:
      'Read in the signed-in browser, in relevance order. location is a country name (Germany, Netherlands, Worldwide); a city or region (Berlin, Germany) goes in as its geoId=<LinkedIn geoId> in place of location. 25 cards per page, pages via &start=25,50,…',
  },
};
