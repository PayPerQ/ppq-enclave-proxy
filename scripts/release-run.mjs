#!/usr/bin/env node
// Two decisions the Enclave release and fleet refresh workflows make from
// live data, kept here so they can be tested offline.
//
//   wait-clients --repo <owner/name> --pcr0 <hex> --pushed-at <unix seconds> [--timeout <s>]
//       Waits until clients are positively served an accept-list holding the
//       measurement, or fails. Exit 0 = safe to swap.
//   identity --repo <owner/name> [--cutover-run <id>] [--pcr0 <hex>]
//            [--require-cutover-success] --out-dir <dir>
//       Which release a fleet refresh finishes: the identity the release run
//       recorded, checked against the build that produced it. Prints
//       key=value lines for $GITHUB_OUTPUT and leaves PCR.json in out-dir.
//
// Stdlib only, plus the gh CLI for the GitHub API.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PCR0 = /^[0-9a-f]{96}$/;
const SHA = /^[0-9a-f]{40}$/;
const RUN_ID = /^[0-9]{1,20}$/;
export const PIN_URL = 'https://ppq.ai/api/enclave-pin';
export const IDENTITY_ARTIFACT = 'release-identity';
export const IDENTITY_FILE = 'release-identity.json';

// ---------------------------------------------------------------- wait-clients

/** The URL /api/enclave-pin itself reads (utils/server/enclavePinSource.ts in
 * PPQdotAI): no cache-buster, so this sees what the CDN hands the route. */
export const recordUrl = (repo) => `https://raw.githubusercontent.com/${repo}/main/attestation/published-pcr.json`;

/** Swap only on POSITIVE, LIVE evidence that clients accept the measurement.
 *
 * Browsers ask ppq.ai/api/enclave-pin, which reads the record above through
 * GitHub's CDN (cached up to 300 s) and caches it per serverless instance for
 * 60 s; when a refresh fails it keeps serving its last copy as
 * `published-stale` for up to a day, and with no copy at all the build-time
 * `env` value. Only `origin: "published"` is evidence: a stale or env answer
 * listing the old pair is exactly what a swap must not follow.
 *
 * So, every `interval` seconds until `timeout`, a sample counts when the
 * record as the route reads it lists the measurement AND the route answers
 * `published` with the measurement in `accepted`, and only once `minAge`
 * seconds (CDN 300 s + instance 60 s) have passed since the record change
 * reached main: the route is served by many instances, so one fresh answer
 * does not prove the others refreshed. `streak` consecutive counting samples
 * succeed; any other sample resets the count. Time running out fails closed.
 * No fixed wait ever stands in for evidence, and a re-run (the measurement
 * already listed) is held to the same rule. */
export async function waitForClients({
  repo,
  pcr0,
  pushedAt,
  fetchJson,
  now = () => Date.now() / 1000,
  sleep = (s) => new Promise((r) => setTimeout(r, s * 1000)),
  log = console.log,
  timeout = 1200,
  interval = 15,
  minAge = 360,
  streak = 4,
}) {
  if (!PCR0.test(pcr0)) throw new Error('pcr0 must be 96 lowercase hex characters');
  if (!Number.isFinite(pushedAt)) throw new Error('pushed-at must be a unix time');
  const deadline = now() + timeout;
  const lists = (list) => Array.isArray(list) && list.includes(pcr0);
  let run = 0;
  for (let i = 1; ; i++) {
    const record = await fetchJson(recordUrl(repo));
    const pin = await fetchJson(PIN_URL);
    const at = now();
    const age = Math.floor(at - pushedAt);
    const recordOk = lists(record?.accepted_pcr0);
    const pinOk = pin?.origin === 'published' && lists(pin?.accepted);
    // A sample that finished after the deadline does not count, so the wait
    // fails at `timeout` even when the requests themselves are slow.
    const late = at > deadline;
    run = !late && recordOk && pinOk && age >= minAge ? run + 1 : 0;
    log(`[${i}] record=${recordOk} ppq.ai=${pinOk} (origin ${pin?.origin ?? 'unreachable'}) after ${age}s, ${run}/${streak}`);
    if (run >= streak) return { ok: true, samples: i };
    if (late || at + interval > deadline) {
      return {
        ok: false,
        reason: `clients are not positively served ${pcr0.slice(0, 8)} after ${timeout}s (last: record=${recordOk}, ppq.ai origin=${pin?.origin ?? 'unreachable'} listed=${lists(pin?.accepted)}); not swapping`,
      };
    }
    await sleep(interval);
  }
}

