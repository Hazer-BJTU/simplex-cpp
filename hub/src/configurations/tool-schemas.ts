/** Hub-only imports from the installed schemas directory. Workers receive
 * ordinary inline declarations and never need access to the Hub filesystem. */
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isAlias, isMap, isScalar, isSeq, parseDocument, visit } from 'yaml';
import type { Document, YAMLMap } from 'yaml';
import { ConfigError } from '../config.ts';

function readDeclarations(root: string, file: string, source: string): YAMLMap[] {
    const parts = file.split('/');
    if (!/\.ya?ml$/.test(file) || parts.some(part => !/^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(part))) {
        throw new ConfigError(source + ' must be a relative YAML path under the Hub schemas directory');
    }
    let doc;
    try {
        let path = root;
        for (const part of parts) {
            // lstat also rejects directory symlinks and Windows junctions.
            if (!lstatSync(path).isDirectory()) throw new Error();
            path = join(path, part);
        }
        const stat = lstatSync(path);
        if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error();
        const text = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path));
        doc = parseDocument(text, { intAsBigInt: true });
    } catch {
        throw new ConfigError(source + ' must select a readable bundled YAML file of at most 1 MiB');
    }
    if (doc.errors.length || doc.warnings.length || !isSeq(doc.contents) || !doc.contents.items.length) {
        throw new ConfigError(source + ' must contain a nonempty YAML list of tool declarations');
    }
    // Imported nodes join a different YAML document. Keep their references
    // local by refusing anchors and aliases, including ones inside schemas.
    visit(doc, {
        Node(_, node) {
            if (isAlias(node) || node.anchor || node.tag) {
                throw new ConfigError(source + ' cannot contain YAML anchors, aliases or tags');
            }
            // Keep installation instructions out of the worker snapshot.
            delete node.commentBefore;
            delete node.comment;
        },
    });
    return doc.contents.items.map((entry, index) => {
        const at = source + '[' + index + ']';
        if (!isMap(entry) || entry.items.length !== 4 || !entry.has('name') || !entry.has('description')
            || !entry.has('route') || !entry.has('argument_schema')) {
            throw new ConfigError(at + ' requires only name, description, route and argument_schema');
        }
        const name: unknown = entry.get('name');
        const description: unknown = entry.get('description');
        const route: unknown = entry.get('route');
        if (typeof name !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(name)
            || typeof description !== 'string' || !description.trim()
            || typeof route !== 'string' || route.length > 256 || !/^[a-z][a-z0-9_-]*(\/[a-z][a-z0-9_-]*)*$/.test(route)
            || entry.getIn(['argument_schema', 'type']) !== 'object') {
            throw new ConfigError(at + ' has an invalid tool name, description, route or object argument schema');
        }
        return entry;
    });
}

/** Use the bounded JS projection to see aliases, but splice the YAML nodes
 * themselves to preserve comments and scalar styles outside each reference. */
export function expandToolSchemas(doc: Document, tools: unknown, root: string): boolean {
    if (tools === undefined) return false;
    if (!Array.isArray(tools)) throw new ConfigError('hub_remote_call.tools must be a list');
    if (!tools.some(entry => entry && Object.hasOwn(entry, 'schema_file'))) return false;
    const list = doc.getIn(['hub_remote_call', 'tools'], true);
    if (!isSeq(list)) throw new ConfigError('hub_remote_call.tools must be a literal list when using schema_file');
    const names = new Set<string>();
    const expanded: unknown[] = [];
    function add(entry: unknown, name: unknown, source: string) {
        if (typeof name !== 'string' || !name) throw new ConfigError(source + ' requires a tool name');
        if (names.has(name)) throw new ConfigError(source + ' duplicates a tool name');
        names.add(name);
        expanded.push(entry);
    }
    for (const [i, entry] of tools.entries()) {
        const source = 'hub_remote_call.tools[' + i + ']';
        const node = list.items[i];
        if (!entry || !Object.hasOwn(entry, 'schema_file')) {
            add(node, entry?.builtin ?? entry?.name, source);
            continue;
        }
        const file = isMap(node) && node.get('schema_file', true);
        if (!isMap(node) || node.items.length !== 1 || node.anchor || !isScalar(file) || file.anchor
            || typeof file.value !== 'string') {
            throw new ConfigError(source + ' requires a single literal schema_file path');
        }
        const declarations = readDeclarations(root, file.value, source + '.schema_file');
        for (const declaration of declarations) add(declaration, declaration.get('name'), source);
    }
    list.items = expanded;
    return true;
}
