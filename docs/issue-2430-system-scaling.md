# #2430: Main GUI Scaling の実測と残課題

GitHub Actions のビルド済みバンドルで、Settings → General → Display の Main GUI Scaling を開き、先頭行の `System` を選んで再起動した。再起動後の Settings ウィンドウの寸法と、Debug ログの `Main GUI scaling factor: F (system set to N PPI)` を比較した。寸法はゲストピクセル単位。

| DPR | Debug の DPI | Debug の倍率 | DPI ÷ 96 | Settings の実寸 | DPI ÷ 96 での期待寸法 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1 | 96 | 1 | 1 | 668×900 | 668×900 |
| 1.75 | 168 | 1.75 | 1.75 | 1170×1575 | 1169×1575 |
| 1.7647 | 169 | 1.75 | 1.7604166666666667 | 1170×1575 | 1176×1584 |

DPR 1.7647 の診断は `tools/e2e/scenarios/settings/main-gui-scaling-system.mjs` の `displays` に一時的に `'dpr:1.7647'` を加え、`node tools/e2e/run.mjs --only settings/value/main-gui-scaling-system --displays dpr:1.7647` で再現できる。DPI の照合は通るが、倍率と寸法の照合は通らない。

`app/src/main.ts` の `applyScreenParam` が起動時 DPR を渡し、`lift/runtime/ss_screen.h` の `ss_screen_dpi` が整数 DPI を導く。`lift/runtime/ss_gdc.c` の `GetDeviceCaps` と `lift/runtime/ss_appfile.c` の `GetDpiForMonitor` はこの DPI を返す。#2397 の `guestScreenInfo` は同じ入力から DPI を計算するため、ゲストが採用した倍率の証拠にはならない。今回の Debug ログでは、169 DPI がゲストに届いた後、ゲストが 1.75 倍を採用し、その倍率でウィンドウを描いたことを確認した。

残課題は、同じ DPI を設定したネイティブ版での倍率を比較し、必要ならゲストの System 選択時に倍率を決める処理を特定すること。プリセットやブラウザー側のキャンバス拡縮でこの差を補正していない。
