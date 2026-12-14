import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BoardGrid } from '@forge/kits/grid';
import { SpatialIndex } from '@forge/kits/spatial';

test('finite boards round-trip coordinates and match shortest distance for every topology', () => {
    for (const topology of ['square', 'diagonal', 'hex'] as const) {
        const board = new BoardGrid(7, 5, topology);
        assert.equal(board.index(7, 0), -1);
        assert.equal(board.index(0.5, 1), -1);
        assert.throws(() => board.position(-1));
        for (let start = 0; start < board.size; start++) {
            const { x, y } = board.position(start);
            assert.equal(board.index(x, y), start);
            const path = [start],
                steps = new Map([[start, 0]]);
            for (const current of path)
                board.forEachNeighbor(current, (next) => {
                    assert.notEqual(current, next);
                    if (!steps.has(next)) {
                        steps.set(next, steps.get(current)! + 1);
                        path.push(next);
                    }
                });
            assert.equal(steps.size, board.size);
            for (const [end, count] of steps) assert.equal(board.distance(start, end), count);
        }
    }
    assert.throws(() => new BoardGrid(0, 1));
});

test('connected regions include only matching cells and test blocked edges once', () => {
    const seen: number[] = [];
    const grid = new BoardGrid(3, 3);
    assert.deepEqual(
        grid.connected(0, (cell) => {
            seen.push(cell);
            return [0, 1, 3, 8].includes(cell);
        }),
        [0, 1, 3],
    );
    assert.equal(new Set(seen).size, seen.length);
    assert.deepEqual(
        grid.connected(4, () => false),
        [],
    );
    const hex = new BoardGrid(3, 3, 'hex');
    const adjacent: number[] = [];
    hex.forEachNeighbor(4, (next) => adjacent.push(next));
    assert.deepEqual(adjacent, [5, 7, 6, 3, 1, 2]);
    assert.equal(new BoardGrid(10000, 1).connected(0, () => true).length, 10000);
});

test('moving points, negative buckets and huge queries agree with a linear reference', () => {
    const index = new SpatialIndex<number>(8);
    const points = new Map<number, [number, number]>();
    const reusable: number[] = [];
    for (let i = 0; i < 2048; i++) {
        const id = i % 201,
            x = ((i * 11) % 203) - 101,
            y = ((i * 17) % 223) - 111;
        index.set(id, x, y);
        points.set(id, [x, y]);
        if (i % 7 === 0) assert.equal(index.delete(id - 1), points.delete(id - 1));
        if (i % 9 !== 0) continue;
        const radius = i % 99 === 0 ? 1e20 : (i % 18) + 9;
        const distance = (id: number) => {
            const [cx, cy] = points.get(id)!;
            return Math.hypot(cx - x, cy - y);
        };
        const expected = [...points.keys()].filter((key) => distance(key) <= radius);
        assert.equal(index.query(x, y, radius, reusable), reusable);
        assert.deepEqual(reusable, expected);
        assert.equal(index.nearest(x, y, radius), expected.sort((a, b) => distance(a) - distance(b))[0]);
    }
    index.clear();
    assert.equal(index.size, 0);
    assert.deepEqual(index.query(0, 0, 1e50), []);
    assert.throws(() => index.set(1, NaN, 0));
    assert.throws(() => index.query(0, 0, -1));
    assert.throws(() => new SpatialIndex(0));
});
test('nearest ties use insertion order after bucket movement and queries include circle boundaries', () => {
    const index = new SpatialIndex<string>(1);
    index.set('a', 2, 2);
    index.set('b', -1, 0);
    index.set('a', 1, 0);
    for (let i = 0; i < 10; i++) index.set('outside' + i, 5, 6);
    assert.deepEqual(index.query(0, 0, 1), ['a', 'b']);
    assert.equal(index.nearest(0, 0, 1), 'a');
    assert.equal(index.nearest(0, 0, 0), undefined);
    index.delete('a');
    index.set('a', 1, 0);
    assert.equal(index.nearest(0, 0, 1), 'b');
});

test('fractional circle boundaries match linear scans in all four directions as the index grows', () => {
    for (const [x, y, px, py] of [
        [-0.8, 0, 0.2, 0],
        [0, -0.8, 0, 0.2],
        [0.8, 0, -0.20000000000000004, 0],
        [0, 0.8, 0, -0.20000000000000004],
    ]) {
        const points = new SpatialIndex<number>(0.2);
        assert.equal(Math.hypot(px - x, py - y), 1);
        points.set(0, px, py);
        points.set(1, px + Math.sign(px) * Number.EPSILON, py + Math.sign(py) * Number.EPSILON);
        for (const size of [2, 151, 512]) {
            while (points.size < size) points.set(points.size, 12, 12);
            assert.deepEqual(points.query(x, y, 1), [0]);
            assert.equal(points.nearest(x, y, 1), 0);
            assert.deepEqual(points.query(x, y, 1 - Number.EPSILON), []);
            assert.equal(points.nearest(x, y, 1 - Number.EPSILON), undefined);
        }
    }
});

test('overflowing candidate bounds fall back to a finite scan with the original radius', () => {
    const points = new SpatialIndex<string>(1);
    points.set('edge', Number.MAX_SAFE_INTEGER, 0);
    points.set('origin', 0, 0);
    assert.deepEqual(points.query(Number.MAX_SAFE_INTEGER, 0, 4), ['edge']);
    assert.deepEqual(points.query(0, 0, Number.MAX_VALUE), ['edge', 'origin']);
    assert.equal(points.nearest(0, 0, Number.MAX_VALUE), 'origin');
    assert.deepEqual(points.query(Number.MAX_VALUE, Number.MAX_VALUE, Number.MAX_VALUE), []);
    assert.equal(points.nearest(Number.MAX_VALUE, Number.MAX_VALUE, Number.MAX_VALUE), undefined);
    assert.deepEqual(points.query(0, 0, 0), ['origin']);
});
