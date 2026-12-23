import { afterEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error plain JavaScript module
import { Changed, collectLine } from '../scripts/lib/collect.mjs';
// @ts-expect-error plain JavaScript module
import { place } from '../scripts/lib/place.mjs';
// @ts-expect-error plain JavaScript module
import { missingHolidays, publicHolidays, undated } from '../scripts/lib/renewal.mjs';
import { matches, type Platform } from '../src/platforms';
import { upcoming, warsawInstant } from '../src/schedule';
import type { Timetable } from '../src/types';

const serve = (pages: Record<string, string>) =>
  vi.stubGlobal('fetch', async (url: string) => {
    const body = pages[new URL(url).pathname];
    return { ok: body !== undefined, status: body === undefined ? 404 : 200, text: async () => body ?? '' };
  });

afterEach(() => vi.unstubAllGlobals());

const list = (heading: string) => `<div class="rozklady"><div><p><strong>${heading}</strong></p>
  <ul><li><a href="/d1-a">A 01</a></li><li>Z 01</li></ul></div>`;

describe('a city page that is not a timetable', () => {
  const failure = async () => collectLine('D1').then(() => null, (error: Error) => error);

  it('counts as "could not compare", not as a change', async () => {
    const maintenance = '<html><body><h1>Przerwa techniczna</h1></body></html>';
    serve({ '/dkm-legionowo-d1': maintenance });
    const linePage = await failure();
    expect(linePage?.message).toContain('no stop lists found');
    expect(linePage).not.toBeInstanceOf(Changed);
    serve({ '/dkm-legionowo-d1': `${list('Centrum')}</div>`, '/d1-a': maintenance });
    const stopPage = await failure();
    expect(stopPage?.message).toContain('no timetable block');
    expect(stopPage).not.toBeInstanceOf(Changed);
  });

  it('still reports a change on the other pages when one page holds no timetable', async () => {
    const page = (minutes: string) => `<div class="breadcrumb-1">Przystanek: A 01</div><div class="rozklad1"><p>kierunek: <strong>Centrum</strong> Linia <strong>D1</strong></p>
      <table><tr><td>Sobota</td></tr><tr><td>godz.</td><td>min.</td></tr><tr><td>6</td><td>${minutes}</td></tr></table></div>`;
    const two = '<div class="rozklady"><div><p><strong>Centrum</strong></p><ul><li><a href="/d1-a">A 01</a></li><li><a href="/d1-b">B 01</a></li></ul></div></div>';
    serve({ '/dkm-legionowo-d1': two, '/d1-a': page('30'), '/d1-b': page('40') });
    const published = (await collectLine('D1')).prints;
    const run = () => collectLine('D1', { publishedPages: published.pages }).then(() => null, (error: Error) => error);

    serve({ '/dkm-legionowo-d1': two, '/d1-a': page('30'), '/d1-b': '<h1>Przerwa</h1>' });
    expect(await run()).not.toBeInstanceOf(Changed);
    serve({ '/dkm-legionowo-d1': two, '/d1-a': page('31'), '/d1-b': '<h1>Przerwa</h1>' });
    expect(await run()).toBeInstanceOf(Changed);
  });

  it('never drops a direction whose heading cannot be read', async () => {
    const both = `${list('Centrum')}<div><p></p><ul><li>Z 01</li><li>A 01</li></ul></div></div>`;
    serve({ '/dkm-legionowo-d1': both });
    const error = await failure();
    expect(error).toBeInstanceOf(Changed);
    expect(error?.message).toContain('without a readable direction');
  });

  it('reads a line migrated to the city transport API and detects changes', { timeout: 20_000 }, async () => {
    const lineHtml = `<div class="rozklad-linii" data-linia="D3">
      <p><a href="https://aplikacja.legionowo.pl/airly/rozklady#d3-os-bukowiec">Rozkład jazdy linii D3</a></p>
    </div>`;
    const apiPages = (minute: string) => ({
      '/dkm-legionowo-d3': lineHtml,
      '/airly/api/transport/lines/d3': JSON.stringify({
        id: 'd3', line: 'D3', directions: [{ id: 'd3-os-bukowiec', name: 'Os. Bukowiec' }],
      }),
      '/airly/api/transport/directions/d3-os-bukowiec': JSON.stringify({
        id: 'd3-os-bukowiec', name: 'Os. Bukowiec',
        stops: [
          { seq: 1, name: 'Os. Młodych 01', boarding: true },
          { seq: 2, name: 'Os. Bukowiec 01', boarding: false },
        ],
      }),
      '/airly/api/transport/directions/d3-os-bukowiec/stops/1/departures': JSON.stringify({
        line: { id: 'd3', line: 'D3' },
        direction: { id: 'd3-os-bukowiec', name: 'Os. Bukowiec' },
        stop: { seq: 1, name: 'Os. Młodych 01' },
        departures: {
          DZIEN_ROBOCZY: [{ time: `05:${minute}`, afterMidnight: false, mark: null }],
          SOBOTA: [],
          NIEDZIELA_SWIETO: [],
        },
      }),
    });
    serve(apiPages('10'));
    const seen: string[] = [];
    const collected = await collectLine('D3', { onPage: (url: string) => seen.push(url) });
    expect(collected.directions).toEqual([{
      headsign: 'Os. Bukowiec',
      stops: [
        { name: 'Os. Młodych 01', url: 'https://aplikacja.legionowo.pl/airly/rozklady#d3-os-bukowiec/1' },
        { name: 'Os. Bukowiec 01', url: null },
      ],
    }]);
    const stopUrl = 'https://aplikacja.legionowo.pl/airly/rozklady#d3-os-bukowiec/1';
    expect(seen).toEqual([stopUrl]);
    expect(collected.pages.get(stopUrl)).toEqual({
      line: 'D3', headsign: 'Os. Bukowiec', stopName: 'Os. Młodych 01',
      validFrom: null, fromApi: true,
      days: [{ label: 'Poniedziałek - Piątek', times: ['05:10'] }],
    });

    // When the API departs at a new minute, fingerprints differ.
    serve(apiPages('20'));
    const updated = await collectLine('D3', { publishedStopList: collected.prints.stopList });
    expect(updated.prints.pages[stopUrl]).not.toBe(collected.prints.pages[stopUrl]);

    // Rejects impossible times, invalid stop seq, mismatched direction/stop, and malformed departures.
    const expectChanged = async (overrides: Record<string, string>) => {
      serve({ ...apiPages('10'), ...overrides });
      const err = await collectLine('D3').then(() => null, (e: Error) => e);
      expect(err).toBeInstanceOf(Changed);
    };
    await expectChanged({
      '/airly/api/transport/directions/d3-os-bukowiec/stops/1/departures': JSON.stringify({
        line: { id: 'd3', line: 'D3' }, direction: { id: 'd3-os-bukowiec' }, stop: { seq: 1, name: 'Os. Młodych 01' },
        departures: { DZIEN_ROBOCZY: [{ time: '24:00', afterMidnight: false, mark: null }] },
      }),
    });
    await expectChanged({
      '/airly/api/transport/directions/d3-os-bukowiec/stops/1/departures': JSON.stringify({
        line: { id: 'd3', line: 'D3' }, direction: { id: 'd3-os-bukowiec' }, stop: { seq: 1, name: 'Os. Młodych 01' },
        departures: { DZIEN_ROBOCZY: [{ time: '12:60', afterMidnight: false, mark: null }] },
      }),
    });
    await expectChanged({
      '/airly/api/transport/directions/d3-os-bukowiec': JSON.stringify({
        id: 'd3-os-bukowiec', name: 'Os. Bukowiec',
        stops: [{ seq: 0, name: 'Os. Młodych 01', boarding: true }, { seq: 2, name: 'Os. Bukowiec 01', boarding: false }],
      }),
    });
    await expectChanged({
      '/airly/api/transport/directions/d3-os-bukowiec/stops/1/departures': JSON.stringify({
        line: { id: 'd3', line: 'D3' }, direction: { id: 'd3-os-mlodych' }, stop: { seq: 1, name: 'Os. Młodych 01' },
        departures: { DZIEN_ROBOCZY: [{ time: '05:10', afterMidnight: false, mark: null }] },
      }),
    });
    await expectChanged({
      '/airly/api/transport/directions/d3-os-bukowiec/stops/1/departures': JSON.stringify({
        line: { id: 'd3', line: 'D3' }, direction: { id: 'd3-os-bukowiec' }, stop: { seq: 9, name: 'Os. Młodych 01' },
        departures: { DZIEN_ROBOCZY: [{ time: '05:10', afterMidnight: false, mark: null }] },
      }),
    });
    await expectChanged({
      '/airly/api/transport/directions/d3-os-bukowiec/stops/1/departures': JSON.stringify({
        line: { id: 'd3', line: 'D3' }, direction: { id: 'd3-os-bukowiec' }, stop: { seq: 1, name: 'Os. Młodych 01' },
        departures: { DZIEN_ROBOCZY: 'invalid' },
      }),
    });

    // When one API stop fails transiently while another differs from publishedPages, report Changed.
    const twoStopDir = JSON.stringify({
      id: 'd3-os-bukowiec', name: 'Os. Bukowiec',
      stops: [
        { seq: 1, name: 'Os. Młodych 01', boarding: true },
        { seq: 2, name: 'Orzechowa 01', boarding: true },
        { seq: 3, name: 'Os. Bukowiec 01', boarding: false },
      ],
    });
    const stop2Dep = JSON.stringify({
      line: { id: 'd3', line: 'D3' }, direction: { id: 'd3-os-bukowiec' }, stop: { seq: 2, name: 'Orzechowa 01' },
      departures: { DZIEN_ROBOCZY: [{ time: '05:11', afterMidnight: false, mark: null }] },
    });
    serve({
      ...apiPages('10'),
      '/airly/api/transport/directions/d3-os-bukowiec': twoStopDir,
      '/airly/api/transport/directions/d3-os-bukowiec/stops/2/departures': stop2Dep,
    });
    const pubTwo = (await collectLine('D3')).prints;
    // Stop 2 fails (404), stop 1 changed to 05:25 -> must report Changed via publishedPages.
    serve({
      ...apiPages('25'),
      '/airly/api/transport/directions/d3-os-bukowiec': twoStopDir,
    });
    const partialChange = await collectLine('D3', { publishedPages: pubTwo.pages }).then(() => null, (e: Error) => e);
    expect(partialChange).toBeInstanceOf(Changed);
  });
});

describe('search', () => {
  it('finds "Os." and "Osiedle" while either is still being typed', () => {
    const stop = (name: string) => ({ name, services: [] }) as unknown as Platform;
    for (const name of ['Os. Młodych 01', 'Osiedle Młodych 01']) {
      for (const typed of ['os', 'os.', 'osied', 'osiedle', 'osiedle mł', 'os. mlodych', 'młodych']) {
        expect(matches(stop(name), typed), `${typed} / ${name}`).toBe(true);
      }
    }
  });
});

describe('renewing the timetable', () => {
  it('knows the public holidays, moving ones included', () => {
    expect(publicHolidays(2027)).toEqual(expect.arrayContaining(['2027-03-28', '2027-03-29', '2027-05-16', '2027-05-27', '2027-12-24']));
  });

  it('asks for every holiday up to the validity date, and only those', () => {
    const calendar = { validUntil: '2027-01-06', unconfirmed: ['2026-12-24', '2026-12-25', '2026-12-26'] };
    expect(missingHolidays(calendar, '2026-11-27')).toEqual(['2026-12-31', '2027-01-01', '2027-01-06']);
  });

  it('names pages with departures but no readable validity date', () => {
    const pages = new Map([['a', { validFrom: null, headsign: 'Centrum' }], ['b', { validFrom: '2026-01-02' }],
      ['c', { validFrom: null, headsign: 'Przystanek końcowy' }],
      ['d', { validFrom: null, fromApi: true, headsign: 'Os. Bukowiec' }]]);
    expect(undated(pages)).toEqual(['a: no validity date']);
  });

  it('promises nothing past the validity date', () => {
    const table = {
      validUntil: '2026-11-27',
      lines: [{ id: 'D1', directions: [{ headsign: 'Centrum', stops: [{ stop: 'a', days: { '1234567': ['08:00'] } }] }] }],
    } as unknown as Timetable;
    const found = upcoming(table, 'a', warsawInstant('2026-11-27', '07:00'));
    expect(found.departures.map((d) => d.date)).toEqual(['2026-11-27']);
    expect(found.unconfirmed).toBe('2026-11-28');
    // A list that has expired as a whole is still shown, with the screen's own warning.
    expect(upcoming(table, 'a', warsawInstant('2026-11-29', '07:00')).departures.length).toBeGreaterThan(0);
  });
});

describe('placing stops on the map', () => {
  const table = {
    stops: { t: { name: 'Osiedle Młodych 01' }, n: { name: 'Orzechowa 01' }, d: { name: 'Dębowa 01' }, x: { name: 'Nigdzie 01' } },
    lines: [{ id: 'D2', directions: [{ stops: [{ stop: 't' }, { stop: 'n' }, { stop: 'd' }, { stop: 'x' }] }] }],
  };
  const node = (name: string, lat: number, platform = true) => ({ name, lat, lon: 20.9, platform });

  it('takes the post from the line route, prefers the kerb, and refuses two places of one name', () => {
    const { geo, unverified } = place(table, {
      nodes: [node('Orzechowa 01', 52.4), node('Dębowa 01', 52.401), node('Dębowa 01', 52.41)],
      members: { D2: { 1: node('Os. Młodych 01', 52.4001, false), 2: node('Os. Młodych 01', 52.4002) } },
    });
    expect(geo.t).toEqual([52.4002, 20.9]);
    expect(geo.n).toEqual([52.4, 20.9]);
    expect(unverified.x).toContain('no OpenStreetMap stop');
    expect(geo.d).toBeDefined();
  });

  it('does not choose between two places on one route', () => {
    const { geo, unverified } = place(table, {
      nodes: [],
      members: { D2: { 1: node('Dębowa 01', 52.4), 2: node('Dębowa 01', 52.45) } },
    });
    expect(geo.d).toBeUndefined();
    expect(unverified.d).toContain('two places');
  });
});

describe('placing stops that are on no mapped route', () => {
  // Added by /gstack-ship test coverage audit.
  // Value: protects=an unmapped stop gets the nearest same-named point, none beyond 2 km, except Metro Młociny 25;
  //   fails_when=a farther namesake wins, the distance limit goes, or the metro exception is lost;
  //   why_new=the test above never exceeds the limit or checks which namesake wins; seam=none;
  //   no_claim=real OpenStreetMap data (hand-made nodes).
  it('takes the nearest namesake, refuses a far one, and keeps the metro terminus', () => {
    const node = (name: string, lat: number) => ({ name, lat, lon: 20.9, platform: true });
    const { geo, unverified } = place({
      stops: { a: { name: 'Orzechowa 01' }, b: { name: 'Dębowa 01' }, f: { name: 'Daleka 01' }, m: { name: 'Metro Młociny 25' } },
      lines: [{ id: 'D5E', directions: [{ stops: [{ stop: 'a' }, { stop: 'b' }, { stop: 'f' }, { stop: 'm' }] }] }],
    }, {
      nodes: [node('Orzechowa 01', 52.4), node('Dębowa 01', 52.41), node('Dębowa 01', 52.401),
        node('Daleka 01', 52.44), node('Metro Młociny 25', 52.29)],
    });
    expect(geo).toEqual({ a: [52.4, 20.9], b: [52.401, 20.9], m: [52.29, 20.9] });
    expect(Object.keys(unverified)).toEqual(['f']);
  });
});
