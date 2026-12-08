import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = fileURLToPath(new URL('../src', import.meta.url));

function sources(dir) {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.tsx?$/.test(name) && name !== 'typography.ts' ? [path] : [];
  });
}

test('screens and components take sizes and weights from the shared typography scale', () => {
  const offenders = [];
  for (const file of sources(SRC)) {
    readFileSync(file, 'utf8').split('\n').forEach((line, index) => {
      if (/fontSize:\s*\d/.test(line) || /fontWeight/.test(line)) offenders.push(`${file}:${index + 1}`);
    });
  }
  assert.deepEqual(offenders, []);
});

test('screens import Text from AppText so every label uses the shared font', () => {
  const offenders = sources(SRC).filter(file =>
    /import \{[^}]*\b(Text|TextInput)\b[^}]*\} from 'react-native'/.test(readFileSync(file, 'utf8')) && !file.endsWith('AppText.tsx'));
  assert.deepEqual(offenders, []);
});
