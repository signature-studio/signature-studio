#!/usr/bin/env node
// tools/harness-v2/read-endpoint.mjs [--wrangler PATH] [--json] [--export]
// Reads Cloudflare account_id from app/wrangler.jsonc in <20ms (eliminating full `cargo build --release`
// just to run `ss-build endpoint` in app-ci, e2e shards, deploy, and quarantine workflows).
// Writes AWS_ENDPOINT_URL and RUNS_ON_S3_BUCKET_ENDPOINT to $GITHUB_ENV when set (unless --json/--export).
import { appendFileSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ACCOUNT_ID_RE = /"account_id"\s*:\s*"([0-9a-fA-F]{32})"/;

export function parseAccountId(wranglerText) {
  const m = ACCOUNT_ID_RE.exec(String(wranglerText));
  if (!m) throw new Error('read-endpoint: account_id not found in wrangler config');
  return m[1];
}

export function buildEndpoint(accountId) {
  if (!/^[0-9a-fA-F]{32}$/.test(accountId)) {
    throw new Error('read-endpoint: invalid account_id format');
  }
  return `https://${accountId}.r2.cloudflarestorage.com`;
}

export function readEndpoint(wranglerPath = resolve('app', 'wrangler.jsonc')) {
  const text = readFileSync(wranglerPath, 'utf8');
  const accountId = parseAccountId(text);
  const url = buildEndpoint(accountId);
  return { accountId, url };
}

function main(argv) {
  let wranglerPath = resolve('app', 'wrangler.jsonc');
  let mode = 'github-env';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--wrangler' && argv[i + 1]) {
      wranglerPath = resolve(argv[++i]);
    } else if (argv[i] === '--json') {
      mode = 'json';
    } else if (argv[i] === '--export') {
      mode = 'export';
    } else {
      process.stderr.write(`usage: read-endpoint.mjs [--wrangler PATH] [--json|--export]\n`);
      return 2;
    }
  }
  const { url } = readEndpoint(wranglerPath);
  if (mode === 'json') {
    process.stdout.write(`${JSON.stringify({ AWS_ENDPOINT_URL: url, RUNS_ON_S3_BUCKET_ENDPOINT: url })}\n`);
    return 0;
  }
  if (mode === 'export') {
    process.stdout.write(`export AWS_ENDPOINT_URL=${JSON.stringify(url)}\nexport RUNS_ON_S3_BUCKET_ENDPOINT=${JSON.stringify(url)}\n`);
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
