import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ALLOWED_ROOT_FILES = new Set(['package.json', 'README.md', 'LICENSE']);
const ALLOWED_DIR_PREFIXES = ['src/', 'views/', 'public/', 'scripts/'];
const FORBIDDEN_PATTERNS = [
  { label: '.github/', re: /^\.github\// },
  { label: '.env*', re: /(?:^|\/)\.env(?:\.|$)/ },
  { label: 'data/', re: /^data\// },
  { label: 'test/ or tests/', re: /^tests?\// },
  { label: 'docs/', re: /^docs\// },
  { label: 'node_modules/', re: /^node_modules\// },
  { label: 'database files (*.db, *.sqlite*)', re: /\.(?:db|db-wal|db-shm|sqlite\d*(?:-(?:wal|shm|journal))?)$/i },
  { label: 'log files (*.log)', re: /\.log$/i },
];

function runNpmPackDryRun() {
  const npmCli = process.env.npm_execpath;
  const args = ['pack', '--dry-run', '--json', '--ignore-scripts', '--loglevel=error'];
  const opts = {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  };
  const stdout = npmCli && /\.[cm]?js$/i.test(npmCli)
    ? execFileSync(process.execPath, [npmCli, ...args], opts)
    : execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, {
      ...opts,
      shell: process.platform === 'win32',
    });
  const parsed = JSON.parse(stdout);
  assert.ok(Array.isArray(parsed) && parsed.length === 1, 'expected a single pack summary object');
  return parsed[0];
}

function listFiles(relDir) {
  const absDir = path.join(ROOT, relDir);
  return fs.readdirSync(absDir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(ROOT, path.join(entry.parentPath, entry.name)).replaceAll(path.sep, '/'));
}

test('npm pack uses an explicit runtime files allowlist and ships no dev or local artifacts', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(pkg.files, ['src', 'views', 'public', 'scripts']);

  const pack = runNpmPackDryRun();
  const packed = pack.files.map((f) => f.path);
  const packedSet = new Set(packed);

  for (const { label, re } of FORBIDDEN_PATTERNS) {
    const matches = packed.filter((p) => re.test(p));
    assert.deepEqual(matches, [], `npm pack must exclude ${label}`);
  }

  const unexpected = packed.filter(
    (p) => !ALLOWED_ROOT_FILES.has(p) && !ALLOWED_DIR_PREFIXES.some((prefix) => p.startsWith(prefix)),
  );
  assert.deepEqual(unexpected, [], 'npm pack included files outside the runtime allowlist');

  const required = [
    'package.json',
    'README.md',
    'LICENSE',
    pkg.main,
    'src/app.js',
    'src/db/index.js',
    ...listFiles('src/db').filter((p) => p.endsWith('.sql')),
    ...listFiles('views').filter((p) => p.endsWith('.ejs')),
    ...listFiles('public'),
    'scripts/seed.mjs',
    'scripts/import-mindbody.mjs',
  ];
  const missing = required.filter((p) => !packedSet.has(p));
  assert.deepEqual(missing, [], 'npm pack is missing required runtime files');
});