async function fetchJsonLive(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(10000), headers: { accept: 'application/json', 'cache-control': 'no-cache' } });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- identity

const baseName = (p) => String(p || '').split('@')[0];

function checkRun(run, { repo, workflow, id }) {
  const problems = [];
  if (String(run?.id) !== String(id)) problems.push(`is not run ${id}`);
  if (baseName(run?.path) !== `.github/workflows/${workflow}`) problems.push(`is not a run of ${workflow} (${run?.path})`);
  if (run?.head_branch !== 'main') problems.push(`ran on ${run?.head_branch}, not main`);
  if (run?.repository?.full_name !== repo || (run?.head_repository && run.head_repository.full_name !== repo)) problems.push(`is not from ${repo}`);
  if (problems.length) throw new Error(`run ${id} ${problems.join('; ')}`);
}

/** The release a fleet refresh finishes, bound end to end: the release run
 * recorded {pcr0, source, build_run} in its `release-identity` artifact only
 * after it saw the host run that measurement; that run must be an Enclave
 * release run on main; the build run must be an Enclave build on main of
 * exactly that source, successful, whose PCR.json measures that PCR0.
 *
 * With no `cutoverRun` (a refresh started by hand) it looks for the newest
 * release run on main whose identity names `pcr0` and whose cutover job
 * succeeded, and fails rather than pick one that does not match. */
