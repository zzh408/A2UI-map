export const surfaceId = 'downtown-walk';
export const catalogId = 'https://localhost/catalogs/downtown/v1';
export const initialQuestion = '帮我看看市中心有哪些适合步行参观的景点';
const bind = (path) => ({ '@path': path });

export function pickPlaces(data, intent) {
  if (!['all', 'museum'].includes(intent)) throw Error('无效筛选');
  return data.features
    .filter((f) => f.properties.kind === 'place')
    .map(({ id, properties, geometry }, i) => ({
      id,
      name: properties.name,
      category: properties.category,
      coordinates: geometry.coordinates,
      number: i + 1,
    }))
    .filter((p) => intent === 'all' || p.category === '博物馆');
}

// A single replacement at "/" keeps marker, list, count and next action atomic.
export function update(data, intent) {
  const places = pickPlaces(data, intent);
  const all = intent === 'all';
  return {
    version: '1.0',
    updateDataModel: {
      surfaceId,
      path: '/',
      value: {
        intent,
        places,
        count: places.length,
        next: all ? 'museum' : 'all',
        label: all ? '只看博物馆' : '显示全部景点',
      },
    },
  };
}

export function initial(data) {
  const components = [
    { id: 'root', component: 'Column', children: ['map', 'tools', 'list'], align: 'stretch' },
    { id: 'map', component: 'PointMap', places: bind('/places') },
    {
      id: 'tools',
      component: 'Row',
      children: ['count', 'filter'],
      align: 'center',
      justify: 'spaceBetween',
    },
    { id: 'count', component: 'PlaceCount', count: bind('/count'), intent: bind('/intent') },
    {
      id: 'filter',
      component: 'Button',
      child: 'label',
      action: {
        event: { name: 'filterPlaces', context: { intent: bind('/next') } },
      },
    },
    { id: 'label', component: 'Text', text: bind('/label'), variant: 'caption' },
    { id: 'list', component: 'List', children: { componentId: 'place', path: '/places' } },
    { id: 'place', component: 'PlaceRow', place: bind('.') },
  ];
  return [
    { version: '1.0', createSurface: { surfaceId, catalogId } },
    { version: '1.0', updateComponents: { surfaceId, components } },
    update(data, 'all'),
  ];
}
