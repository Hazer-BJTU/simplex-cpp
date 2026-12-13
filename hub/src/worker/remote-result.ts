/** Model-facing results for startup-declared tools. Native routes keep their own wire contracts. */
import type { NormalizedContentPart } from '../protocol/messages.ts';

type Scalar = string | number | boolean | null;
type RemoteRecord = {
    fields: Array<{ name: string; value: Scalar }>;
    blocks: Array<{ name: string; text: string; truncated?: boolean }>;
};

/** One native Content part, or ordered records rendered by the worker's ToolResult. */
export type RemoteResult =
    | { content: NormalizedContentPart; records?: never }
    | { records: RemoteRecord[]; content?: never };

function label(name: string): string {
    if (!/^[A-Za-z0-9_ -]{1,64}$/.test(name) || name.trim() !== name) {
        throw new Error('invalid remote result label');
    }
    return name;
}

/** Only use developer-owned labels. Untrusted output belongs in block text or field values. */
export class RemoteResultBuilder {
    private readonly records: RemoteRecord[] = [];
    private current: RemoteRecord | undefined;

    private record(): RemoteRecord {
        if (!this.current) {
            if (this.records.length >= 128) throw new Error('too many remote records');
            this.current = { fields: [], blocks: [] };
            this.records.push(this.current);
        }
        return this.current;
    }

    field(name: string, value: Scalar): this {
        if (value === null || value === '') return this;
        const fields = this.record().fields;
        if (fields.length >= 64 || (typeof value === 'number' && !Number.isFinite(value))) {
            throw new Error('invalid remote result field');
        }
        fields.push({ name: label(name), value });
        return this;
    }

    block(name: string, text: string, truncated = false): this {
        const blocks = this.record().blocks;
        if (blocks.length >= 64) throw new Error('too many remote result blocks');
        blocks.push({ name: label(name), text, ...(truncated ? { truncated } : {}) });
        return this;
    }

    separate(): this {
        this.current = undefined;
        return this;
    }

    build(): RemoteResult {
        if (!this.records.length) throw new Error('empty remote result');
        return { records: this.records };
    }
}