export function resolveIdentity({ repo, cutoverRun, pcr0, requireCutoverSuccess = false, outDir, api, download, searchLimit = 30 }) {
  if (cutoverRun && !RUN_ID.test(String(cutoverRun))) throw new Error(`cutover_run must be a run id (got "${cutoverRun}")`);
  if (pcr0 && !PCR0.test(pcr0)) throw new Error('pcr0 must be 96 lowercase hex characters');
  fs.mkdirSync(outDir, { recursive: true });

  const verify = (id) => {
    const run = api(`repos/${repo}/actions/runs/${id}`);
    checkRun(run, { repo, workflow: 'enclave-cutover.yml', id });
    const dir = fs.mkdtempSync(path.join(outDir, `cutover-${id}-`));
    if (!download(id, IDENTITY_ARTIFACT, dir)) throw new Error(`run ${id} has no ${IDENTITY_ARTIFACT} artifact: it never verified a swap`);
    const ident = JSON.parse(fs.readFileSync(path.join(dir, IDENTITY_FILE), 'utf8'));
    if (!PCR0.test(ident.pcr0 || '') || !SHA.test(ident.source || '') || !RUN_ID.test(String(ident.build_run || '')) || String(ident.cutover_run) !== String(id)) {
      throw new Error(`run ${id}: malformed ${IDENTITY_FILE}`);
    }
    if (pcr0 && ident.pcr0 !== pcr0) throw new Error(`run ${id} released ${ident.pcr0.slice(0, 8)}, not ${pcr0.slice(0, 8)}`);
    if (requireCutoverSuccess) {
      const jobs = api(`repos/${repo}/actions/runs/${id}/jobs?per_page=100`).jobs || [];
      if (!jobs.some((j) => j.name === 'cutover' && j.conclusion === 'success')) throw new Error(`run ${id}: its cutover job did not succeed`);
    }
    const build = api(`repos/${repo}/actions/runs/${ident.build_run}`);
    checkRun(build, { repo, workflow: 'enclave-build.yml', id: ident.build_run });
    if (build.head_sha !== ident.source) throw new Error(`build ${ident.build_run} built ${build.head_sha?.slice(0, 7)}, not ${ident.source.slice(0, 7)}`);
    if (build.conclusion !== 'success') throw new Error(`build ${ident.build_run} ended ${build.conclusion}`);
    const pcrDir = fs.mkdtempSync(path.join(outDir, `build-${ident.build_run}-`));
    if (!download(ident.build_run, 'PCR.json', pcrDir)) throw new Error(`build ${ident.build_run} has no PCR.json artifact`);
    const pcrFile = path.join(pcrDir, 'PCR.json');
    if (JSON.parse(fs.readFileSync(pcrFile, 'utf8')).PCR0 !== ident.pcr0) throw new Error(`build ${ident.build_run} does not measure ${ident.pcr0.slice(0, 8)}`);
    return {
      pcr0: ident.pcr0,
      source: ident.source,
      build_run: String(ident.build_run),
      cutover_run: String(id),
      cutover_date: String(run.run_started_at || '').slice(0, 10),
      pcr_json: pcrFile,
    };
  };

  if (cutoverRun) return verify(cutoverRun);
  if (!pcr0) throw new Error('a refresh by hand needs the running pcr0 to find its release run');
  const runs = api(`repos/${repo}/actions/workflows/enclave-cutover.yml/runs?branch=main&per_page=${searchLimit}`).workflow_runs || [];
  const tried = [];
  for (const run of runs) {
    try {
      return verify(run.id);
    } catch (err) {
      tried.push(`${run.id}: ${err.message}`);
    }
  }
  throw new Error(
    [`no Enclave release run on main recorded ${pcr0.slice(0, 8)} with a successful cutover; pass cutover_run explicitly`, ...tried.slice(0, 10).map((t) => `  ${t}`)].join('\n'),
  );
}

function ghApi(p) {
  return JSON.parse(execFileSync('gh', ['api', p], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
}

function ghDownload(repo) {
  return (id, name, dir) => {
    try {
      execFileSync('gh', ['run', 'download', String(id), '-R', repo, '-n', name, '-D', dir], { stdio: ['ignore', 'pipe', 'pipe'] });
      return true;
    } catch {
      return false;
    }
  };
}

// ---------------------------------------------------------------- main

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i].replace(/^--/, '');
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) args[key] = true;
    else args[key] = argv[++i];
  }
  return args;
}

export async function main(argv) {
  const [command, ...rest] = argv;
  const args = parseArgs(rest);
  try {
    if (command === 'wait-clients') {
      const r = await waitForClients({
        repo: args.repo,
        pcr0: String(args.pcr0 || ''),
        pushedAt: Number(args['pushed-at']),
        timeout: args.timeout ? Number(args.timeout) : undefined,
        fetchJson: fetchJsonLive,
      });
      if (!r.ok) {
        console.log(`::error::${r.reason}`);
        return 1;
      }
      console.log('clients are served the new list');
      return 0;
    }
    if (command === 'identity') {
      const r = resolveIdentity({
        repo: args.repo,
        cutoverRun: typeof args['cutover-run'] === 'string' ? args['cutover-run'] : '',
        pcr0: typeof args.pcr0 === 'string' ? args.pcr0 : '',
        requireCutoverSuccess: !!args['require-cutover-success'],
        outDir: args['out-dir'],
        api: ghApi,
        download: ghDownload(args.repo),
      });
      for (const [k, v] of Object.entries(r)) console.log(`${k}=${v}`);
      return 0;
    }
    console.error('usage: node scripts/release-run.mjs <wait-clients|identity> …');
    return 2;
  } catch (err) {
    console.error(`error: ${err.message}`);
    return 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  process.exitCode = await main(process.argv.slice(2));
}
