import { closeSync, existsSync, fsyncSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeSync } from 'fs';
import { randomBytes } from 'crypto';
import { dirname, join, resolve } from 'path';
import { parseEnv } from 'util';
import { config } from '../config';
import { BinanceSpotRest, Credentials, credentialsFromValues, loadCredentials } from './binance-spot';

/**
 * Binance credentials in the backend .env: one set per environment, stored as values.
 *
 *   BINANCE_TESTNET_API_KEY      BINANCE_PRODUCTION_API_KEY
 *   BINANCE_TESTNET_API_SECRET   BINANCE_PRODUCTION_API_SECRET    (HMAC)
 *   BINANCE_TESTNET_PRIVATE_KEY  BINANCE_PRODUCTION_PRIVATE_KEY   (Ed25519, PEM; stored on one line with \n escapes)
 *
 * The file is the one source for the scheduler, the CLI and connection checks; it is parsed with Node's own .env parser
 * (the one `node --env-file` uses), so what is saved is what a restarted server loads. A variable set in the server's
 * process environment with a different value overrides the file (as with --env-file); that is reported as a conflict
 * and blocks saving, because the scheduler would keep using the process value. A legacy key file
 * (BINANCE_*_KEY_FILE) keeps working and also blocks saving for its environment.
 *
 * Writes are serialised (in process, and across processes with a lock file), checked by re-parsing, and atomic
 * (temporary file with mode 600, fsync, rename). Lines other than the saved environment's credentials are kept verbatim.
 * Nothing here logs or returns a secret.
 */

export type CredEnv = 'testnet' | 'production';
export const CRED_ENVS: CredEnv[] = ['testnet', 'production'];
const FIELDS = ['API_KEY', 'API_SECRET', 'PRIVATE_KEY'] as const;
export const varName = (env: CredEnv, f: string) => `BINANCE_${env.toUpperCase()}_${f}`;
const MANAGED = new Set(CRED_ENVS.flatMap((e) => FIELDS.map((f) => varName(e, f))));
const LINE_RE = /^\s*(?:export\s+)?(BINANCE_(TESTNET|PRODUCTION)_(API_KEY|API_SECRET|PRIVATE_KEY))\s*=(.*)$/;

export function defaultEnvFilePath() {
  // dist/live or src/live -> server -> repository root: the .env the server is started with (--env-file=../.env).
  return resolve(config.live.envFile ?? join(__dirname, '..', '..', '..', '.env'));
}

export interface CredentialInput {
  kind: 'HMAC' | 'Ed25519';
  apiKey: string;
  apiSecret?: string;
  privateKey?: string;
}

export interface CredentialStatus {
  environment: CredEnv;
  configured: boolean;
  kind: 'HMAC' | 'Ed25519' | null;
  source: 'env-file' | 'process-environment' | 'key-file' | null;
  /** Why the browser cannot replace these credentials (key file / process override); null = it can. */
  conflict: string | null;
  /** Credentials present but unusable (e.g. malformed); never contains a value. */
  error: string | null;
}

const readText = (p: string) => (existsSync(p) ? readFileSync(p, 'utf8') : '');

/**
 * Replaces the given environment's credential assignments in .env text, keeping every other line (including the other
 * environment's credentials and comments). A quoted value spanning several lines is removed as a whole.
 */
export function rewriteEnvText(text: string, env: CredEnv, values: Record<string, string>): string {
  const lines = text.length ? text.replace(/\r\n/g, '\n').split('\n') : [];
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const out: string[] = [];
  let at = -1;
  for (let i = 0; i < lines.length; i++) {
    const m = LINE_RE.exec(lines[i]);
    if (!m || m[2].toLowerCase() !== env) {
      out.push(lines[i]);
      continue;
    }
    if (at < 0) at = out.length;
    const v = m[4].trimStart();
    const q = v[0];
    if (q === '"' || q === "'" || q === '`') {
      // Multi-line quoted value: drop continuation lines up to the closing quote.
      let rest = v.slice(1);
      while (!rest.includes(q) && i + 1 < lines.length) rest = lines[++i];
    }
  }
  const block = FIELDS.filter((f) => values[f] !== undefined).map((f) => `${varName(env, f)}=${serialize(values[f])}`);
  if (at >= 0) out.splice(at, 0, ...block);
  else {
    if (out.length && out[out.length - 1].trim() !== '') out.push('');
    out.push(`# Binance Spot ${env === 'testnet' ? 'Testnet' : 'PRODUCTION'} credentials (saved from the dashboard; server only, never committed)`, ...block);
  }
  return out.join('\n') + '\n';
}

function serialize(v: string): string {
  // Values are validated: alphanumeric keys/secrets, or canonical PEM (base64, dashes, spaces, newlines).
  if (/^[A-Za-z0-9]+$/.test(v)) return v;
  if (!/^[A-Za-z0-9+/=\- \n]+$/.test(v)) throw new Error('credential contains characters that cannot be stored');
  return `"${v.replace(/\n/g, '\\n')}"`;
}

