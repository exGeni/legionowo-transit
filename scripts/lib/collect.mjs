// Collects every line from the city site. Used by build-data (to publish) and by
// check (to compare with what was published).
import { createHash } from 'node:crypto';
import { LINES, NotATimetable, clean, fetchPage, linePageUrl, parseApiLink, parseLinePage, pool } from './site.mjs';
import { parseStopPage } from './parse-a.mjs';

const API_DAY_LABELS = {
  DZIEN_ROBOCZY: 'Poniedziałek - Piątek',
  SOBOTA: 'Sobota',
  NIEDZIELA_SWIETO: 'Niedziela i święta',
};

const DAY_SETS = {
  'poniedziałek - piątek': '12345',
  'sobota': '6',
  'poniedziałek - sobota': '123456',
  'niedziela': '7',
  'niedziela i święta': '7',
};

export function daySet(label) {
  const key = label.toLowerCase().replace(/\s*[-–]\s*/g, ' - ').replace(/\s+/g, ' ').trim();
  if (!DAY_SETS[key]) throw new Error(`unknown day label "${label}"`);
  return DAY_SETS[key];
}

export const stopId = (name) =>
  name.toLowerCase().replace(/ - końcowy$/, '')
    // The city writes both "Os." and "Osiedle" for the same post.
    .replace(/\bosiedle\b/g, 'os.').replace(/ł/g, 'l').normalize('NFD')
    .replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

export const fingerprint = (value) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);

/** The page that marks a final stop carries arrival times, not departures. */
export const isArrivalPage = (page) => /przystanek końcowy/i.test(page.headsign ?? '');

/** A page that was fetched but no longer reads as before: the city changed something. */
export class Changed extends Error {}

const read = (url, fn) => {
  try {
    return fn();
  } catch (err) {
    // No timetable at all: the comparison could not be made, nothing is known to differ.
    if (err instanceof NotATimetable) throw new Error(`${url}: ${err.message}`);
    throw new Changed(`${url}: ${err.message}`);
  }
};

const VALID_TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

const readJson = async (url) => {
  const text = await fetchPage(url);
  try {
    return { text, data: JSON.parse(text) };
  } catch (err) {
    throw new Changed(`${url}: invalid JSON (${err.message})`);
  }
};

