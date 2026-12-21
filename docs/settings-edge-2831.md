# #2831: DPR 2.06・2.07 の設定窓の縁

## 確認できた原因

現行 HEAD では `tools/e2e/scenarios/visual/dpr-random-2-edge.mjs` は DPR 2.06 のみを実行する。2.07 は `tools/e2e/scenarios/visual/dpr-random-1-edge.mjs` が担当する。両方とも既知失敗マークを維持する。

`app/src/engine/desk-gl.ts` の描画モード 4 は、設定窓の内側の最初の 2 デバイス px を固定色で描き、残りはゲストの色をそのまま描く。`tools/e2e/lib/visual.mjs` の `sideReading` は枠幅・ぼけ幅に加え、枠を含まない外側（添字 0〜3）と内側（添字 8〜11）の輝度中央値の差を独立に判定する。合格には差の絶対値が 20 以上必要。

`tools/e2e/test/visual.test.mjs` に収録された 2.06・2.07 の上辺プロファイルを現行の `sideReading` で再評価した結果:

| 状態 | 外側 6 px | 内側 6 px |
| --- | --- | --- |
| 開く前 | `64 64 64 64 64 54` | `36 54 64 64 64 64` |
| 開いた後 | `64 64 64 64 64 54` | `10 10 67 67 67 67` |

結果は `{ contrast: 3, frame: 2, band: 0, sharp: false }`。外側の 54 は開く前から存在し、枠には加算されない。内側の枠の色だけを輝度 10 から 255 に変えた反実仮想でも、現行判定の結果は同じだった。下位 DPR 1.25・1.5・1.75 の記録でも、枠 2 px・ぼけ 0 px に対して輝度差は 9 で、低コントラストは対象の 2 倍率に固有ではない。これらは収録済みデータの再評価であり、新しいブラウザー実測ではない。

## 製品変更の前提

現行判定のまま合格させるには、枠だけでなく実際に表示される窓面またはその背後の面のコントラストを変える必要がある。外側の輝度 64 は `lift/runtime/ss_desk.h` のウィンドウに覆われていない領域の既定色（`#05070a`）とは異なるため、その定数を変更しても対象画素が変わるとはいえない。

先に、基準とする Windows 側の既定テーマとの比較で、本来と異なる面の色や合成があるかを確認する。色と合成が一致する場合は、製品として既定テーマの窓面または背景のコントラストを変更してよいかを決める。測定値を通すためだけの DPR 別の色変更は行わない（これはエージェントの判断であり、依頼者の指示の明文ではない。`pm-work/ledger/instructions.tsv` の L-053 は 175% などの拡大率の数値を予め用意することを禁じるが、色の DPR 別指定までは禁じていない）。

`visual/diag-tmidiform-top-frame-frac-dpr` は、`dprEdge` と同じ開閉前後の比較で四辺それぞれの開く前後の 12 輝度・中央値・判定内訳を出す。開いた後の枠の添字と位置は #2681 の出力と同じ項目を残している。#2681 の記録は上辺の開いた後の値だけなので、上辺はそのまま比べられる。開く前の輝度は今回の追加で、#2681 の記録にはない。左・右・下の辺は収録されていない。次の GitHub Actions 実測ではこれを使用し、2.06・2.07 の両シナリオで四辺の合格を確認する。1.25・1.5・1.75 は同じ診断の出力を変更前後で比較する。

## 判定と分解（現行 HEAD で確認）

