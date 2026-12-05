import { expect, test } from 'bun:test';

import { prepareComputerScript } from '../src/browser/computer-script';

test('top-level let and const become var so a later call can declare them again', () => {
    expect(prepareComputerScript('let a = 1; const b = 2\nlet {c, d} = obj; const [e] = list')).toBe(
        'var a = 1; var b = 2\nvar {c, d} = obj; var [e] = list'
    );
    expect(prepareComputerScript('foo()\nlet next = 1\nx = {}\nconst last = 2')).toBe(
        'foo()\nvar next = 1\nx = {}\nvar last = 2'
    );
});

test('declarations inside blocks, functions, loops and strings are left alone', () => {
    const source = [
        'for (let i = 0; i < 2; i++) { const inner = i }',
        'function f() { let a = 1; return a }',
        'const g = () => { let b = 2; return b }',
        'if (x) { let c = 3 }',
        'const text = "let z = 1; const y = 2"',
        'const tpl = `let q = ${ "}" + `const r = ${1}` }`',
        '// let commented = 1',
        '/* const hidden = 2 */',
        'const pattern = /let [}\'"]/g',
        'obj.let = 1; obj.const = 2',
    ].join('\n');
    expect(prepareComputerScript(source)).toBe(source.replace(/^const (g|text|tpl|pattern)\b/gm, 'var $1'));
});

test('names the script scope owns keep their declaration so the engine can refuse it', () => {
    expect(prepareComputerScript('let tab = 1; const cua = 2; let page = 3')).toBe(
        'let tab = 1; const cua = 2; var page = 3'
    );
    expect(prepareComputerScript('let = 5')).toBe('let = 5');
});

test('a return at the end of the script becomes its final expression', () => {
    expect(prepareComputerScript('let a = await f()\nreturn {a, b: 1};')).toBe('var a = await f()\n( {a, b: 1});');
    expect(prepareComputerScript('await f(); return await g(1, (x) => { x; y });')).toBe(
        'await f(); ( await g(1, (x) => { x; y }));'
    );
    expect(prepareComputerScript('return')).toBe('undefined');
    expect(prepareComputerScript('x(); return;')).toBe('x(); undefined;');
    expect(prepareComputerScript('return a\n  .b()\n')).toBe('( a\n  .b())\n');
});

test('a return inside a function is not a top-level return', () => {
    const source = 'const f = () => { return 1 }; function g() { return 2 }; f() + g()';
    expect(prepareComputerScript(source)).toBe(source.replace('const f', 'var f'));
});

test('a return before the last statement is refused with a clear message', () => {
    expect(() => prepareComputerScript('if (!page) return 1; await page.reload()')).toThrow(
        'must be its last statement'
    );
    expect(() => prepareComputerScript('return 1; await page.reload()')).toThrow('must be its last statement');
    expect(() => prepareComputerScript('return 1; return 2')).toThrow('must be its last statement');
});

test('line numbers do not change', () => {
    const source = 'let a = 1\n\nconst b = [\n  2,\n]\nreturn a + b[0]';
    expect(prepareComputerScript(source).split('\n').length).toBe(source.split('\n').length);
});
