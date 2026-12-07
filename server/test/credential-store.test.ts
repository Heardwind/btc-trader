import { execFileSync } from 'child_process';
import { createHash, generateKeyPairSync, verify } from 'crypto';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { parseEnv } from 'util';
import { describe, expect, it } from 'vitest';
import { hmacSignature } from '../src/live/binance-spot';
import { CredentialStore, rewriteEnvText } from '../src/live/credential-store';

// Disposable files only: every test works in a fresh temporary directory, never the project's .env.
const dir = () => mkdtempSync(join(tmpdir(), 'cred-store-'));
const KEY = 'TESTKEY0000000000000000000000001';
const SECRET = 'TESTSECRET00000000000000000000001';
const PROD = 'BINANCE_PRODUCTION_API_KEY=PRODKEY000000000000000000000001\nBINANCE_PRODUCTION_API_SECRET=PRODSECRET00000000000000000000001\n';
const BASE = `# project settings\nDATABASE_URL=postgres://x:y@localhost:5434/trader\nLIVE_PRODUCTION_ENABLED=false\n\n# production keys, hand-written\n${PROD}MULTI="line one\nline two"\n`;
const ed = () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { pem: String(privateKey.export({ type: 'pkcs8', format: 'pem' })), publicKey };
};
const prodLines = (t: string) => t.split('\n').filter((l) => l.startsWith('BINANCE_PRODUCTION_') || l.startsWith('LIVE_PRODUCTION'));

