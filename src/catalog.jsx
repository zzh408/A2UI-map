import React, { createContext, useContext } from 'react';
import { Catalog } from '@a2ui/web_core/v1_0';
import { basicCatalog } from '@a2ui/web_core/catalogs/basic/v1';
import { createComponentImplementation } from '@a2ui/react';
import doc from '../data/catalog.json';
import geo from '../data/downtown.geojson';

export const Selection = createContext(null);

const artwork = {
  wave: <path d="M3 10v4m4-8v12m5-15v18m5-14v10m4-7v4" strokeWidth="2.3" />,
  map: (
    <>
      <path d="m3 5 6-2 6 2 6-2v16l-6 2-6-2-6 2zM9 3v16m6-14v16" />
    </>
  ),
  down: <path d="m6 9 6 6 6-6" />,
  wire: <path d="m7 7-5 5 5 5m10-10 5 5-5 5M14 4l-4 16" />,
  send: <path d="M12 20V4m-7 7 7-7 7 7" />,
  target: (
    <>
      <circle cx="12" cy="12" r="7.5" />
      <path d="M12 1v4m0 14v4M1 12h4m14 0h4" />
      <circle cx="12" cy="12" r="2.5" fill="currentColor" stroke="none" />
    </>
  ),
  mic: (
    <>
      <rect x="9" y="2" width="6" height="13" rx="3" />
      <path d="M5 10v2a7 7 0 0 0 14 0v-2m-7 9v3" />
    </>
  ),
  stop: <rect x="5" y="5" width="14" height="14" rx="3" fill="currentColor" />,
  chat: (
    <path d="M21 11.5C21 16 17 20 12 20c-1.5 0-3-.3-4.3-.9L3 21l1.3-4.8A8 8 0 0 1 3 11.5C3 6.8 7 3 12 3s9 3.8 9 8.5ZM8 10h8m-8 4h5" />
  ),
  close: <path d="m6 6 12 12M6 18 18 6" />,
  clock: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 6v6l4 2" />
    </>
  ),
};
export function Icon({ name, size = 16 }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      stroke="currentColor"
      fill="none"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {artwork[name]}
    </svg>
  );
}

const [west, south, east, north] = geo.bbox;
export function project([lon, lat]) {
  return [
    Math.round(((lon - west) * 368) / (east - west)),
    Math.round(((north - lat) * 188) / (north - south)),
  ];
}
const layers = {};
for (const { properties: p, geometry: g } of geo.features) {
  if (p.kind === 'place') continue;
  const ps = (g.type === 'Polygon' ? g.coordinates[0] : g.coordinates).map(project);
  (layers[p.kind] ??= []).push({ ...p, ps, d: 'M' + ps.join('L') + (g.type === 'Polygon' ? 'Z' : '') });
}
const paths = (kind, stroke, width, fill = 'none', dash) =>
  layers[kind].map(({ d }, i) => (
    <path key={kind + i} d={d} stroke={stroke} strokeWidth={width} fill={fill} strokeDasharray={dash} />
  ));
const basemap = (
  <g strokeLinecap="round" strokeLinejoin="round">
    <defs>
      <pattern
        id="buildings"
        width="46"
        height="30"
        patternUnits="userSpaceOnUse"
        patternTransform="rotate(-9)"
      >
        <rect width="46" height="30" fill="#f2efe7" />
        {[
          [1, 2, 11, 9],
          [15, 2, 20, 6],
          [38, 2, 7, 17],
          [2, 14, 15, 13],
          [21, 11, 13, 7],
          [21, 21, 22, 6],
        ].map(([x, y, w, h]) => (
          <rect key={x + ',' + y} x={x} y={y} width={w} height={h} rx="1.6" fill="#e5e2d9" />
        ))}
      </pattern>
      <pattern id="trees" width="37" height="29" patternUnits="userSpaceOnUse">
        <rect width="37" height="29" fill="#c5e5bb" />
        <path d="M-3 26 22 14 39 4" stroke="#dceecd" strokeWidth="2.2" />
        <g fill="#a8d7a3">
          <circle cx="8" cy="9" r="3.5" />
          <circle cx="12" cy="13" r="2.7" />
          <circle cx="31" cy="19" r="3" />
        </g>
      </pattern>
    </defs>
    {paths('block', '#fefdfa', 3, 'url(#buildings)')}
    {paths('lane', 'white', 3.1)}
    {paths('park', '#fff', 3, 'url(#trees)')}
    {paths('street', '#dad6cb', 8)}
    {paths('street', '#fffefa', 6.3)}
    {paths('river', '#bfdbb4', 29)}
    {paths('river', '#fdf9e9', 23)}
    {paths('river', '#92d5ea', 19)}
    {paths('river', '#bce8f4', 1.1, 'none', '8 10')}
    {paths('bridge', '#bdbbb1', 10)}
    {paths('bridge', '#fffdf3', 7.5)}
    {paths('walk', '#fff8e6', 3.7)}
    {paths('walk', '#d18641', 1.75, 'none', '2.1 3.3')}
    {layers.label.map(({ ps: [[x, y]], angle, name }) => (
      <text
        key={name}
        transform={`translate(${x} ${y}) rotate(${angle})`}
        textAnchor="middle"
        fontSize="8.6"
        fontWeight="600"
        fill="#687971"
        stroke="#fff"
        strokeWidth="2.4"
        paintOrder="stroke"
      >
        {name}
      </text>
    ))}
  </g>
);

