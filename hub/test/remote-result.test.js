import assert from 'node:assert/strict';
import { it } from 'node:test';
import { RemoteResultBuilder } from '../src/worker/remote-result.ts';

it('preserves field order, false, zero, empty blocks and record boundaries', () => {
    const result = new RemoteResultBuilder()
        .separate().block('user reply', '好', true).field('z', false).field('a', 0)
        .separate().separate().field('note', 'two\nlines').block('response', '')
        .separate().build();
    assert.deepEqual(result, { records: [
        { fields: [{ name: 'z', value: false }, { name: 'a', value: 0 }],
            blocks: [{ name: 'user reply', text: '好', truncated: true }] },
        { fields: [{ name: 'note', value: 'two\nlines' }], blocks: [{ name: 'response', text: '' }] },
    ] });
});

it('rejects empty output, invalid labels, non-finite numbers and oversized records', () => {
    assert.throws(() => new RemoteResultBuilder().field('note', null).field('empty', '').build());
    assert.throws(() => new RemoteResultBuilder().block('bad\nname', 'text'));
    assert.throws(() => new RemoteResultBuilder().field('count', Infinity));
    const result = new RemoteResultBuilder();
    for (let i = 0; i < 64; i++) result.field('count', i);
    assert.throws(() => result.field('count', 64));
});