export class CredentialStore {
  private file: Record<string, string>;
  private readonly overrides: Record<string, string> = {};
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    readonly path = defaultEnvFilePath(),
    processEnv: NodeJS.ProcessEnv = process.env,
    private readonly keyFiles: Partial<Record<CredEnv, string | undefined>> = { testnet: config.live.testnetKeyFile, production: config.live.productionKeyFile },
  ) {
    this.file = parseEnv(readText(this.path)) as Record<string, string>;
    // A managed variable whose process value differs from the file came from the service environment, not the file.
    for (const n of MANAGED) {
      const pv = processEnv[n];
      if (pv !== undefined && pv !== '' && pv !== this.file[n]) this.overrides[n] = pv;
    }
  }

  private values(env: CredEnv) {
    const v: Record<string, string> = {};
    for (const f of FIELDS) {
      const n = varName(env, f);
      const x = this.overrides[n] ?? this.file[n];
      if (x !== undefined && x !== '') v[f] = x;
    }
    return v;
  }

  private conflict(env: CredEnv): string | null {
    if (this.keyFiles[env]) return `${varName(env, 'KEY_FILE')} is set on the server, so the key file is used. Remove it from the server configuration and restart before saving credentials here.`;
    const o = FIELDS.map((f) => varName(env, f)).filter((n) => n in this.overrides);
    if (o.length) return `${o.join(', ')} ${o.length > 1 ? 'are' : 'is'} set in the server's process environment and override${o.length > 1 ? '' : 's'} the .env file. Remove ${o.length > 1 ? 'them' : 'it'} from the service environment and restart before saving credentials here.`;
    return null;
  }

  /** The credentials the scheduler, CLI and checks use for this environment (null = none configured). */
  credentials(env: CredEnv): Credentials | null {
    if (this.keyFiles[env]) return loadCredentials(this.keyFiles[env]);
    const v = this.values(env);
    if (!Object.keys(v).length) return null;
    if (!v.API_KEY) throw new Error(`${varName(env, 'API_KEY')} is missing`);
    return credentialsFromValues({ kind: v.PRIVATE_KEY ? 'Ed25519' : 'HMAC', apiKey: v.API_KEY, apiSecret: v.API_SECRET, privateKey: v.PRIVATE_KEY });
  }

  status(env: CredEnv): CredentialStatus {
    const conflict = this.conflict(env);
    const v = this.values(env);
    const source: CredentialStatus['source'] = this.keyFiles[env] ? 'key-file' : FIELDS.some((f) => varName(env, f) in this.overrides) ? 'process-environment' : Object.keys(v).length ? 'env-file' : null;
    try {
      const c = this.credentials(env);
      return { environment: env, configured: !!c, kind: c?.kind ?? null, source: c ? source : null, conflict, error: null };
    } catch (e) {
      return { environment: env, configured: false, kind: null, source, conflict, error: (e as Error).message };
    }
  }

  /** True if the saved values for env are exactly these (a retried or double-clicked save). */
  matches(env: CredEnv, input: CredentialInput): boolean {
    const c = credentialsFromValues(input).canonical;
    const v = this.values(env);
    return Object.keys(c).length === Object.keys(v).length && Object.entries(c).every(([k, x]) => v[k] === x);
  }

  /** Serialised, verified, atomic replacement of env's credentials in the .env file. */
  save(env: CredEnv, input: CredentialInput): Promise<void> {
    const run = this.queue.then(() => this.saveNow(env, input));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async saveNow(env: CredEnv, input: CredentialInput) {
    const conflict = this.conflict(env);
    if (conflict) throw new Error(conflict);
    const values = credentialsFromValues(input).canonical;
    const target = existsSync(this.path) ? realpathSync(this.path) : this.path;
    const release = await lockFile(`${target}.lock`);
    try {
      const before = readText(target);
      const text = rewriteEnvText(before, env, values);
      // Verify with the parser the server starts with: the saved values read back exactly, nothing else changed.
      const a = parseEnv(before) as Record<string, string>;
      const b = parseEnv(text) as Record<string, string>;
      for (const f of FIELDS) {
        const n = varName(env, f);
        if (b[n] !== values[f]) throw new Error(`${n} would not read back correctly; nothing was saved`);
        delete a[n];
        delete b[n];
      }
      const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
      for (const k of keys) if (a[k] !== b[k]) throw new Error(`saving would change ${k}; nothing was saved`);
      writeAtomic(target, text);
      this.file = parseEnv(text) as Record<string, string>;
      for (const f of FIELDS) {
        const n = varName(env, f);
        if (values[f] !== undefined) process.env[n] = values[f];
        else delete process.env[n];
      }
    } finally {
      release();
    }
  }
}

function writeAtomic(target: string, text: string) {
  const tmp = join(dirname(target), `.${randomBytes(6).toString('hex')}.env.tmp`);
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, target);
  } catch (e) {
    unlinkSync(tmp);
    throw e;
  }
  const d = openSync(dirname(target), 'r');
  try {
    fsyncSync(d);
  } finally {
    closeSync(d);
  }
}

async function lockFile(p: string): Promise<() => void> {
  for (let i = 0; ; i++) {
    try {
      closeSync(openSync(p, 'wx', 0o600));
      return () => {
        try {
          unlinkSync(p);
        } catch {
          /* already gone */
        }
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      try {
        if (Date.now() - statSync(p).mtimeMs > 30_000) unlinkSync(p); // left by a crashed writer
      } catch {
        /* raced with its owner */
      }
      if (i > 200) throw new Error('the .env file is locked by another save; try again');
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}

/** The REST client for an environment from the store; the one construction path for scheduler, CLI and checks. */
export function restFor(env: CredEnv, creds: Credentials | null) {
  return new BinanceSpotRest(env, creds, { recvWindowMs: config.live.recvWindowMs, baseUrl: env === 'testnet' ? config.live.testnetBaseUrl : undefined });
}
