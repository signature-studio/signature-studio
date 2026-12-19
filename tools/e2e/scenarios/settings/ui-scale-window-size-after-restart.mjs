// settings/ui-scale-window-size-after-restart: settings/value/ui-scale-window-size (uiScaleWindowRun). DPR 1 and 2.
import { defineScenario } from '../../lib/scenario.mjs';
import * as S from '../../lib/settings.mjs';

export default defineScenario({
  id: 'settings/ui-scale-window-size-after-restart',
  covers: ["settings/value/ui-scale-window-size"],
  displays: ["4k-dpr1", "4k-dpr2"],
  async run(ctx) {
    const reloadTrace = [];
    const record = (message) => {
      if (message.worker() && message.type() === 'info' && message.text().startsWith('graceful reload: ')) reloadTrace.push(message.text());
    };
    const browserContext = ctx.page.context();
    browserContext.on('console', record);
    try {
      const out = await S.uiScaleWindowRun(ctx);
      return { ...out, results: { ...out.results, reloadTrace } };
    } finally {
      browserContext.off('console', record);
    }
  },
});
