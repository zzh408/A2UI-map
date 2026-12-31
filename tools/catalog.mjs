// Generate the same source catalog for the React binder and external
// JSON Schema validators. Component 'id' belongs to the v1.0 envelope.
import { basicCatalog } from '@a2ui/web_core/catalogs/basic/v1';
import { catalogId } from '../src/protocol.mjs';
const ref = (name) => ({ $ref: 'https://a2ui.org/specification/v1_0/common_types.json#/$defs/' + name });
function schema(name, props) {
  return {
    type: 'object',
    properties: { component: { const: name }, ...props },
    required: ['component', ...Object.keys(props)],
  };
}
export function catalogDocument() {
  const basic = basicCatalog.toJson();
  const doc = {
    $schema: basic.$schema,
    $id: catalogId,
    catalogId,
    protocolVersion: '1.0',
    title: '市中心漫步',
    $defs: { Weight: basic.$defs.Weight, anyFunction: { oneOf: [{ $ref: '#/functions/formatString' }] } },
    functions: { formatString: basic.functions.formatString },
    components: {
      ...Object.fromEntries(
        ['Column', 'Row', 'Button', 'Text', 'List'].map((k) => [k, basic.components[k]]),
      ),
      PointMap: schema('PointMap', { places: ref('DynamicValue') }),
      PlaceRow: schema('PlaceRow', { place: ref('DynamicValue') }),
      PlaceCount: schema('PlaceCount', { count: ref('DynamicNumber'), intent: ref('DynamicString') }),
    },
  };
  doc.$defs.anyComponent = {
    oneOf: Object.keys(doc.components).map((name) => ({ $ref: '#/components/' + name })),
  };
  return JSON.parse(
    JSON.stringify(doc).replaceAll(
      '"common_types.json#',
      '"https://a2ui.org/specification/v1_0/common_types.json#',
    ),
  );
}
