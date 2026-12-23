// Project information is on the Info tab of Settings, not in the File drop-down. The Info page has four TQuickEdit fields and one TQuickMemo
// (features/generated/settings.tsv: settings/control/info-tquickedit-1..4, info-tquickmemo-1), so the counts are exact.
import { defineScenario } from '../../lib/scenario.mjs';
import { controlsOf, engineState, goTab, settingsNow, withSettings } from '../../lib/settings.mjs';

export default defineScenario({
  id: 'file/info-project-info',
  covers: ['file/info/project-info'],
  displays: ['4k-dpr1', '4k-dpr2'],
  ownPage: true,
  async run(ctx) {
    const { guest } = ctx;
    return withSettings(ctx, async () => {
      const sheet = await goTab(guest, 'Info');
      const { t, w } = await settingsNow(guest);
      const title = w?.title ?? '';
      const fields = sheet === null ? 0 : controlsOf(t, sheet, 'TQuickEdit').length;
      const comments = sheet === null ? 0 : controlsOf(t, sheet, 'TQuickMemo').length;
      const state = await engineState(guest);
      return {
        ok: title === 'Settings - Project credits' && fields === 4 && comments === 1 && state === 'engine-idle',
        engineState: state,
        notes: [`F10 > Info: window "${title}", ${fields} project detail fields, ${comments} comments field`],
      };
    });
  },
});
