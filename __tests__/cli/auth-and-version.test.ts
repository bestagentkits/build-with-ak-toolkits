import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CliContext } from '../../src/cli/context';
import { buildProgram } from '../../src/cli/main';
import { handleCommandError } from '../../src/cli/error-handler';
import { EXIT_CODES } from '../../src/cli/exit-codes';
import { OutputWriter, type OutputSink } from '../../src/cli/output';
import { BuildWithAkAuthError } from '../../src/client/errors';

const root = resolve(__dirname, '../..');
const DELEGATED_TOKEN = 'delegated_test_token_value_0123456789';
const packageVersion = (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string }).version;
const quietOutput = () => {
  const sink: OutputSink = { stdout: () => {}, stderr: () => {} };
  return new OutputWriter({ json: true, sink });
};

describe('CLI auth resolution', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bwak-auth-'));
    vi.stubEnv('AGENTKIT_API_KEY', '');
    vi.stubEnv('AGENTKIT_ACCESS_TOKEN', '');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it('throws an auth error when no API key is set, which maps to exit code 3', () => {
    const ctx = new CliContext({ cwd: dir, output: quietOutput() });
    let caught: unknown;
    try {
      ctx.resolveCredential();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(BuildWithAkAuthError);
    expect((caught as Error).message).toContain('AGENTKIT_API_KEY');
    expect(handleCommandError(quietOutput(), caught)).toBe(EXIT_CODES.AUTH_ERROR);
    expect(() => ctx.resolveCredential()).toThrow(BuildWithAkAuthError);
  });

  it('uses a delegated access token from AGENTKIT_ACCESS_TOKEN when no API key is set', () => {
    vi.stubEnv('AGENTKIT_ACCESS_TOKEN', DELEGATED_TOKEN);
    const ctx = new CliContext({ cwd: dir, output: quietOutput() });
    expect(ctx.resolveCredential()).toEqual({ delegatedAccessToken: DELEGATED_TOKEN });
  });

  it('prefers an explicit --api-key or AGENTKIT_API_KEY over the delegated token', () => {
    vi.stubEnv('AGENTKIT_ACCESS_TOKEN', DELEGATED_TOKEN);
    expect(new CliContext({ cwd: dir, apiKey: 'ck_live_flag', output: quietOutput() }).resolveCredential())
      .toEqual({ apiKey: 'ck_live_flag' });
    vi.stubEnv('AGENTKIT_API_KEY', 'ck_live_env');
    expect(new CliContext({ cwd: dir, output: quietOutput() }).resolveCredential())
      .toEqual({ apiKey: 'ck_live_env' });
  });

  it('treats a blank API key as unset so the delegated token is used', () => {
    vi.stubEnv('AGENTKIT_ACCESS_TOKEN', `  ${DELEGATED_TOKEN}\n`);
    vi.stubEnv('AGENTKIT_API_KEY', '   ');
    expect(new CliContext({ cwd: dir, apiKey: '', output: quietOutput() }).resolveCredential())
      .toEqual({ delegatedAccessToken: DELEGATED_TOKEN });
  });

  it('falls back to AGENTKIT_API_KEY when --api-key is empty and trims it', () => {
    vi.stubEnv('AGENTKIT_API_KEY', ' ck_live_env ');
    expect(new CliContext({ cwd: dir, apiKey: '', output: quietOutput() }).resolveCredential())
      .toEqual({ apiKey: 'ck_live_env' });
  });

  it.each([
    ['AGENTKIT_ACCESS_TOKEN', 'tok\u0007en-secret-value'],
    ['AGENTKIT_ACCESS_TOKEN', 'tok\r\nInjected: header-secret-value'],
    ['AGENTKIT_API_KEY', 'ck_live_has space-secret-value'],
  ])('rejects a %s value with invalid characters with exit 3, naming the source but not the value', (name, value) => {
    vi.stubEnv(name, value);
    let caught: unknown;
    try {
      new CliContext({ cwd: dir, output: quietOutput() }).resolveCredential();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(BuildWithAkAuthError);
    const message = (caught as Error).message;
    expect(message).toContain(name);
    expect(message).not.toContain('secret-value');
    expect(handleCommandError(quietOutput(), caught)).toBe(EXIT_CODES.AUTH_ERROR);
  });

  it('reports the package.json version', () => {
    expect(buildProgram().version()).toBe(packageVersion);
  });
});

describe('CLI auth process behaviour', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'bwak-auth-proc-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  function run(args: string[], env: Record<string, string>) {
    // Stub fetch in the child so no request leaves the machine; record what would be sent.
    const loader = join(dir, 'upstream.cjs');
    writeFileSync(loader, `const fs = require('node:fs'); globalThis.fetch = async (url, init) => {
      fs.writeFileSync(${JSON.stringify(join(dir, 'request.json'))}, JSON.stringify({url, headers: init.headers}));
      return Response.json({ listings: [], total: 0, limit: 20, offset: 0, quota: { limit: 1, used: 0, remaining: 1, freeSlots: 1, purchasedSlots: 0, unlimited: false } });
    };`);
    return spawnSync(process.execPath, [
      '--require', loader, '--import', pathToFileURL(join(root, 'node_modules/tsx/dist/loader.mjs')).href,
      join(root, 'src/cli/main.ts'), ...args,
    ], {
      cwd: dir, encoding: 'utf8', timeout: 15000,
      env: { ...process.env, AGENTKIT_API_KEY: '', AGENTKIT_ACCESS_TOKEN: '', AGENTKIT_ENV: '', NODE_OPTIONS: '', ...env },
    });
  }

  function recordedRequest(): { url: string; headers: Record<string, string> } {
    return JSON.parse(readFileSync(join(dir, 'request.json'), 'utf8')) as { url: string; headers: Record<string, string> };
  }

  it('exits 3 with an auth envelope when no credential is set', () => {
    const result = run(['listings', '--json', '--env', 'staging'], {});
    expect(result.status).toBe(EXIT_CODES.AUTH_ERROR);
    const envelope = JSON.parse(result.stdout) as { ok: boolean; error: { code: string; message: string } };
    expect(envelope.ok).toBe(false);
    expect(envelope.error.code).toBe('AUTH_FAILED');
    expect(envelope.error.message).toContain('AGENTKIT_API_KEY');
  });

  it('sends the delegated token as a Bearer credential and never prints it', () => {
    const result = run(['listings', '--json', '--env', 'staging'], { AGENTKIT_ACCESS_TOKEN: DELEGATED_TOKEN });
    expect(result.status).toBe(0);
    const request = recordedRequest();
    expect(new URL(request.url).origin).toBe('https://staging.agentkit.best');
    expect(request.headers.Authorization).toBe(`Bearer ${DELEGATED_TOKEN}`);
    expect(request.headers['x-api-key']).toBeUndefined();
    expect(result.stdout).not.toContain(DELEGATED_TOKEN);
    expect(result.stderr).not.toContain(DELEGATED_TOKEN);
  });

  it('refuses a delegated token with a control character before any request and never prints it', () => {
    const malformed = `${DELEGATED_TOKEN}\u0001tail`;
    const result = run(['listings', '--json', '--env', 'staging'], { AGENTKIT_ACCESS_TOKEN: malformed });
    expect(result.status).toBe(EXIT_CODES.AUTH_ERROR);
    expect(existsSync(join(dir, 'request.json'))).toBe(false);
    expect(result.stdout).not.toContain(DELEGATED_TOKEN);
    expect(result.stderr).not.toContain(DELEGATED_TOKEN);
    const envelope = JSON.parse(result.stdout) as { error: { code: string; message: string } };
    expect(envelope.error.code).toBe('AUTH_FAILED');
    expect(envelope.error.message).toContain('AGENTKIT_ACCESS_TOKEN');
  });

  it('mentions AGENTKIT_ACCESS_TOKEN in --help', () => {
    const result = run(['--help'], {});
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('AGENTKIT_ACCESS_TOKEN');
  });

  it('sends an explicit API key instead of the delegated token', () => {
    const result = run(
      ['listings', '--json', '--env', 'staging', '--api-key', 'ck_live_explicit_key'],
      { AGENTKIT_ACCESS_TOKEN: DELEGATED_TOKEN },
    );
    expect(result.status).toBe(0);
    const request = recordedRequest();
    expect(request.headers['x-api-key']).toBe('ck_live_explicit_key');
    expect(request.headers.Authorization).toBeUndefined();
  });

  it('prints the package.json version for --version', () => {
    const result = run(['--version'], {});
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe(packageVersion);
  });
});
