#!/usr/bin/env node
/**
 * Protocol schema ↔ TypeScript SDK type drift test (T1135).
 *
 *   node packages/nini-sdk-ts/scripts/types-drift.test.mjs
 *
 * `src/types.ts` is a hand-written mirror of `packages/nini-protocol/schema/*.json`
 * (generated from `models.py`). Every interface carries `[key: string]: unknown`
 * for forward compatibility, which means a *missing* field still compiles — the
 * drift is invisible to `tsc` and to consumers (they get `unknown`).
 *
 * This test reads the committed JSON Schemas and the actual `src/types.ts` AST
 * (the workspace `typescript` parser) and asserts, for every schema model the
 * SDK mirrors:
 *
 *   1. every schema property exists on the SDK interface;
 *   2. every schema-required property is non-optional on the SDK interface
 *      (SDK required set ⊇ schema required set);
 *   3. every schema enum (inline or `$defs`/ref'd) is covered by the SDK union
 *      type for that property / alias;
 *   4. a schema model that appears later without a TS mirror must be either
 *      added or recorded in `UNMIRRORED_SCHEMA_MODELS` below (so the gap is
 *      visible instead of silently untested).
 *
 * It is the TypeScript counterpart of `test_committed_schema_files_are_in_sync`:
 * if `export_schema.py` produces a new field, this test goes red until the SDK
 * type catches up.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ts = require('typescript');

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..', '..');
const schemaDir = path.join(repoRoot, 'packages', 'nini-protocol', 'schema');
const typesFile = path.join(repoRoot, 'packages', 'nini-sdk-ts', 'src', 'types.ts');

/**
 * Schema model name → SDK interface name, where the SDK deliberately uses a
 * different name for the same wire shape.
 */
const SCHEMA_TO_TS = new Map([
  ['Event', 'EventEnvelope'],
  ['SubagentInfo', 'SubagentChild'],
]);

/**
 * Schema models with **no** SDK interface at all (known gaps, not hand-copied
 * mirrors — see the T1135 report for why they are out of scope for this fix).
 * Anything not in this list and not mirrored by an interface is a failure: a new
 * protocol model must not enter the repo without a decision about the SDK.
 */
const UNMIRRORED_SCHEMA_MODELS = new Set([
  // Non-event REST helpers that the SDK deliberately models differently
  // (`Items[]` via generic `Items<T>`, `SessionPage` via `SessionsPage`).
  'AnswerQuestionsInput',
  'Items[FileNode]',
  'Items[Message]',
  'Items[Session]',
  'SessionPage',
]);