function PointMap({ props: { places = [] } }) {
  const { selected, choose } = useContext(Selection);
  return (
    <div className="map">
      <svg className="drawing" viewBox="0 0 368 188" aria-label="市中心景点分布" role="group">
        {basemap}
        {places.map((p) => {
          const [x, y] = project(p.coordinates);
          const active = selected === p.id;
          const pick = () => choose(p.id, true);
          return (
            <g
              key={p.id}
              role="button"
              aria-label={p.name}
              aria-pressed={active}
              tabIndex={0}
              className={'marker ' + (p.category === '博物馆' ? 'museum' : '')}
              data-id={p.id}
              data-coords={p.coordinates.join(',')}
              transform={`translate(${x} ${y})`}
              onClick={pick}
              onKeyDown={(e) => {
                if (['Enter', ' '].includes(e.key)) {
                  e.preventDefault();
                  pick();
                }
              }}
            >
              <title>{p.name}</title>
              {active && <circle r="17" cy="-9" fill="#fff" stroke="#ffac27" strokeWidth="3" />}
              <path
                d="M0 0C-2 -3 -11 -9 -11 -15a11 11 0 0 1 22 0C11 -9 2 -3 0 0Z"
                fill="currentColor"
                stroke="white"
                strokeWidth="1.8"
              />
              <text y="-11.2" fill="white" fontWeight="750" fontSize="11.8" textAnchor="middle">
                {p.number}
              </text>
            </g>
          );
        })}
      </svg>
      <div className="compass">
        N
        <svg viewBox="0 0 18 18" width="15" height="15">
          <path d="M9 1 2 17l7-4z" fill="#283845" />
          <path d="M9 1 16 17l-7-4z" fill="#96a2ab" />
        </svg>
      </div>
      <span className="synthetic">示意地图 · 合成数据</span>
    </div>
  );
}
function PlaceCount({ props: { count, intent } }) {
  return (
    <div className="count" data-intent={intent} aria-live="polite">
      景点列表 <strong>{count}</strong> 处
    </div>
  );
}
function PlaceRow({ props: { place: p } }) {
  const { selected, choose } = useContext(Selection);
  if (!p?.id) return null;
  return (
    <button
      className={'place ' + (p.category === '博物馆' ? 'museum' : '')}
      data-id={p.id}
      data-coords={p.coordinates.join(',')}
      aria-pressed={selected === p.id}
      onClick={() => choose(p.id, false)}
    >
      <b>{p.number}</b>
      <span>{p.name}</span>
      <small>{p.category}</small>
      <Icon name="target" size={15} />
    </button>
  );
}

export function createMapCatalog() {
  const custom = { PointMap, PlaceCount, PlaceRow };
  const catalog = Catalog.fromJson(doc);
  if (catalog.components.size !== Object.keys(doc.components).length) throw Error('组件目录不完整');
  return catalog.withEntries(
    [...catalog.components].map(
      ([name, api]) =>
        basicCatalog.components.get(name) ?? createComponentImplementation(api, custom[name]),
    ),
    [basicCatalog.functions.get('formatString')],
  );
}