async function collectApiLine(line, pageUrl, { appUrl, apiBase }, { onPage, publishedStopList, publishedPages } = {}) {
  const lineUrl = `${apiBase}lines/${encodeURIComponent(line.toLowerCase())}`;
  const { data: lineData } = await readJson(lineUrl);
  if (lineData?.line?.toUpperCase() !== line || !Array.isArray(lineData.directions) || !lineData.directions.length) {
    throw new Changed(`${lineUrl}: unexpected line payload`);
  }

  const directions = [];
  const targets = [];
  for (const dir of lineData.directions) {
    if (typeof dir?.id !== 'string' || !dir.id) {
      throw new Changed(`${lineUrl}: direction without an id`);
    }
    const dirUrl = `${apiBase}directions/${encodeURIComponent(dir.id)}`;
    const { data: dirData } = await readJson(dirUrl);
    if (dirData?.id !== dir.id) {
      throw new Changed(`${dirUrl}: payload is for direction "${dirData?.id}", not "${dir.id}"`);
    }
    const headsign = clean(dirData?.name ?? '');
    if (!headsign || !Array.isArray(dirData?.stops) || dirData.stops.length < 2) {
      throw new Changed(`${dirUrl}: unexpected direction payload`);
    }
    const stops = dirData.stops.map((s) => {
      if (!Number.isInteger(s?.seq) || s.seq < 1) {
        throw new Changed(`${dirUrl}: invalid stop sequence "${s?.seq}"`);
      }
      const name = clean(s?.name ?? '');
      if (!name) throw new Changed(`${dirUrl}: stop without a name`);
      const url = s.boarding ? `${appUrl}#${dir.id}/${s.seq}` : null;
      if (url) {
        targets.push({
          url,
          apiUrl: `${apiBase}directions/${encodeURIComponent(dir.id)}/stops/${s.seq}/departures`,
          dirId: dir.id,
          seq: s.seq,
          headsign,
        });
      }
      return { name, url };
    });
    directions.push({ headsign, stops });
  }

  const stopLists = directions.map((d) => ({ headsign: d.headsign, stops: d.stops }));
  if (publishedStopList && fingerprint(stopLists) !== publishedStopList) {
    throw new Changed(`${pageUrl}: list of stops differs`);
  }

  const notices = [];
  const results = await pool(targets, 4, async (target) => {
    let raw;
    try {
      raw = await readJson(target.apiUrl);
    } catch (err) {
      if (err instanceof Changed) throw err;
      notices.push(err);
      return null;
    }
    const dep = raw.data;
    if (dep?.line?.line?.toUpperCase() !== line) {
      throw new Changed(`${target.apiUrl}: payload is for line ${dep?.line?.line}, not ${line}`);
    }
    if (dep?.direction?.id !== target.dirId) {
      throw new Changed(`${target.apiUrl}: payload is for direction "${dep?.direction?.id}", not "${target.dirId}"`);
    }
    if (dep?.stop?.seq !== target.seq) {
      throw new Changed(`${target.apiUrl}: payload is for stop seq ${dep?.stop?.seq}, not ${target.seq}`);
    }
    if (!dep?.departures || typeof dep.departures !== 'object' || Array.isArray(dep.departures)) {
      throw new Changed(`${target.apiUrl}: missing departures object`);
    }
    const days = [];
    for (const [typeId, entries] of Object.entries(dep.departures)) {
      if (!Array.isArray(entries)) {
        throw new Changed(`${target.apiUrl}: malformed departures for "${typeId}"`);
      }
      if (!entries.length) continue;
      const label = API_DAY_LABELS[typeId];
      if (!label) throw new Changed(`${target.apiUrl}: unknown day type "${typeId}"`);
      const times = entries.map((entry) => {
        if (!entry || typeof entry !== 'object') {
          throw new Changed(`${target.apiUrl}: malformed departure entry in "${typeId}"`);
        }
        if (entry.mark) throw new Changed(`${target.apiUrl}: footnote marker "${entry.mark}" at ${entry.time}`);
        if (entry.afterMidnight) throw new Changed(`${target.apiUrl}: after-midnight departure at ${entry.time}`);
        if (typeof entry.time !== 'string' || !VALID_TIME.test(entry.time)) {
          throw new Changed(`${target.apiUrl}: unreadable time "${entry.time}"`);
        }
        return entry.time;
      }).sort();
      days.push({ label, times });
    }
    if (!days.length) throw new Changed(`${target.apiUrl}: no departures`);
    const page = {
      line,
      headsign: target.headsign,
      stopName: clean(dep.stop?.name ?? '') || null,
      validFrom: null,
      fromApi: true,
      days,
    };
    onPage?.(target.url, raw.text, page);
    return [target.url, page];
  });

  const pages = new Map(results.filter(Boolean));
  const prints = { stopList: fingerprint(stopLists), pages: {} };
  for (const [url, page] of pages) {
    prints.pages[url] = fingerprint({ days: page.days, validFrom: page.validFrom, arrivals: isArrivalPage(page) });
  }
  if (notices.length) {
    const differs = Object.entries(prints.pages).find(([url, print]) => publishedPages && publishedPages[url] !== print);
    if (differs) throw new Changed(`${differs[0]}: differs (and ${notices.length} API stop(s) failed)`);
    throw notices[0];
  }
  return { line, directions, pages, prints };
}

export async function collectLine(line, { onPage, publishedStopList, publishedPages } = {}) {
  const pageUrl = linePageUrl(line);
  const lineHtml = await fetchPage(pageUrl);
  const api = parseApiLink(lineHtml);
  if (api) return collectApiLine(line, pageUrl, api, { onPage, publishedStopList, publishedPages });
  const directions = read(pageUrl, () => parseLinePage(lineHtml));
  const stopLists = directions.map((d) => ({ headsign: d.headsign, stops: d.stops }));
  // Seen before any stop page is fetched: a new list is a change even if new pages fail.
  if (publishedStopList && fingerprint(stopLists) !== publishedStopList) {
    throw new Changed(`${pageUrl}: list of stops differs`);
  }
  const urls = [...new Set(directions.flatMap((d) => d.stops.map((s) => s.url)).filter(Boolean))];
  const notices = []; // pages that answered without a timetable; the others are still read
  const results = await pool(urls, 4, async (url) => {
    const html = await fetchPage(url);
    let page;
    try {
      page = read(url, () => parseStopPage(html));
    } catch (err) {
      if (err instanceof Changed) throw err;
      notices.push(err);
      return null;
    }
    if (page.line !== line) throw new Changed(`${url}: page is for line ${page.line}, not ${line}`);
    onPage?.(url, html, page);
    return [url, page];
  });
  const pages = new Map(results.filter(Boolean));
  const prints = { stopList: fingerprint(stopLists), pages: {} };
  for (const [url, page] of pages) {
    prints.pages[url] = fingerprint({ days: page.days, validFrom: page.validFrom, arrivals: isArrivalPage(page) });
  }
  if (notices.length) {
    const differs = Object.entries(prints.pages).find(([url, print]) => publishedPages && publishedPages[url] !== print);
    if (differs) throw new Changed(`${differs[0]}: differs (and ${notices.length} page(s) hold no timetable)`);
    throw notices[0];
  }
  return { line, directions, pages, prints };
}

export async function collectAll(options) {
  const out = [];
  for (const line of LINES) out.push(await collectLine(line, options));
  return out;
}
