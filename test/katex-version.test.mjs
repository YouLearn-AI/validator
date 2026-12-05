// The check runs the KaTeX the web app draws with (frontend pnpm-lock.yaml: katex 0.19.0), so it refuses only what
// the app can't draw (ops I-515). KaTeX 0.16.22 read a middle dot in \text{} as the math command \cdotp and refused
// it ("Undefined control sequence: \cdotp"); 0.16.39 fixed that (KaTeX #3641). On 2026-11-17 the backend's formula
// repair got such a formula, the model's fix kept the dot, and 0.16.22 refused the fix, so the summary kept it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import katex from 'katex';
import { validateLatex } from '../latex-validator.mjs';

test('the check runs the KaTeX the web app draws with', () => {
  assert.equal(katex.version, '0.19.0');
});

test('a middle dot in \\text{} passes, as the web app draws it', () => {
  assert.deepEqual(validateLatex('The product \\(\\text{a·b}\\) is defined.').errors, []);
  assert.deepEqual(validateLatex('So \\(\\frac{\\text{x·y}}{2}\\) holds.').errors, []);
});

// The web app passes no `strict` option either (frontend apps/web-app/components/global/markdown-math.ts), so from
// 0.19 a character with no font metrics only warns in both; were the check's strict to change, it would refuse this.
test('words in other scripts in \\text{} pass, as the web app draws them', () => {
  assert.deepEqual(validateLatex('\\(\\text{공헌이익률 café 日本}\\)').errors, []);
});

test('an environment KaTeX lacks still fails', () => {
  const broken = validateLatex('\\(\\begin{foo}x\\end{foo}\\)');
  assert.equal(broken.errors.length, 1);
  assert.match(broken.errors[0].message, /No such environment: foo/);
});

test('a middle dot in math mode still passes, and an unknown command still fails', () => {
  assert.deepEqual(validateLatex('\\(a·b\\)').errors, []);
  const broken = validateLatex('\\(\\text{a·b} \\oops\\)');
  assert.equal(broken.errors.length, 1);
  assert.match(broken.errors[0].message, /Undefined control sequence: \\oops/);
});

test('katex.__parse matches katex.renderToString error parity across valid and invalid inputs', () => {
  const cases = [
    ['x = \\frac{a}{b}', false],
    ['x = \\frac{a{b}', false],
    ['\\begin{align}a &= b\\end{align}', true],
    ['\\begin{align}a &= b\\end{align}', false],
    ['\\begin{foo}x\\end{foo}', true],
    ['\\tag{1} x=1', false],
    ['\\tag{1} x=1', true],
    ['\\kern 1foo', false],
    ['\\bigl\\invalid', false],
    ['\\left x \\right )', false],
    ['\\begin{array}{z}a\\end{array}', true],
    ['\\begin{array}{l}a & b\\end{array}', true],
    ['\\htmlData{bad}{x}', false],
    ['\\text{a·b 공헌이익률}', false],
    ['\\notacommand', false],
    ['\\begin{cases} x & x > 0 \\\\ -x & x \\le 0 \\end{cases}', true],
  ];
  const run = (fn, expr, displayMode) => {
    try {
      fn(expr, { displayMode, throwOnError: true, strict: 'ignore' });
      return null;
    } catch (error) {
      return error.message;
    }
  };
  for (const [expr, displayMode] of cases) {
    assert.equal(
      run(katex.__parse, expr, displayMode),
      run(katex.renderToString, expr, displayMode),
      `parity mismatch for displayMode=${displayMode}: ${expr}`,
    );
  }
});
