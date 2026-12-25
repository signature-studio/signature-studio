#!/usr/bin/env bash
# run-perf-gate: execute the always-on L-105 performance regression gate.
# pull_request / merge_group (unless C-03 trusted-operator HEAD mode): tools/perf-gate/run.mjs + its deps run from a detached origin/main worktree.
# Otherwise (push / trusted-operator HEAD mode): execute the checkout's tools/perf-gate/run.mjs; HEAD mode still enforces origin/main eval.mjs (including independent calibrateCpu) & baseline.json.
# env: PERF_GATE_USE_HEAD, PW_CACHE_HIT, GITHUB_EVENT_NAME, GITHUB_STEP_SUMMARY, RUNNER_TEMP
set -euo pipefail
PERF_GATE_USE_HEAD=${PERF_GATE_USE_HEAD:-}
PW_CACHE_HIT=${PW_CACHE_HIT:-}
scrub=(env -u GITHUB_OUTPUT -u GITHUB_ENV -u GITHUB_PATH -u GITHUB_STEP_SUMMARY -u GH_TOKEN -u GITHUB_TOKEN)
is_pr_or_mg=false
if [ "${GITHUB_EVENT_NAME:-}" = "pull_request" ] || [ "${GITHUB_EVENT_NAME:-}" = "merge_group" ]; then
  is_pr_or_mg=true
fi
rm -f "$RUNNER_TEMP/perf-gate.json"
if [ "$is_pr_or_mg" = "true" ] && [ "$PERF_GATE_USE_HEAD" != "true" ]; then
  git rev-parse --verify origin/main^{commit} >/dev/null
  tm="$RUNNER_TEMP/trusted-perf"
  trap 'bash tools/harness/setup-trusted-ref.sh cleanup "$tm"' EXIT
  bash tools/harness/setup-trusted-ref.sh create "$tm" --ref origin/main >/dev/null
  "${scrub[@]}" npm ci --prefix "$tm/app"
  "${scrub[@]}" npm ci --prefix "$tm/tools/e2e"
  if [ "$PW_CACHE_HIT" != "true" ]; then
    "${scrub[@]}" npx --prefix "$tm/tools/e2e" playwright install chromium
  fi
  mkdir -p "$tm/lift/out-app"
  rm -rf "$tm/app/dist" "$tm/app/worker" "$tm/lift/out-app/bundle" "$tm/lift/out-app/host"
  ln -s "$PWD/app/dist" "$tm/app/dist"
  ln -s "$PWD/app/worker" "$tm/app/worker"
  ln -s "$PWD/lift/out-app/bundle" "$tm/lift/out-app/bundle"
  ln -s "$PWD/lift/out-app/host" "$tm/lift/out-app/host"
  "${scrub[@]}" node "$tm/tools/perf-gate/run.mjs" --summary "$GITHUB_STEP_SUMMARY" --out "$RUNNER_TEMP/perf-gate.json"
else
  trusted_eval=""
  trusted_base=""
  trusted_scale=""
  if [ "$is_pr_or_mg" = "true" ] && [ "$PERF_GATE_USE_HEAD" = "true" ]; then
    echo "run-perf-gate: executing trusted-operator HEAD tools/perf-gate (C-03 verified)"
    git rev-parse --verify origin/main^{commit} >/dev/null
    trusted_eval="$RUNNER_TEMP/trusted-perf-eval.mjs"
    trusted_base="$RUNNER_TEMP/trusted-perf-baseline.json"
    trap 'rm -f "$trusted_eval" "$trusted_base"' EXIT
    git show origin/main:tools/perf-gate/eval.mjs > "$trusted_eval"
    git show origin/main:tools/perf-gate/baseline.json > "$trusted_base"
  fi
  "${scrub[@]}" npm ci --prefix app
  "${scrub[@]}" npm ci --prefix tools/e2e
  if [ "$PW_CACHE_HIT" != "true" ]; then
    "${scrub[@]}" npx --prefix tools/e2e playwright install chromium
  fi
  if [ "$is_pr_or_mg" = "true" ] && [ "$PERF_GATE_USE_HEAD" = "true" ]; then
    trusted_scale=$("${scrub[@]}" TRUSTED_EVAL="$trusted_eval" TRUSTED_BASELINE="$trusted_base" \
      node --input-type=module -e '
import fs from "node:fs";
import { pathToFileURL } from "node:url";
const { calibrateCpu } = await import(pathToFileURL(process.env.TRUSTED_EVAL).href);
const baseline = JSON.parse(fs.readFileSync(process.env.TRUSTED_BASELINE, "utf8"));
process.stdout.write(String(calibrateCpu(baseline.calibration).cpuScale));
')
  fi
  "${scrub[@]}" node tools/perf-gate/run.mjs --summary "$GITHUB_STEP_SUMMARY" --out "$RUNNER_TEMP/perf-gate.json"
  if [ "$is_pr_or_mg" = "true" ] && [ "$PERF_GATE_USE_HEAD" = "true" ]; then
    "${scrub[@]}" TRUSTED_EVAL="$trusted_eval" TRUSTED_BASELINE="$trusted_base" TRUSTED_SCALE="$trusted_scale" PERF_OUT="$RUNNER_TEMP/perf-gate.json" \
      node --input-type=module -e '
import fs from "node:fs";
import { pathToFileURL } from "node:url";
const { evaluatePerfReport } = await import(pathToFileURL(process.env.TRUSTED_EVAL).href);
const baseline = JSON.parse(fs.readFileSync(process.env.TRUSTED_BASELINE, "utf8"));
const payload = JSON.parse(fs.readFileSync(process.env.PERF_OUT, "utf8"));
if (!payload || typeof payload.measured !== "object" || !payload.measured) {
  process.stderr.write("run-perf-gate: trusted judge rejected missing measured payload\n");
  process.exit(1);
}
if (payload.error != null) {
  process.stderr.write(`run-perf-gate: trusted judge rejected error payload: ${String(payload.error)}\n`);
  process.exit(1);
}
if (typeof payload.report?.softwareRenderer !== "boolean") {
  process.stderr.write("run-perf-gate: trusted judge rejected missing boolean report.softwareRenderer\n");
  process.exit(1);
}
if (payload.softwareRenderer !== undefined && payload.softwareRenderer !== payload.report.softwareRenderer) {
  process.stderr.write("run-perf-gate: trusted judge rejected conflicting softwareRenderer flags\n");
  process.exit(1);
}
if (payload.report?.pass !== true) {
  process.stderr.write("run-perf-gate: trusted judge rejected non-passing report.pass\n");
  process.exit(1);
}
const cpuScale = Number(process.env.TRUSTED_SCALE);
if (!Number.isFinite(cpuScale) || cpuScale <= 0) {
  process.stderr.write("run-perf-gate: trusted judge rejected invalid pre-run cpuScale\n");
  process.exit(1);
}
const report = evaluatePerfReport(payload.measured, baseline, {
  softwareRenderer: payload.report.softwareRenderer,
  cpuScale,
});
if (!report.pass) {
  const details = report.failures.map((f) => `${f.group}.${f.name}: ${f.reason}`).join("; ");
  process.stderr.write(`run-perf-gate: trusted origin/main judge FAILED (${report.failedChecks}/${report.totalChecks}, cpuScale=${cpuScale}x): ${details}\n`);
  process.exit(1);
}
process.stderr.write(`run-perf-gate: trusted origin/main judge PASSED (${report.passedChecks}/${report.totalChecks}, cpuScale=${cpuScale}x)\n`);
'
  fi
fi
