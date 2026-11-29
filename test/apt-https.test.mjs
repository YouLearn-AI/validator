// apt-https.sh as both images run it (ops I-1152, I-2448), with every command it calls (apt-get, find, node, chmod,
// rm) replaced by a stand-in on PATH that only records its arguments. Nothing is installed and nothing under /etc
// changes. The script's own roots file (/tmp/node-roots.pem) is created empty and removed after.

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SCRIPT = new URL('../apt-https.sh', import.meta.url).pathname;
const ROOTS = '/tmp/node-roots.pem';
const CA_INFO = `Acquire::https::CaInfo=${ROOTS}`;
const COMMANDS = ['apt-get', 'find', 'node', 'chmod', 'rm'];

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apt-https-'));

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.rmSync(ROOTS, { force: true });
});

// Runs the script under sh, as the Dockerfiles do, with PATH holding only the stand-ins. Each stand-in appends one
// line to the log: its name, DEBIAN_FRONTEND as it saw it, then its arguments, tab-separated.
function runScript() {
  const bin = fs.mkdtempSync(path.join(tmpDir, 'bin-'));
  const log = path.join(bin, 'calls.log');
  for (const name of COMMANDS) {
    const standIn = `#!/bin/sh\nprintf '%s\\t%s' '${name}' "\${DEBIAN_FRONTEND-}" >> "$CALLS"\n`
      + `printf '\\t%s' "$@" >> "$CALLS"\nprintf '\\n' >> "$CALLS"\n`;
    fs.writeFileSync(path.join(bin, name), standIn, { mode: 0o755 });
  }
  const result = spawnSync('/bin/sh', [SCRIPT], { env: { PATH: bin, CALLS: log }, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return fs.readFileSync(log, 'utf8').trimEnd().split('\n').map((line) => line.split('\t'))
    .filter(([name]) => name === 'apt-get')
    .map(([, frontend, ...args]) => ({ frontend, args }));
}

// apt-https.sh installs only the fixed apt and ca-certificates, so the packages the base image ships (pam among them,
// CVE-2024-22365 in the daily image scan) kept node:24.22.1-slim's versions until Docker published a new base. The
// upgrade runs before ca-certificates, so it trusts the same Node roots as the other apt calls; upgrade, not
// full-upgrade, so nothing is added or removed; the noninteractive front end and dpkg's two options, so no prompt
// waits on a build.
test('I-2448 the script upgrades the base image packages after the fixed apt, with nothing to prompt', () => {
  const calls = runScript();
  assert.deepEqual(calls.map(({ args }) => args), [
    ['-o', CA_INFO, 'update'],
    ['-o', CA_INFO, 'install', '-y', '--only-upgrade', 'apt'],
    ['-o', CA_INFO, 'upgrade', '-y', '-o', 'Dpkg::Options::=--force-confdef', '-o', 'Dpkg::Options::=--force-confold'],
    ['-o', CA_INFO, 'install', '-y', '--no-install-recommends', 'ca-certificates'],
  ]);
  assert.equal(calls[2].frontend, 'noninteractive');
});
