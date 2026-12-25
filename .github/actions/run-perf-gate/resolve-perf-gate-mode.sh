#!/usr/bin/env bash
# run-perf-gate: fetch trusted origin/main and resolve the C-03 Perf Gate mode (pull_request / merge_group only).
# use_head=true only when tools/perf-gate/ differs from origin/main AND every queued/PR change touching tools/perf-gate/
# (or its transitive runtime deps in merge_group) is authored by a same-repo trusted operator (verified with trusted origin/main tools/harness modules); else false.
# env: GH_TOKEN, GITHUB_REPOSITORY, GITHUB_EVENT_NAME, GITHUB_EVENT_PATH, RUNNER_TEMP, GITHUB_OUTPUT
set -euo pipefail
git -c credential.helper= -c credential.helper='!gh auth git-credential' fetch --no-tags --depth=1 origin +refs/heads/main:refs/remotes/origin/main
use_head=false
drc=0
git -c diff.noprefix=false -c diff.mnemonicPrefix=false -c diff.renames=false -c core.fsmonitor=false -c core.hooksPath=/dev/null -c core.attributesFile=/dev/null \
  diff --no-ext-diff --no-textconv --quiet origin/main HEAD -- tools/perf-gate/ || drc=$?
if [ "$drc" -eq 1 ]; then
  tm="$RUNNER_TEMP/trusted-perf-gate-mode"
  scrub_ref=(env -u GITHUB_OUTPUT -u GITHUB_ENV -u GITHUB_PATH -u GITHUB_STEP_SUMMARY -u GH_TOKEN -u GITHUB_TOKEN)
  trap '"${scrub_ref[@]}" bash tools/harness/setup-trusted-ref.sh cleanup "$tm"' EXIT
  "${scrub_ref[@]}" bash tools/harness/setup-trusted-ref.sh create "$tm" --ref origin/main >/dev/null \
    && TRUSTED_MAIN="$tm" env -u GITHUB_OUTPUT node --input-type=module -e '
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
const tm = process.env.TRUSTED_MAIN, repo = process.env.GITHUB_REPOSITORY || "", evName = process.env.GITHUB_EVENT_NAME || "";
const { TRUSTED_OPERATOR_LOGINS } = await import(pathToFileURL(tm + "/tools/harness/constants.mjs").href);
const { collectQueuePrNumbersUpToHead } = await import(pathToFileURL(tm + "/tools/harness/verify-merge-group.mjs").href);
const ev = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
const same = (p, b) => Boolean(repo) && p && p.isCrossRepository !== true && p.head?.repo?.full_name === repo && p.base?.repo?.full_name === repo && p.base?.ref === b;
const isOp = (p, b) => {
  const r = String(p?.head?.ref ?? "");
  return same(p, b) && TRUSTED_OPERATOR_LOGINS.has(p?.user?.login) && p?.user?.type === "User" && !r.startsWith("agent/issue-") && !r.startsWith("dependabot/");
};
const gh = (a) => execFileSync("gh", a, { encoding: "utf8", maxBuffer: 20e6 });
let nums;
if (evName === "pull_request") {
  const n = Number(ev.pull_request?.number ?? 0);
  if (!isOp(ev.pull_request, "main") || !Number.isInteger(n) || n <= 0) process.exit(1);
  nums = new Set([n]);
} else if (evName === "merge_group") {
  const mg = ev.merge_group ?? {}, sha = String(mg.head_sha ?? ""), base = String(mg.base_ref ?? "refs/heads/main").replace(/^refs\/heads\//, ""), [o, n] = repo.split("/");
  if (!/^[0-9a-f]{40}$/i.test(sha) || base !== "main" || !o || !n) process.exit(1);
  const q =
    "query($o:String!,$n:String!,$b:String!,$c:String){repository(owner:$o,name:$n){"
    + "mergeQueue(branch:$b){entries(first:100,after:$c){pageInfo{hasNextPage endCursor}"
    + "nodes{headCommit{oid}pullRequest{number}}}}}}";
  const all = [];
  let cur = null, found = null;
  for (let i = 0; i < 10; i++) {
    const a = ["api", "graphql", "-F", "o=" + o, "-F", "n=" + n, "-F", "b=" + base, "-f", "query=" + q];
    if (cur) a.push("-F", "c=" + cur);
    const d = JSON.parse(gh(a));
    if (d?.errors?.length || !d?.data?.repository?.mergeQueue?.entries) process.exit(1);
    const e = d.data.repository.mergeQueue.entries;
    all.push(...(e.nodes ?? []));
    const r = collectQueuePrNumbersUpToHead(all, sha);
    if (r.found) { found = r.prNumbers; break; }
    if (!e.pageInfo?.hasNextPage || !e.pageInfo?.endCursor) break;
    cur = e.pageInfo.endCursor;
  }
  nums = new Set(found ?? []);
  const m = /(?:^|\/)pr-(\d+)-/.exec(String(mg.head_ref ?? ""));
  if (m) nums.add(Number(m[1]));
  if (!found || nums.size === 0) process.exit(1);
} else process.exit(1);
const norm = (s) => (typeof s === "string" ? s.trim().replace(/^\.\//, "") : "");
const isPerfGate = (s) => norm(s).startsWith("tools/perf-gate/");
const isPerfDep = (s) => {
  const p = norm(s);
  return (
    p.startsWith("tools/perf-gate/") ||
    p.startsWith("tools/e2e/") ||
    p.startsWith("tools/boot-check/") ||
    p.startsWith("tools/p3-audio-probe/") ||
    p.startsWith("app/scripts/") ||
    p.startsWith("app/shared/") ||
    p === "app/package.json" ||
    p === "app/package-lock.json" ||
    p === "app/wrangler.jsonc" ||
    p === "tools/harness/setup-trusted-ref.sh"
  );
};
let opPerf = false;
for (const num of nums) {
  const pr = JSON.parse(gh(["api", "repos/" + repo + "/pulls/" + num]));
  if (!same(pr, "main")) process.exit(1);
  const files = JSON.parse(execFileSync("jq", ["-s", "[.[][]]"], {
    input: gh(["api", "--paginate", "repos/" + repo + "/pulls/" + num + "/files?per_page=100"]), encoding: "utf8", maxBuffer: 20e6
  }));
  if (!Array.isArray(files) || files.length === 0 || files.length >= 3000 || !Number.isInteger(pr.changed_files) || files.length !== pr.changed_files) process.exit(1);
  const hit = files.some((f) => isPerfGate(f?.filename) || isPerfGate(f?.previous_filename));
  if (isOp(pr, "main")) {
    if (hit) opPerf = true;
  } else if (hit || files.some((f) => isPerfDep(f?.filename) || isPerfDep(f?.previous_filename))) {
    process.exit(1);
  }
}
process.exit(opPerf ? 0 : 1);
' && use_head=true || true
fi
echo "use_head=$use_head" >> "$GITHUB_OUTPUT"
