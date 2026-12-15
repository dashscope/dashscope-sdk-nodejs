/**
 * G1 artifact verification: pack the real tarball, install it into a
 * clean consumer directory, and exercise both CJS require and ESM
 * import against the published entry points (no src/ aliases).
 *
 * Usage: node scripts/verify-artifact.mjs
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(fileURLToPath(import.meta.url), '../..');
const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));

function run(cmd, args, cwd) {
  return execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
}

// 1. Pack the real tarball. npm 12 prints an object keyed by package
// name; npm 10 prints an array. Notices may surround the JSON.
const packOutput = run('npm', ['pack', '--json', '--pack-destination', tmpdir()], repoRoot);
const trimmed = packOutput.trim();
let packJson;
try {
  packJson = JSON.parse(trimmed);
} catch {
  const start = trimmed.search(/[[{]/);
  const end = trimmed[start] === '[' ? trimmed.lastIndexOf(']') : trimmed.lastIndexOf('}');
  packJson = JSON.parse(trimmed.slice(start, end + 1));
}
const packInfo = Array.isArray(packJson) ? packJson[0] : Object.values(packJson)[0];
const tarball = join(tmpdir(), packInfo.filename);
console.log(`packed ${packInfo.filename} (${packInfo.size} bytes)`);

// 2. Clean consumer install.
const consumer = mkdtempSync(join(tmpdir(), 'dashscope-v2-consumer-'));
try {
  writeFileSync(
    join(consumer, 'package.json'),
    JSON.stringify({ name: 'consumer', private: true, version: '0.0.0' }, null, 2),
  );
  run('npm', ['install', tarball, '--no-audit', '--no-fund'], consumer);

  // 3. Shared assertions, run in both module systems.
  const assertions = `
    const assert = ASSERT_LOAD;
    const sdk = MODULE_LOAD;
    assert.equal(typeof sdk.Client, 'function');
    assert.equal(typeof sdk.ChatStream, 'function');
    assert.equal(typeof sdk.DashScopeError, 'function');
    assert.equal(typeof sdk.isDashScopeError, 'function');
    assert.equal(sdk.SDK_VERSION, ${JSON.stringify(pkg.version)});
    // Import/require alone must not emit warnings or touch the network.
    const client = new sdk.Client({ apiKey: 'sk-artifact' });
    assert.equal(typeof client.chat.completions.create, 'function');
    client.close();
    client.close();
    client.chat.completions.create({
      model: 'qwen-plus',
      messages: [{ role: 'user', content: 'hi' }],
    }).then(
      () => { throw new Error('expected closed rejection'); },
      (err) => {
        assert.ok(sdk.isDashScopeError(err));
        assert.equal(err.kind, 'closed');
        console.log('OK: ' + LABEL);
      },
    );
  `;

  // CJS consumer (.js, no type:module).
  writeFileSync(
    join(consumer, 'cjs-check.js'),
    assertions
      .replace('ASSERT_LOAD', "require('node:assert/strict')")
      .replace('MODULE_LOAD', "require('dashscope-sdk-official')")
      .replace('LABEL', "'CJS require'"),
  );
  run('node', ['cjs-check.js'], consumer);

  // ESM consumer (.mjs).
  writeFileSync(
    join(consumer, 'esm-check.mjs'),
    assertions
      .replace('ASSERT_LOAD', "(await import('node:assert/strict')).default")
      .replace('MODULE_LOAD', "await import('dashscope-sdk-official')")
      .replace('LABEL', "'ESM import'"),
  );
  run('node', ['esm-check.mjs'], consumer);

  // 4. Type declarations resolve for both conditions.
  const dts = readFileSync(join(consumer, 'node_modules/dashscope-sdk-official/lib/index.d.ts'), 'utf8');
  const dmts = readFileSync(join(consumer, 'node_modules/dashscope-sdk-official/lib/index.d.mts'), 'utf8');
  assertIncludes(dts, 'declare class Client');
  assertIncludes(dmts, 'declare class Client');

  console.log(`G1 artifact verification passed on Node ${process.version}`);
} finally {
  rmSync(consumer, { recursive: true, force: true });
  rmSync(tarball, { force: true });
}

function assertIncludes(haystack, needle) {
  if (!haystack.includes(needle)) {
    throw new Error(`expected declarations to include ${JSON.stringify(needle)}`);
  }
}