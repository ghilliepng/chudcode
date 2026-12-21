// No two children of one JSX element (or fragment) may use the same `key` expression. React keeps
// keyed siblings in a map; a duplicate key overwrote the transcript's entry with AutoResumeBanner's,
// so every ChatCanvas render (each keystroke, each streamed frame) mounted a new transcript and left
// the old one's DOM behind: flashing, scroll jumps, lag, and gigabytes of leaked nodes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

// Loaded at run time, not bundled into the test (the compiler is large).
const ts = createRequire(path.join(process.cwd(), 'package.json'))('typescript') as typeof import('typescript');

function tsxFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const fp = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...tsxFiles(fp));
    else if (e.name.endsWith('.tsx')) out.push(fp);
  }
  return out;
}

/** The `key` expressions a JSX child can render with (every branch of a conditional). */
function childKeys(node: import('typescript').Node, sf: import('typescript').SourceFile): string[] {
  if (ts.isJsxElement(node)) return childKeys(node.openingElement, sf);
  if (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) {
    for (const prop of node.attributes.properties) {
      if (ts.isJsxAttribute(prop) && prop.name.getText(sf) === 'key' && prop.initializer) {
        return [prop.initializer.getText(sf).replace(/\s+/g, ' ')];
      }
    }
    return [];
  }
  if (ts.isJsxExpression(node)) return node.expression ? childKeys(node.expression, sf) : [];
  if (ts.isParenthesizedExpression(node)) return childKeys(node.expression, sf);
  if (ts.isConditionalExpression(node)) return [...childKeys(node.whenTrue, sf), ...childKeys(node.whenFalse, sf)];
  if (ts.isBinaryExpression(node)) {
    const op = node.operatorToken.kind;
    if (op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) {
      return childKeys(node.right, sf);
    }
  }
  return [];
}

function duplicateSiblingKeys(file: string): string[] {
  const text = fs.readFileSync(file, 'utf8');
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const problems: string[] = [];
  const visit = (node: import('typescript').Node) => {
    if (ts.isJsxElement(node) || ts.isJsxFragment(node)) {
      const seen = new Map<string, number>();
      node.children.forEach((child, idx) => {
        // branches of one child never render together, so count each key once per child
        for (const key of new Set(childKeys(child, sf))) {
          if (seen.has(key) && seen.get(key) !== idx) {
            const { line } = sf.getLineAndCharacterOfPosition(child.getStart(sf));
            problems.push(`${path.relative(process.cwd(), file)}:${line + 1} key=${key} repeats a sibling's key`);
          }
          seen.set(key, idx);
        }
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return problems;
}

test('no two JSX siblings share a key expression', () => {
  const files = tsxFiles(path.join(process.cwd(), 'src'));
  assert.ok(files.some((f) => f.endsWith('ChatCanvas.tsx')), 'found the components');
  const problems = files.flatMap(duplicateSiblingKeys);
  assert.deepEqual(problems, []);
});

test('the check catches the transcript / banner collision', () => {
  const dir = fs.mkdtempSync(path.join(process.env.TEMP || process.env.TMPDIR || '/tmp', 'jsxkeys-'));
  const fp = path.join(dir, 'Sample.tsx');
  fs.writeFileSync(
    fp,
    `export const A = ({ s, ok }: any) => (<div>{ok ? <Spinner /> : <Transcript key={s.id} />}<Banner key={s.id} /></div>);\n` +
      `export const B = ({ s, ok }: any) => (<div>{ok ? <X key={s.id} /> : <Y key={s.id} />}</div>);\n`
  );
  try {
    const problems = duplicateSiblingKeys(fp);
    assert.equal(problems.length, 1, problems.join('\n')); // A collides; B's keys are alternatives
    assert.match(problems[0], /key=\{s\.id\}/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
