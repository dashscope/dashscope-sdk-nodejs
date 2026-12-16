import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { SDK_VERSION } from '../../src/core/version.js';

const contractsDir = __dirname;
const repoRoot = join(__dirname, '../..');

describe('contracts registry', () => {
  it('keeps SDK_VERSION in sync with package.json', () => {
    const pkg = JSON.parse(
      readFileSync(join(repoRoot, 'package.json'), 'utf8'),
    );
    assert.equal(SDK_VERSION, pkg.version);
  });

  it('keeps every native fixture parseable', () => {
    const dir = join(contractsDir, 'fixtures/native');
    const files = readdirSync(dir).filter((f) => f.endsWith('.json'));
    assert.ok(files.length >= 7, 'expected the anchor fixture set');
    for (const file of files) {
      assert.doesNotThrow(
        () => JSON.parse(readFileSync(join(dir, file), 'utf8')),
        `fixture ${file}`,
      );
    }
  });

  it('keeps every openai fixture parseable', () => {
    const dir = join(contractsDir, 'fixtures/openai');
    const files = readdirSync(dir).filter((f) => f.endsWith('.json'));
    assert.ok(files.length >= 4, 'expected the openai fixture set');
    for (const file of files) {
      assert.doesNotThrow(
        () => JSON.parse(readFileSync(join(dir, file), 'utf8')),
        `fixture ${file}`,
      );
    }
  });

  it('registers the mapping with all five status buckets', () => {
    const mapping = readFileSync(join(contractsDir, 'README.md'), 'utf8');
    for (const bucket of [
      'verified',
      'intentional-difference',
      'deferred',
      'blocked',
      'out-of-scope',
    ]) {
      assert.ok(mapping.includes(bucket), `missing bucket ${bucket}`);
    }
    assert.ok(mapping.includes('7ddabcbd38229e4a6f683f00addfa8187c4bf18b'));
  });
});