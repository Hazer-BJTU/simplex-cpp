import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parse, parseDocument } from 'yaml';
import { expandToolSchemas } from '../src/configurations/tool-schemas.ts';

const lookup = { name: 'lookup', route: 'session/info', description: 'Look up this session.',
    argument_schema: { type: 'object', properties: {}, additionalProperties: false } };

function fixture(t) {
    const root = mkdtempSync(join(tmpdir(), 'simplex-tool-schemas-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const schemas = join(root, 'schemas');
    mkdirSync(schemas);
    const expand = source => {
        const doc = parseDocument('hub_remote_call:\n  tools: ' + source);
        expandToolSchemas(doc, doc.toJS().hub_remote_call.tools, schemas);
        return parse(doc.toString()).hub_remote_call.tools;
    };
    return { root, schemas, expand };
}

test('schema files support nested directories and ordered flow-style lists', t => {
    const { schemas, expand } = fixture(t);
    mkdirSync(join(schemas, 'session'));
    const other = { ...lookup, name: 'other' };
    writeFileSync(join(schemas, 'session', 'lookup.yml'), JSON.stringify([lookup]));
    writeFileSync(join(schemas, 'other.yaml'), JSON.stringify([other]));
    assert.deepEqual(expand('[{schema_file: session/lookup.yml}, {builtin: plan}, {schema_file: other.yaml}]'),
        [lookup, { builtin: 'plan' }, other]);
    assert.deepEqual(expand('[]'), []);
    assert.throws(() => expand('[&ref {schema_file: other.yaml}, *ref]'), /literal schema_file/);
});

test('schema files must be regular files under the installed schemas directory', t => {
    const { root, schemas, expand } = fixture(t);
    const outside = join(root, 'outside');
    mkdirSync(outside);
    const file = join(outside, 'lookup.yaml');
    writeFileSync(file, JSON.stringify([lookup]));
    symlinkSync(outside, join(schemas, 'linked'), 'junction');
    assert.throws(() => expand('[{schema_file: linked/lookup.yaml}]'), /readable bundled YAML/);
    if (process.platform !== 'win32') {
        symlinkSync(file, join(schemas, 'lookup.yaml'));
        assert.throws(() => expand('[{schema_file: lookup.yaml}]'), /readable bundled YAML/);
    }
    mkdirSync(join(schemas, 'directory.yaml'));
    assert.throws(() => expand('[{schema_file: directory.yaml}]'), /readable bundled YAML/);
});

test('schema files reject malformed and recursive declarations without leaking contents', t => {
    const { schemas, expand } = fixture(t);
    for (const text of ['private: [', '[]', '- private', '- builtin: plan', '- schema_file: test.yaml',
        '- &tool ' + JSON.stringify(lookup), '- !!map ' + JSON.stringify(lookup),
        Buffer.from([0xff]), '#'.repeat(1024 * 1024 + 1),
        ...[{ name: 'bad name' }, { route: 'other/../private' }, { description: '' },
            { argument_schema: { type: 'array' } }, { extra: 'private' }].map(patch => JSON.stringify([{ ...lookup, ...patch }]))]) {
        writeFileSync(join(schemas, 'test.yaml'), text);
        assert.throws(() => expand('[{schema_file: test.yaml}]'), error => {
            assert.match(error.message, /hub_remote_call\.tools\[0\]\.schema_file/);
            assert.doesNotMatch(error.message, /private|test\.yaml/);
            return true;
        });
    }
});
