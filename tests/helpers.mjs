import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';

// Preserve every sample and the original duration. A slow result must still
// finish its correctness checks and the next turn must still be measured.
export function withinBudget(name, measurement) {
  const value = parseFloat(measurement);
  assert.ok(Number.isFinite(value) && value > 0, '无有效时延数据');
  if (value >= 2000) {
    console.error(name, '超过目标（要求 < 2000 ms）', value, 'ms');
    process.exitCode = 3;
  }
}

// Independent reference: no imports from src/, no use of server-side pickPlaces.
export const data = JSON.parse(readFileSync(new URL('../data/downtown.geojson', import.meta.url)));
const [w, s, e, n] = data.bbox;
const places = data.features.filter((f) => f.geometry.type === 'Point');
assert.ok(places.length >= 8 && places.length <= 12);
assert.equal(new Set(places.map((f) => f.id)).size, places.length);
assert.equal(new Set(places.map((f) => f.geometry.coordinates.join(','))).size, places.length);
export const expected = {
  all: places.map((f, i) => {
    const [x, y] = f.geometry.coordinates;
    assert.ok(f.id && f.properties.category && f.properties.name && x >= w && x <= e && y >= s && y <= n);
    return {
      id: f.id,
      name: f.properties.name,
      category: f.properties.category,
      number: i + 1,
      coordinates: [x, y],
      sx: Math.round((368 * (x - w)) / (e - w)),
      sy: Math.round((188 * (n - y)) / (n - s)),
    };
  }),
};
expected.museum = expected.all.filter((p) => p.category === '博物馆');
assert.ok(expected.museum.length >= 2 && expected.museum.length < places.length);
export async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port + '/';
}
export async function untilPaint(page, kind, after = 0, timeout = 6500) {
  await page.waitForFunction(
    ({ kind, after }) => {
      const root = document.querySelector('main');
      return (
        root?.dataset.mode === kind &&
        Number(root.dataset.revision) > after &&
        root.dataset.revision === root.dataset.measured
      );
    },
    { kind, after },
    { timeout },
  );
}
export const revision = async (page) => Number(await page.locator('main').getAttribute('data-revision'));
export async function check(page, intent, width = 400) {
  const height = width === 400 ? 540 : 640;
  const reference = expected[intent];
  const actual = await page.evaluate(() => {
    const $ = (q) => document.querySelector(q);
    const root = $('main'),
      map = $('.map'),
      btn = $('.a2ui-button'),
      list = $('a2ui-list');
    const bounds = root.getBoundingClientRect();
    function hittable(el) {
      const r = el.getBoundingClientRect();
      return (
        r.left >= bounds.left &&
        r.top >= bounds.top &&
        r.right <= bounds.right + 0.1 &&
        r.bottom <= bounds.bottom + 0.1 &&
        el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))
      );
    }
    return {
      surface: $('.surface').dataset.surface,
      dims: [
        root.offsetWidth,
        root.offsetHeight,
        root.clientWidth,
        root.clientHeight,
        parseFloat(getComputedStyle(root).width),
        parseFloat(getComputedStyle(root).height),
        bounds.width,
        bounds.height,
      ],
      transform: getComputedStyle(root).transform,
      zoom: getComputedStyle(root).zoom,
      overflow: [
        root,
        document.documentElement,
        $('.surface'),
        map,
        list,
        $('.footer'),
        $('.compose'),
        $('.trace'),
      ]
        .filter(Boolean)
        .filter((el) => el.scrollWidth > el.clientWidth)
        .map((el) => el.className || el.nodeName),
      ctrl:
        !!btn &&
        !btn.disabled &&
        hittable(btn) &&
        hittable($('.footer')) &&
        hittable($('select')) &&
        Array.from(document.querySelectorAll('.compose button')).every(hittable),
      intent: $('.count').dataset.intent,
      count: Number($('.count strong').textContent),
      label: btn.textContent.trim(),
      markers: Array.from(document.querySelectorAll('.marker'), (el) => {
        const matrix = el.transform.baseVal.consolidate().matrix;
        return {
          id: el.dataset.id,
          coordinates: el.dataset.coords.split(',').map(Number),
          sx: matrix.e,
          sy: matrix.f,
          name: el.getAttribute('aria-label'),
          number: Number(el.querySelector('text').textContent),
          visible: hittable(el),
        };
      }),
      rows: Array.from(document.querySelectorAll('.place'), (el) => ({
        id: el.dataset.id,
        coordinates: el.dataset.coords.split(',').map(Number),
        name: el.querySelector('span').textContent,
        category: el.querySelector('small').textContent,
        number: Number(el.querySelector('b').textContent),
        height: el.getBoundingClientRect().height,
      })),
      scrollable: list.scrollHeight > list.clientHeight,
      visible: list.clientHeight > 90,
    };
  });
  assert.deepEqual(actual.dims, Array(4).fill([width, height]).flat());
  assert.equal(actual.transform, 'none');
  assert.equal(actual.zoom, '1');
  assert.deepEqual(actual.overflow, []);
  assert.ok(actual.ctrl);
  assert.ok(actual.visible);
  assert.equal(actual.surface, 'downtown-walk');
  assert.equal(actual.intent, intent);
  assert.equal(actual.count, reference.length);
  assert.equal(actual.label, intent === 'all' ? '只看博物馆' : '显示全部景点');
  assert.deepEqual(
    actual.markers,
    reference.map(({ category, ...p }) => ({ ...p, visible: true })),
  );
  assert.ok(actual.rows.every((r) => r.height > 0));
  assert.deepEqual(
    actual.rows.map(({ height, ...r }) => r),
    reference.map(({ sx, sy, ...p }) => p),
  );
  if (intent === 'all') assert.ok(actual.scrollable);
  return {
    size: [width, height],
    intent,
    count: actual.count,
    ids: actual.markers.map((m) => m.id),
    overflow: actual.overflow,
  };
}
export async function filter(page) {
  const before = await revision(page);
  await page.locator('button.a2ui-button').click();
  await untilPaint(page, 'filter', before);
}
export async function getTrace(page) {
  await page.locator('.footer').click();
  const result = await page.locator('.trace').evaluate((el) => ({
    messages: [...el.querySelectorAll('pre')].map((pre) => JSON.parse(pre.textContent)).reverse(),
    times: Object.fromEntries(
      [...el.querySelectorAll('[data-time]')].map((b) => [b.dataset.time, b.textContent]),
    ),
    detail: [...el.querySelectorAll('p')].map((p) => p.textContent),
  }));
  await page.locator('.footer').click();
  return result;
}