function parseSdkTypes() {
  const source = readFileSync(typesFile, 'utf8');
  const sf = ts.createSourceFile(typesFile, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const interfaces = new Map();
  const aliases = new Map();

  for (const stmt of sf.statements) {
    if (ts.isInterfaceDeclaration(stmt)) {
      const extendsNames = [];
      for (const clause of stmt.heritageClauses ?? []) {
        if (clause.token === ts.SyntaxKind.ExtendsKeyword) {
          for (const type of clause.types) extendsNames.push(type.expression.getText(sf));
        }
      }
      const props = new Map();
      for (const member of stmt.members) {
        if (!ts.isPropertySignature(member) || !member.name) continue;
        const key = member.name.getText(sf).replace(/^['"]|['"]$/g, '');
        props.set(key, { optional: Boolean(member.questionToken), type: member.type ?? null });
      }
      interfaces.set(stmt.name.text, { extendsNames, props });
    } else if (ts.isTypeAliasDeclaration(stmt)) {
      aliases.set(stmt.name.text, stmt.type);
    }
  }
  return { sf, interfaces, aliases };
}

const parsed = parseSdkTypes();

/** Flatten an interface's own + inherited properties. */
function allProps(name, seen = new Set()) {
  assert.ok(!seen.has(name), `cyclic extends: ${name}`);
  seen.add(name);
  const iface = parsed.interfaces.get(name);
  const out = new Map();
  for (const parent of iface.extendsNames) {
    assert.ok(parsed.interfaces.has(parent), `${name} extends unknown interface ${parent}`);
    for (const [k, v] of allProps(parent, new Set(seen))) out.set(k, v);
  }
  for (const [k, v] of iface.props) out.set(k, v);
  return out;
}

/** String-literal values a TS type node allows (null/undefined ignored). */
function literalValues(typeNode, seen = new Set()) {
  if (!typeNode) return null;
  if (ts.isParenthesizedTypeNode(typeNode)) return literalValues(typeNode.type, seen);
  if (ts.isLiteralTypeNode(typeNode)) {
    if (ts.isStringLiteral(typeNode.literal)) return new Set([typeNode.literal.text]);
    return new Set(); // null / undefined / numbers are not string enum members
  }
  if (ts.isUnionTypeNode(typeNode)) {
    const values = new Set();
    for (const branch of typeNode.types) {
      const part = literalValues(branch, seen);
      if (part === null) return null;
      for (const v of part) values.add(v);
    }
    return values;
  }
  if (ts.isArrayTypeNode(typeNode)) return literalValues(typeNode.elementType, seen);
  if (ts.isTypeReferenceNode(typeNode)) {
    const name = typeNode.typeName.getText(parsed.sf);
    if (!parsed.aliases.has(name) || seen.has(name)) return null;
    seen.add(name);
    const values = literalValues(parsed.aliases.get(name), seen);
    seen.delete(name);
    return values;
  }
  return null; // `string`, `Record<...>` etc. — not a closed literal union
}

function schemaRef(schema, ref) {
  // "#/$defs/Name"
  const m = /^#\/\$defs\/(.+)$/.exec(ref);
  assert.ok(m, `unsupported $ref ${ref}`);
  assert.ok(schema.$defs && schema.$defs[m[1]], `missing $defs.${m[1]}`);
  return schema.$defs[m[1]];
}

/** Inline / ref'd / array-items enum values for a schema property. */
function schemaEnumValues(prop, schema, seen = new Set()) {
  if (!prop) return null;
  if (prop.$ref) {
    if (seen.has(prop.$ref)) return null;
    seen.add(prop.$ref);
    const target = schemaRef(schema, prop.$ref);
    return schemaEnumValues(target, schema, seen);
  }
  if (Array.isArray(prop.enum)) return new Set(prop.enum);
  if (prop.type === 'array' && prop.items) return schemaEnumValues(prop.items, schema, seen);
  if (Array.isArray(prop.anyOf)) {
    const values = new Set();
    for (const branch of prop.anyOf) {
      if (branch.type === 'null') continue;
      const part = schemaEnumValues(branch, schema, seen);
      if (part === null) return null;
      for (const v of part) values.add(v);
    }
    return values.size ? values : null;
  }
  return null;
}

const index = JSON.parse(readFileSync(path.join(schemaDir, 'index.json'), 'utf8'));

function loadSchema(file) {
  const schema = JSON.parse(readFileSync(path.join(schemaDir, file), 'utf8'));
  // pydantic emits `$ref: "#/$defs/X"` at the root for top-level $defs (FileNode).
  if (typeof schema.$ref === 'string') {
    const resolved = schemaRef(schema, schema.$ref);
    return { schema: { ...resolved, $defs: schema.$defs }, root: resolved };
  }
  return { schema, root: schema };
}

/** The EventType enum values from `models.py` (the protocol source of truth). */
function protocolEventTypes() {
  const modelsFile = path.join(
    repoRoot,
    'packages',
    'nini-protocol',
    'nini_protocol',
    'models.py',
  );
  const source = readFileSync(modelsFile, 'utf8');
  const block = /class EventType\(StrEnum\):([\s\S]*?)(?=\n\nclass )/.exec(source);
  assert.ok(block, 'EventType enum not found in models.py');
  const names = [...block[1].matchAll(/^\s+[A-Z_]+\s*=\s*"([^"]+)"/gm)].map((m) => m[1]);
  assert.ok(names.length >= 30, `expected the full EventType catalogue, got ${names.length}`);
  return names;
}

/** The string literals in the `EVENT_TYPES` const array of `types.ts`. */
function sdkEventTypes() {
  for (const stmt of parsed.sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name) || decl.name.text !== 'EVENT_TYPES') continue;
      let init = decl.initializer;
      while (init && (ts.isAsExpression(init) || ts.isSatisfiesExpression(init))) init = init.expression;
      assert.ok(init && ts.isArrayLiteralExpression(init), 'EVENT_TYPES must be a literal array');
      return init.elements.map((el) => {
        assert.ok(ts.isStringLiteral(el), 'EVENT_TYPES entries must be string literals');
        return el.text;
      });
    }
  }
  assert.fail('EVENT_TYPES not found in src/types.ts');
}

