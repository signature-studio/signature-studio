// tools/harness-v2/constants.mjs : Shared bot, trusted operator identities, and OpenCode model-ref validation across Harness V2 and select-targets.
export const BRIDGE_BOT_LOGIN = 'oc-bridge-for-signature-studio[bot]';
export const WORKER_BOT_LOGIN = 'oc-worker-for-signature-studio[bot]';
export const REVIEW_BOT_LOGIN = 'oc-pm-for-signature-studio[bot]';
export const DEPENDABOT_LOGIN = 'dependabot[bot]';
export const TRUSTED_OPERATOR_LOGINS = new Set(['pycabbage']);
export const MODEL_REF_RE = /^[^\u0000-\u001f\u007f\s/#]+\/[^\u0000-\u001f\u007f\s#]+(?:#[^\u0000-\u001f\u007f\s#]+)?$/;

export function isValidModelRef(model) {
  return typeof model === 'string' && MODEL_REF_RE.test(model);
}
