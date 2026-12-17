import { bindings, defineConfig, exports, triggers } from "cf/config";

export default defineConfig({
  worker: {
    name: "signature-studio-project-bridge",
    compatibilityDate: "2026-10-01",
    entrypoint: "./src/index.ts",
    workersDev: true,
    exports: {
      BridgeStateDO: exports.durableObject({ storage: "sqlite" }),
      ClientErrorBridge: exports.worker(),
    },
    env: {
      BRIDGE_STATE_DO: bindings.durableObject({
        worker: "signature-studio-project-bridge",
        exportName: "BridgeStateDO",
      }),
      KILL_SWITCH_KV: bindings.kv(),
      BRIDGE_STATE_KV: bindings.kv(),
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