test('EVENT_TYPES matches the protocol EventType catalogue and EventDataMap covers it', () => {
  const protocol = protocolEventTypes();
  const sdk = sdkEventTypes();
  assert.deepEqual([...sdk].sort(), [...protocol].sort(), 'EVENT_TYPES drifted from models.EventType');
  assert.equal(new Set(sdk).size, sdk.length, 'EVENT_TYPES has duplicates');

  const map = parsed.interfaces.get('EventDataMap');
  assert.ok(map, 'EventDataMap interface is missing');
  const missing = [...new Set(protocol)].filter((type) => !map.props.has(type));
  assert.deepEqual(missing, [], `EventDataMap is missing event payloads: ${missing.join(', ')}`);
});

test('every schema model mirrored by an SDK interface has no missing field', () => {
  const failures = [];
  for (const [model, file] of Object.entries(index.models)) {
    const tsName = SCHEMA_TO_TS.get(model) ?? model;
    if (!parsed.interfaces.has(tsName)) continue;
    const { root } = loadSchema(file);
    const properties = root.properties ?? {};
    const props = allProps(tsName);
    const missing = Object.keys(properties).filter((field) => !props.has(field));
    if (missing.length) failures.push(`${model} ↔ ${tsName}: missing ${missing.join(', ')}`);
  }
  assert.deepEqual(failures, [], `SDK types are missing schema fields:\n${failures.join('\n')}`);
});

test('every schema-required field is required on the SDK interface', () => {
  const failures = [];
  for (const [model, file] of Object.entries(index.models)) {
    const tsName = SCHEMA_TO_TS.get(model) ?? model;
    if (!parsed.interfaces.has(tsName)) continue;
    const { root } = loadSchema(file);
    const required = root.required ?? [];
    const props = allProps(tsName);
    const optionalRequired = required.filter((field) => props.get(field)?.optional);
    const absentRequired = required.filter((field) => !props.has(field));
    const bad = [...new Set([...optionalRequired, ...absentRequired])];
    if (bad.length) {
      failures.push(`${model} ↔ ${tsName}: required field optional/absent: ${bad.join(', ')}`);
    }
  }
  assert.deepEqual(failures, [], `SDK required set is not a superset of schema required:\n${failures.join('\n')}`);
});

test('every schema enum is covered by the matching SDK literal union', () => {
  const failures = [];
  const checkedNames = new Set();

  for (const [model, file] of Object.entries(index.models)) {
    const tsName = SCHEMA_TO_TS.get(model) ?? model;
    if (!parsed.interfaces.has(tsName)) continue;
    const { schema, root } = loadSchema(file);
    const props = allProps(tsName);
    const properties = root.properties ?? {};

    for (const [field, prop] of Object.entries(properties)) {
      const expected = schemaEnumValues(prop, schema);
      if (!expected) continue;
      const tsProp = props.get(field);
      if (!tsProp) continue; // missing-field test reports it
      const actual = literalValues(tsProp.type);
      const gap = [...expected].filter((v) => !actual || !actual.has(v));
      if (!actual || gap.length) {
        failures.push(`${model}.${field} (${tsName}): missing enum values ${gap.join(', ') || '(not a literal union)'}`);
      }
      checkedNames.add(`${model}.${field}`);
    }

    // Named enums in $defs (TurnReason, SessionStatus, …) vs same-named TS alias.
    for (const [defName, def] of Object.entries(schema.$defs ?? {})) {
      if (!Array.isArray(def.enum) || !parsed.aliases.has(defName)) continue;
      const actual = literalValues(parsed.aliases.get(defName));
      const gap = def.enum.filter((v) => !actual || !actual.has(v));
      if (!actual || gap.length) {
        failures.push(`$defs.${defName}: missing enum values ${gap.join(', ') || '(not a literal union)'}`);
      }
      checkedNames.add(defName);
    }
  }
  assert.ok(checkedNames.size >= 10, `expected to check enums, only checked: ${[...checkedNames].join(', ')}`);
  assert.deepEqual(failures, [], `SDK enum types are missing schema values:\n${failures.join('\n')}`);
});

test('schema models without an SDK interface are explicitly accounted for', () => {
  const unknown = [];
  for (const model of Object.keys(index.models)) {
    const tsName = SCHEMA_TO_TS.get(model) ?? model;
    if (parsed.interfaces.has(tsName)) continue;
    if (UNMIRRORED_SCHEMA_MODELS.has(model)) continue;
    unknown.push(model);
  }
  assert.deepEqual(
    unknown,
    [],
    `schema models with no SDK mirror (add an interface or record in UNMIRRORED_SCHEMA_MODELS): ${unknown.join(', ')}`,
  );
});
