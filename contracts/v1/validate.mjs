/**
 * Validates values against the contracts with Ajv (JSON Schema 2020-12).
 *
 * Stricter than the schemas read: a property the contract does not name is an error unless the
 * schema sets `additionalProperties`. That is how a new server field is noticed as drift.
 * Clients must still ignore unknown fields. `format` is documentation and is not checked.
 */
import { readFileSync } from 'node:fs';
import Ajv2020 from 'ajv/dist/2020.js';

const read = (name) => JSON.parse(readFileSync(new URL(`./${name}`, import.meta.url), 'utf8'));

export const documents = {
  'rest.json': read('rest.json'),
  'mcp-results.json': read('mcp-results.json'),
  'webhook.json': read('webhook.json'),
};

const BASE = 'https://contracts.invalid/v1/';

const mapValues = (object, map) => Object.fromEntries(Object.entries(object).map(([key, value]) => [key, map(value)]));

/**
 * A copy of `schema` that rejects unnamed properties and has absolute `$ref`s. Objects are closed
 * where they are used, not where they are defined or composed with `allOf`, so that a definition
 * can still be extended.
 */
function close(schema, name, composed) {
  if (typeof schema !== 'object' || schema === null) return schema;
  const used = (child) => close(child, name, false);
  const next = { ...schema };
  if (schema.$ref) next.$ref = new URL(schema.$ref, BASE + name).href;
  if (schema.properties) next.properties = mapValues(schema.properties, used);
  if (schema.items) next.items = used(schema.items);
  if (schema.additionalProperties !== undefined) next.additionalProperties = used(schema.additionalProperties);
  if (schema.anyOf) next.anyOf = schema.anyOf.map(used);
  if (schema.oneOf) next.oneOf = schema.oneOf.map(used);
  if (schema.allOf) next.allOf = schema.allOf.map((branch) => close(branch, name, true));
  const describesObject = schema.$ref || schema.allOf || schema.properties || [schema.type].flat().includes('object');
  if (!composed && describesObject && schema.additionalProperties === undefined) next.unevaluatedProperties = false;
  return next;
}

const ajv = new Ajv2020({ allErrors: true, strictTypes: false, validateFormats: false });
// The containers around the definitions, which are not JSON Schema keywords.
ajv.addVocabulary(['openapi', 'info', 'security', 'paths', 'components', 'tools']);

for (const [name, document] of Object.entries(documents)) {
  const definitions = (schemas) => mapValues(schemas, (schema) => close(schema, name, true));
  ajv.addSchema(
    {
      ...document,
      ...(document.$defs ? { $defs: definitions(document.$defs) } : {}),
      ...(document.components ? { components: { schemas: definitions(document.components.schemas) } } : {}),
    },
    BASE + name,
  );
}

const compiled = new Map();

function validatorFor(schema, name) {
  const key = `${name} ${JSON.stringify(schema)}`;
  let validator = compiled.get(key);
  if (!validator) {
    validator = ajv.compile(close(schema, name, false));
    compiled.set(key, validator);
  }
  return validator;
}

function describe(error, at) {
  const where = at + error.instancePath.replace(/\/(\d+)(?=\/|$)/g, '[$1]').replaceAll('/', '.');
  if (error.keyword === 'unevaluatedProperties') {
    return `${where}: "${error.params.unevaluatedProperty}" is not in the contract`;
  }
  return `${where}: ${error.message}`;
}

/** Returns the mismatches between `value` and `schema`, which belongs to the contract file `name`. */
export function validate(schema, value, name, at = '$') {
  const validator = validatorFor(schema, name);
  return validator(value) ? [] : validator.errors.map((error) => describe(error, at));
}