describe('credential store (.env)', () => {
  it('saves HMAC credentials, keeps every other line, and a restarted store reads them back (mode 600)', async () => {
    const f = join(dir(), '.env');
    writeFileSync(f, BASE, { mode: 0o644 });
    const s = new CredentialStore(f, {}, {});
    expect(s.status('testnet').configured).toBe(false);
    await s.save('testnet', { kind: 'HMAC', apiKey: KEY, apiSecret: SECRET });
    const text = readFileSync(f, 'utf8');
    expect(statSync(f).mode & 0o777).toBe(0o600);
    expect(text.startsWith(BASE)).toBe(true); // unrelated variables, comments, multi-line values and production keys verbatim
    expect(prodLines(text)).toEqual(prodLines(BASE));
    const p = parseEnv(text) as Record<string, string>;
    expect(p.MULTI).toBe('line one\nline two');
    const restarted = new CredentialStore(f, p, {}); // what `node --env-file` would put in process.env
    expect(restarted.status('testnet')).toMatchObject({ configured: true, kind: 'HMAC', source: 'env-file', conflict: null });
    expect(restarted.credentials('testnet')!.signer('a=1')).toBe(hmacSignature(SECRET, 'a=1'));
    expect(restarted.matches('testnet', { kind: 'HMAC', apiKey: KEY, apiSecret: SECRET })).toBe(true);
  });

  it('stores an Ed25519 PEM so that `node --env-file` loads the identical key after a restart', async () => {
    const f = join(dir(), '.env');
    writeFileSync(f, BASE);
    const { pem, publicKey } = ed();
    const s = new CredentialStore(f, {}, {});
    await s.save('testnet', { kind: 'Ed25519', apiKey: KEY, privateKey: `\n${pem.replace(/\n/g, '\r\n')}\n` }); // pasted with CRLF and blank lines
    const loaded = execFileSync(process.execPath, [`--env-file=${f}`, '-e', 'process.stdout.write(process.env.BINANCE_TESTNET_PRIVATE_KEY)'], { env: {} }).toString();
    expect(createHash('sha256').update(loaded).digest('hex')).toBe(createHash('sha256').update(pem).digest('hex'));
    const restarted = new CredentialStore(f, { BINANCE_TESTNET_PRIVATE_KEY: loaded, BINANCE_TESTNET_API_KEY: KEY }, {});
    const c = restarted.credentials('testnet')!;
    expect(c.kind).toBe('Ed25519');
    expect(verify(null, Buffer.from('a=1'), publicKey, Buffer.from(decodeURIComponent(c.signer('a=1')), 'base64'))).toBe(true);
    // Switching back to HMAC removes the private key line.
    await restarted.save('testnet', { kind: 'HMAC', apiKey: KEY, apiSecret: SECRET });
    expect(readFileSync(f, 'utf8')).not.toContain('PRIVATE_KEY');
    expect(prodLines(readFileSync(f, 'utf8'))).toEqual(prodLines(BASE));
  });

  it('replaces a hand-written multi-line value for the same environment as a whole', () => {
    const t = `A=1\nBINANCE_TESTNET_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----"\nB=2\n${PROD}`;
    const out = rewriteEnvText(t, 'testnet', { API_KEY: KEY, API_SECRET: SECRET });
    expect(parseEnv(out)).toEqual({ A: '1', B: '2', BINANCE_TESTNET_API_KEY: KEY, BINANCE_TESTNET_API_SECRET: SECRET, ...parseEnv(PROD) });
  });

  it('serialises concurrent saves from two processes; the file stays well-formed', async () => {
    const f = join(dir(), '.env');
    writeFileSync(f, BASE);
    const a = new CredentialStore(f, {}, {});
    const b = new CredentialStore(f, {}, {});
    const keys = Array.from({ length: 12 }, (_, i) => `TESTKEY${String(i).padStart(25, '0')}`);
    await Promise.all(keys.map((k, i) => (i % 2 ? a : b).save('testnet', { kind: 'HMAC', apiKey: k, apiSecret: SECRET })));
    const text = readFileSync(f, 'utf8');
    expect(text.match(/^BINANCE_TESTNET_API_KEY=/gm)!.length).toBe(1);
    expect(keys).toContain((parseEnv(text) as Record<string, string>).BINANCE_TESTNET_API_KEY);
    expect(text.startsWith(BASE)).toBe(true);
  });

  it('reports a process-environment override as a conflict and refuses to save', async () => {
    const f = join(dir(), '.env');
    writeFileSync(f, BASE);
    const s = new CredentialStore(f, { BINANCE_TESTNET_API_KEY: 'SHELLKEY000000000000000000000001', BINANCE_TESTNET_API_SECRET: SECRET }, {});
    expect(s.status('testnet')).toMatchObject({ configured: true, source: 'process-environment' });
    expect(s.status('testnet').conflict).toMatch(/process environment/);
    await expect(s.save('testnet', { kind: 'HMAC', apiKey: KEY, apiSecret: SECRET })).rejects.toThrow(/override/);
    expect(readFileSync(f, 'utf8')).toBe(BASE);
    expect(s.status('production').conflict).toBeNull(); // values equal to the file are not overrides
  });

  it('keeps legacy key files working and refuses to shadow them', async () => {
    const d = dir();
    const kf = join(d, 'binance-testnet.json');
    writeFileSync(kf, JSON.stringify({ apiKey: KEY, secretKey: SECRET }), { mode: 0o600 });
    const f = join(d, '.env');
    writeFileSync(f, BASE);
    const s = new CredentialStore(f, {}, { testnet: kf });
    expect(s.status('testnet')).toMatchObject({ configured: true, kind: 'HMAC', source: 'key-file' });
    await expect(s.save('testnet', { kind: 'HMAC', apiKey: KEY, apiSecret: SECRET })).rejects.toThrow(/KEY_FILE/);
    expect(readFileSync(f, 'utf8')).toBe(BASE);
  });

  it('rejects malformed values without echoing them and without writing', async () => {
    const f = join(dir(), '.env');
    writeFileSync(f, BASE);
    const s = new CredentialStore(f, {}, {});
    const bad = 'bad"value\nINJECTED=1';
    const e1 = await s.save('testnet', { kind: 'HMAC', apiKey: KEY, apiSecret: bad }).catch((e) => e as Error);
    expect(e1.message).not.toContain('INJECTED');
    const e2 = await s.save('testnet', { kind: 'Ed25519', apiKey: KEY, privateKey: generateKeyPairSync('rsa', { modulusLength: 1024 }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string }).catch((e) => e as Error);
    expect(e2.message).toMatch(/not Ed25519/);
    expect(readFileSync(f, 'utf8')).toBe(BASE);
  });

  it('creates the .env file with mode 600 when it does not exist', async () => {
    const f = join(dir(), '.env');
    await new CredentialStore(f, {}, {}).save('production', { kind: 'HMAC', apiKey: KEY, apiSecret: SECRET });
    expect(statSync(f).mode & 0o777).toBe(0o600);
    expect(parseEnv(readFileSync(f, 'utf8'))).toEqual({ BINANCE_PRODUCTION_API_KEY: KEY, BINANCE_PRODUCTION_API_SECRET: SECRET });
  });
});
