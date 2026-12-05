import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { validateDiagramSyntax } from '../validator.mjs';

describe('Mermaid syntax validation without per-request re-init', () => {
  test('validates multiple diagram types in sequence', async () => {
    const valid = [
      'graph TD\n  A[Start] --> B[End]',
      'sequenceDiagram\n  Alice->>Bob: Hi\n  Bob-->>Alice: Hello',
      'stateDiagram-v2\n  [*] --> Active\n  Active --> [*]',
      'classDiagram\n  class Animal { +int age }',
    ];
    for (const diagram of valid) {
      assert.deepEqual(await validateDiagramSyntax(diagram), { valid: true }, diagram);
    }
  });

  test('rejects invalid syntax and recovers cleanly on the next valid diagram', async () => {
    const bad = await validateDiagramSyntax('graph TD\n  A[Broken (parens)] --> B');
    assert.equal(bad.valid, false);
    assert.ok(typeof bad.error === 'string' && bad.error.length > 0);

    const good = await validateDiagramSyntax('graph TD\n  A[Clean] --> B');
    assert.deepEqual(good, { valid: true });
  });

  test('does not leak init directives between requests', async () => {
    const mermaid = (await import('mermaid')).default;
    assert.deepEqual(await validateDiagramSyntax('graph TD\n  A --> B'), { valid: true });
    const baselineCfg = mermaid.mermaidAPI.getConfig();
    const baseline = { theme: baselineCfg.theme, curve: baselineCfg.flowchart.curve };

    const withDirective = "%%{init: {'theme': 'dark', 'flowchart': {'curve': 'linear'}}}%%\ngraph TD\n  A --> B";
    assert.deepEqual(await validateDiagramSyntax(withDirective), { valid: true });
    assert.equal(mermaid.mermaidAPI.getConfig().theme, 'dark');
    assert.equal(mermaid.mermaidAPI.getConfig().flowchart.curve, 'linear');

    assert.deepEqual(await validateDiagramSyntax('graph TD\n  A --> B'), { valid: true });
    assert.equal(mermaid.mermaidAPI.getConfig().theme, baseline.theme);
    assert.equal(mermaid.mermaidAPI.getConfig().flowchart.curve, baseline.curve);
  });

  test('rejects empty or non-string input', async () => {
    for (const input of ['', '   ', null, undefined, 42]) {
      const res = await validateDiagramSyntax(input);
      assert.equal(res.valid, false);
      assert.match(res.error, /non-empty "diagram" string/);
    }
  });
});
