const assert = require('node:assert/strict');
function resolve(api, value) {
  if (!value.$ref) return value;
  assert.match(value.$ref, /^#\//, 'references must remain local');
  const target = value.$ref.slice(2).split('/').reduce((node, key) => {
    assert.ok(node && Object.hasOwn(node, key), `unresolved reference: ${value.$ref}`);
    return node[key];
  }, api);
  return resolve(api, target);
}

const schemaKeywords = new Set([
  '$ref', 'type', 'description', 'nullable', 'enum', 'properties', 'required',
  'additionalProperties', 'items', 'minItems', 'maxItems', 'uniqueItems',
  'minimum', 'maximum', 'minLength', 'maxLength', 'minProperties',
  'pattern', 'format', 'default',
]);

function validate(api, schema, value, location = '$') {
  schema = resolve(api, schema);
  for (const key of Object.keys(schema)) {
    assert.ok(schemaKeywords.has(key), `${location}: unsupported schema keyword ${key}`);
  }
  if (value === null) {
    assert.equal(schema.nullable, true, `${location}: null is not permitted`);
    if (schema.enum) assert.ok(schema.enum.includes(null), `${location}: null not in enum`);
    return;
  }
  const type = Array.isArray(value) ? 'array' : typeof value;
  assert.ok(schema.type === type || (schema.type === 'integer' && Number.isInteger(value)),
    `${location}: expected ${schema.type}, got ${type}`);
  if (schema.enum) assert.ok(schema.enum.includes(value), `${location}: unexpected enum value ${value}`);
  if (schema.type === 'object') {
    for (const key of schema.required || []) assert.ok(Object.hasOwn(value, key), `${location}: missing ${key}`);
    if (schema.minProperties !== undefined) assert.ok(Object.keys(value).length >= schema.minProperties, `${location}: too few properties`);
    for (const [key, entry] of Object.entries(value)) {
      if (schema.properties?.[key]) validate(api, schema.properties[key], entry, `${location}.${key}`);
      else assert.notEqual(schema.additionalProperties, false, `${location}: unexpected property ${key}`);
    }
  }
  if (schema.type === 'array') {
    if (schema.minItems !== undefined) assert.ok(value.length >= schema.minItems, `${location}: too few items`);
    if (schema.maxItems !== undefined) assert.ok(value.length <= schema.maxItems, `${location}: too many items`);
    if (schema.uniqueItems) assert.equal(new Set(value.map(x => JSON.stringify(x))).size, value.length, `${location}: duplicate items`);
    value.forEach((entry, index) => validate(api, schema.items, entry, `${location}[${index}]`));
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined) assert.ok(value.length >= schema.minLength, `${location}: string too short`);
    if (schema.maxLength !== undefined) assert.ok(value.length <= schema.maxLength, `${location}: string too long`);
    if (schema.pattern) assert.match(value, new RegExp(schema.pattern), `${location}: pattern mismatch`);
    if (schema.format === 'date-time') assert.ok(!Number.isNaN(Date.parse(value)), `${location}: invalid timestamp`);
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined) assert.ok(value >= schema.minimum, `${location}: below minimum`);
    if (schema.maximum !== undefined) assert.ok(value <= schema.maximum, `${location}: above maximum`);
  }
}

module.exports = { resolve, validate, schemaKeywords };
