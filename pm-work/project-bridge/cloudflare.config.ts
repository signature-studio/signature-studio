import { bindings, defineConfig, exports, triggers } from "cf/config";

export default defineConfig({
  worker: {
    name: "signature-studio-project-bridge",
    compatibilityDate: "2026-10-01",
    entrypoint: "./src/index.ts",
    workersDev: true,
    exports: {
      ClientErrorBridge: exports.worker(),
    },
    env: {
      KILL_SWITCH_KV: bindings.kv(),
    },
    triggers: [triggers.scheduled({ schedule: "*/2 * * * *" })],
    observability: {
      enabled: true,
      headSamplingRate: 1,
      logs: {
        enabled: true,
        headSamplingRate: 1,
        invocationLogs: true,
        persist: true,
      },
      traces: {
        enabled: true,
        headSamplingRate: 1,
        persist: true,
      },
    },
  },
});