- 2.06・2.07 だけの描画不具合ではない。固定 DPR の縁シナリオ 7 件（`tools/e2e/scenarios/visual/dpr-1-edge.mjs`、`dpr-1-25-edge.mjs`、`dpr-1-5-edge.mjs`、`dpr-1-75-edge.mjs`、`dpr-2-edge.mjs`、`dpr-2-5-edge.mjs`、`dpr-3-edge.mjs`）、乱数 DPR の縁 2 件、テーマの縁、言語の縁、窓の縁も `expectFail: 'new'` を付けている。`tools/e2e/test/judge-visual.test.mjs` の T-08 は「`expectFail: new` が 33 件」を固定している。
- 失敗している判定は枠の太さとぼけではなく、面と外側の輝度差（contrast）である。判定の定数は `tools/e2e/lib/visual.mjs` の `EDGE_MIN_CONTRAST = 20` と `sideReading`、仕様は `tools/e2e/features/visual.tsv` の `visual/edge/tmidiform`。
- 描画側の枠は `app/src/engine/desk-gl.ts` の `FRAME_PX = 2` とモード 4 の固定色 `0.04` で、描画はデバイス px 単位。収録された 2.06 の上辺プロファイルでは枠 2・ぼけ 0 で、枠の要件は既に満たしている。
- 既定テーマの記録値では、面と外側の差は 2.06 で 3、DPR 1.25・1.5・1.75 で 9。外側の輝度 64 が何の面かは収録データからは特定できていない。20 にするには、窓の面か外側の色を変える必要がある。これは全 DPR・全テーマの窓の見た目を変え、`tools/e2e/golden/visual/window.tsv` の `tmidiform@dpr1` などの書き換えを伴う。要件 2（golden の書き換え禁止）と要件 3（1.25〜1.75 の挙動不変）に反する。DPR だけに色を変えれば DPR 別の色調整になり、エージェントの判断として採らない（依頼者の明文の禁止ではない）。
- 外側の輝度は DPR で変わる。`tools/e2e/test/visual.test.mjs` の収録プロファイル（別々の実行の値）では、窓の外側（添字 0〜3 の中央値）は上辺の DPR 1.25〜1.75 で 58、2.06・2.07 で 64、DPR 2 で 74（このとき窓は外側より暗く、差は -7）。左辺の DPR 3 では 7 で、`SS_DESK_BACKGROUND`（`#05070a`、輝度約 7）に近い。外側は一定の既定色ではなく、その DPR でゲストが描いた画素の値である。どの要素かは収録データからは特定できない。
- したがって、この Issue は描画の修正だけでは閉じられない。PM への分解案: 既定テーマの窓の面と外側の色・合成を決める製品判断を別 Issue にする。その判断が出るまで `dpr-random-2-edge` と `dpr-random-1-edge` の `expectFail: 'new'` は外せない。この PR は閉じるキーワード（Closes）ではなく Refs で #2831 を参照する。PR 本文は harness が `Closes` を生成する（`tools/harness/format-pr-body.sh`）ため、その書き換えは保護パスとして人間が行う。

## 受け入れと分解（現行 HEAD で確認）

- 受け入れコマンド `npm --prefix app test && node --test tools/e2e/test` は単体テストだけを実行する。`visual/dpr-random-2-edge` と `visual/dpr-random-1-edge` は実行しない。このコマンドの成功は縁の合格の根拠にならない。
- `tools/e2e/test/visual.test.mjs:69` は 2.06・2.07 の上辺の収録プロファイルを固定しており、`contrast 3, frame 2, band 0, sharp false` を返す。上の表と一致する。
- 収録値では窓の面の輝度は 67 で一定。窓の外側は 1.25〜1.75 で 58、2.06・2.07 で 64、DPR 2 で 74、DPR 3 の左辺で 7 である。7 は `lift/runtime/ss_desk.h` の `SS_DESK_BACKGROUND`（`#05070a`）の輝度に近い。外側がどの画素かは、この収録からは確かめられない。外側が DPR で変わるため、どの DPR でも差を 20 にするには面か外側の色を変える必要がある。
- `tools/e2e/test/judge-visual.test.mjs:605` は `expectFail: new` が 33 件であることを固定している。この変更では件数を変えていない。

### PM への分解

1. 既定テーマの窓面か外側の色を変えるかを決める。全 DPR・全テーマの窓の見た目を変え、`tools/e2e/golden/visual/window.tsv`（`tmidiform@dpr1` など）の書き換えと、1.25〜1.75 の挙動の変更を伴う。要件 2 と 3 に反するため、依頼者の確認が要る。
2. 2.06・2.07 だけ色を変える案は、測定値に合わせる DPR 別の調整になるため採らない。
3. 外側の画素の出所を、`visual/diag-tmidiform-top-frame-frac-dpr` の GitHub Actions 実測で特定する。特定するまで、色の変更先は決められない。
4. 閉じるキーワード。commit `5c58e0b8` の件名に `Closes #2831` が残っており、PR 本文の `Closes` も `tools/harness/format-pr-body.sh:10` が Issue 番号から生成する。作業者の commit では `Refs` に変えられない。この PR は `Refs` 扱いにし、#2831 を再スコープするか閉じないことを人間が決める。
