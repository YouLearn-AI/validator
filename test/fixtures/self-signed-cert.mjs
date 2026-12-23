// A throwaway P-384 certificate for the tests' local TLS servers, made by openssl for a day: names internal.test,
// external.test, print.test and 127.0.0.1.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function makeSelfSignedP384Cert() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'validator-tls-test-'));
  const keyPath = path.join(dir, 'key.pem');
  const certPath = path.join(dir, 'cert.pem');
  try {
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'ec',
      '-pkeyopt', 'ec_paramgen_curve:secp384r1',
      '-nodes', '-days', '1',
      '-subj', '/CN=internal.test',
      '-addext', 'subjectAltName=DNS:internal.test,DNS:external.test,DNS:print.test,IP:127.0.0.1',
      '-keyout', keyPath,
      '-out', certPath,
    ], { stdio: 'pipe' });
    return { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
