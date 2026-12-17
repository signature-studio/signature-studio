#!/usr/bin/env node
// tools/harness/read-endpoint.mjs [--wrangler PATH] [--endpoint-domain DOMAIN] [--ss-build PATH] [--json] [--export]
// Reads account_id from app/wrangler.jsonc (or CLOUDFLARE_ACCOUNT_ID env) and resolves the storage endpoint domain
// from --endpoint-domain / R2_ENDPOINT_DOMAIN or the canonical template in lift/crates/ss-build/src/main.rs (<20ms,
// zero cargo build and zero vendor host literals in harness scripts).
// Writes AWS_ENDPOINT_URL and RUNS_ON_S3_BUCKET_ENDPOINT to $GITHUB_ENV unless --json/--export.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ACCOUNT_ID_RE = /"account_id"\s*:\s*"([0-9a-fA-F]{32})"/;
const DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i;
const SS_BUILD_ENDPOINT_TEMPLATE_RE = /https:\/\/\{account\}\.([a-z0-9.-]+)/i;

export function parseAccountId(wranglerText) {
  const m = ACCOUNT_ID_RE.exec(String(wranglerText));
  if (!m) throw new Error('read-endpoint: account_id not found in config');
  return m[1];
}

export function resolveEndpointDomain({
  domain = '',
  wranglerPath = resolve('app', 'wrangler.jsonc'),
  ssBuildPath = '',
} = {}) {
  const explicit = String(domain || process.env.R2_ENDPOINT_DOMAIN || '').trim();
  if (explicit) {
    if (!DOMAIN_RE.test(explicit)) throw new Error(`read-endpoint: invalid endpoint domain: ${explicit}`);
    return explicit.toLowerCase();
  }
  const candidates = [
    ssBuildPath,
    resolve(dirname(wranglerPath), '..', 'lift', 'crates', 'ss-build', 'src', 'main.rs'),
    resolve('lift', 'crates', 'ss-build', 'src', 'main.rs'),
  ].filter(Boolean);
  for (const cand of candidates) {
    if (!existsSync(cand)) continue;
    const text = readFileSync(cand, 'utf8');
    const m = SS_BUILD_ENDPOINT_TEMPLATE_RE.exec(text);
    if (m && DOMAIN_RE.test(m[1])) return m[1].toLowerCase();
  }
  throw new Error(
    'read-endpoint: unable to resolve endpoint domain (set R2_ENDPOINT_DOMAIN or provide ss-build/src/main.rs)',
  );
}

export function buildEndpoint(accountId, domain) {
  if (!/^[0-9a-fA-F]{32}$/.test(accountId)) {
    throw new Error('read-endpoint: invalid account_id format');
  }
  const resolvedDomain = String(domain ?? '')
    .trim()
    .toLowerCase();
  if (!DOMAIN_RE.test(resolvedDomain)) {
    throw new Error('read-endpoint: valid endpoint domain is required');
  }
  return `https://${accountId}.${resolvedDomain}`;
}

export function readEndpoint(wranglerPath = resolve('app', 'wrangler.jsonc'), opts = {}) {
  const domain = resolveEndpointDomain({ domain: opts.domain, wranglerPath, ssBuildPath: opts.ssBuildPath });
  const envAccountId = String(process.env.CLOUDFLARE_ACCOUNT_ID ?? '').trim();
  if (/^[0-9a-fA-F]{32}$/.test(envAccountId)) {
    return { accountId: envAccountId, url: buildEndpoint(envAccountId, domain) };
  }
  const text = readFileSync(wranglerPath, 'utf8');
  const accountId = parseAccountId(text);
  return { accountId, url: buildEndpoint(accountId, domain) };
}

function main(argv) {
  let wranglerPath = resolve('app', 'wrangler.jsonc');
  let ssBuildPath = '';
  let domain = '';
  let mode = 'github-env';
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--wrangler' && argv[i + 1]) {
      wranglerPath = resolve(argv[++i]);
    } else if (argv[i] === '--endpoint-domain' && argv[i + 1]) {
      domain = argv[++i];
    } else if (argv[i] === '--ss-build' && argv[i + 1]) {
      ssBuildPath = resolve(argv[++i]);
    } else if (argv[i] === '--json') {
      mode = 'json';
    } else if (argv[i] === '--export') {
      mode = 'export';
    } else {
      process.stderr.write(
        'usage: read-endpoint.mjs [--wrangler PATH] [--endpoint-domain DOMAIN] [--ss-build PATH] [--json|--export]\n',
      );
      return 2;
    }
  }
  const { url } = readEndpoint(wranglerPath, { domain, ssBuildPath });
  if (mode === 'json') {
    process.stdout.write(`${JSON.stringify({ AWS_ENDPOINT_URL: url, RUNS_ON_S3_BUCKET_ENDPOINT: url })}\n`);
    return 0;
  }
  if (mode === 'export') {
    process.stdout.write(
      `export AWS_ENDPOINT_URL=${JSON.stringify(url)}\nexport RUNS_ON_S3_BUCKET_ENDPOINT=${JSON.stringify(url)}\n`,
    );
    return 0;
  }
  const envFile = process.env.GITHUB_ENV;
  if (!envFile) {
    throw new Error('read-endpoint: GITHUB_ENV is not set (pass --json or --export outside Actions)');
  }
  appendFileSync(envFile, `AWS_ENDPOINT_URL=${url}\nRUNS_ON_S3_BUCKET_ENDPOINT=${url}\n`);
  process.stderr.write('read-endpoint: wrote AWS_ENDPOINT_URL and RUNS_ON_S3_BUCKET_ENDPOINT to GITHUB_ENV\n');
  return 0;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err?.message ?? err}\n`);
    process.exitCode = 1;
  }
}
