# Vital のプロジェクト状態保存（#3145）

## 結論

#3145 の要件（Vital のパラメータとプリセットを .flp に保存し、開き直したあとも同じ状態に戻ることを確かめる）は、受け入れコマンド `npm --prefix app test` では満たせない。Issue はブロック中であり、達成とみなしてはならない。

`app/test/unit/vital-state.test.ts` が検査するのは、テストが組み立てた合成 FLP バイト列を判定器 `tools/plugin-run/vital-state.mjs` に通した結果だけである。エンジンの保存も開き直しも通らないため、この緑は要件の証拠ではない。

この PR の本文と commit 題名に `Closes #3145` が付くのは、作業者ではなくハーネスが付けているためである（`tools/harness/format-pr-body.sh` の 10 行目、`tools/harness/worker/open-pr.sh` の 80 行目）。このブランチを `main` にマージすると Issue #3145 が閉じるため、マージ前に PM が扱いを決めること。

## 確認した事実（HEAD の実コードで確認）

- 前提の #3123（Vital を Fruity Wrapper で読み込む）は HEAD の祖先（`25ba27d0`）である。
- `app/src/` と `lift/crates/` に VST 状態を扱う語（`VstW`・`CcnK`・`FBCh`・`getChunk`・`setChunk`）は 0 件である。
- `.flp` の書き出しは実行中のエンジンが行う。ページはエンジンが書き終えたファイルを複製するだけである（`app/src/engine/worker.ts` の 856 行目 `pollSavedFiles`、`app/src/engine/start-state.ts` の 43 行目 `isProjectSave`）。
- `tools/e2e/lib/plugins.mjs` に保存・再読込の処理はない（`save`・`reopen` の語は 0 件）。
- Vital の e2e シナリオ `tools/e2e/scenarios/plugins/external-vital.mjs`（8 行目）と `position-vital.mjs`（9 行目）は `expectFail: '#2242'` である。保存・再読込を検査するシナリオはない。
- 既存の保存・再読込シナリオ `tools/e2e/scenarios/file/z-persist-saved-project.mjs`（12 行目）も `expectFail: 'new'` である。
- `tools/e2e/lib/flow.mjs` は試用版の案内画面 `TInAppShopForm`（13 行目 `SHOP_FORM`）を、178〜188 行目で閉じる。開き直したあとにこの画面が出る原因は、このリポジトリでは切り分けていない。
- `tools/plugin-run/flp.mjs` は .flp を読み、イベント単位で書き戻す（`encodeFlp`、108 行目）。`flp.mjs` と `run.mjs` は `tools/harness/constants.mjs` の `LOCKED_GATING_EXACT_FILES` に入っている。`vital-state.mjs` は入っていない。
- `tools/plugin-run/vital-state.mjs` を参照するのは、当該ユニットテストと同ファイルの CLI だけである。どのゲートからも呼ばれていない。
- 単体テスト（vitest）は実エンジンを動かさず、手で組んだ最小の WASM モジュールを使う（`app/test/unit/sig-engine.test.ts`）。
- エンジンの実行物 `lift/out*/` は `.gitignore` で除外されている。FL Studio のデータは未同梱（`L-127`）である。したがって `npm --prefix app test` の環境では、実エンジンの保存・再読込を実行できない。

## 判定器の制約

- テストが組み立てた合成 FLP を、同じ前提を共有する判定器に通すだけである。書き手（テスト）と読み手（判定器）が同じ固定オフセット（80・84・88・92・108・156）とチャンク種別（53・54）、`VstW`・`CcnK`・`FBCh`・`Vita` の判定語を仮定するため、要件の証拠ではない。
- 上記の値は、実エンジンの出力から切り出したサンプルで検証していない。
- `assertVitalRoundTrip` は、期待したプリセット名と列挙したパラメータだけを比べ、`settings` 全体は比べない。浮動小数点は厳密等価（`!==`）である。
- 判定器はどのゲートからも呼ばれていない。ゲートに組み込むときは、同じ変更で `tools/harness/constants.mjs` の `LOCKED_GATING_EXACT_FILES` に追加し、作業者が判定基準を緩められないようにする。

## 前回 CI の報告について

前回の CI 報告（保存値の `null` の件数、再読込で `TInAppShopForm` が開いたこと など）は、本リポジトリにログも成果物もなく、再現できない。判定の根拠にも本書への転記にも使わない。

## 残件（PM 側での分解案）

1. 受け入れの形を決める。この要件は `npm --prefix app test`（vitest）では、エンジンの保存・再読込を検証できない。e2e（`tools/e2e`）で検証するか、受け入れを変えるかを PM が決める。
2. Vital の外部プラグイン経路（`#2242`）を解く。`external-vital` と `position-vital` の expectFail が解かれるまで、この経路の検証は未接続のままである。
3. 既存の保存・再読込シナリオ `z-persist-saved-project`（`expectFail: 'new'`）を解き、開き直したあとに `TInAppShopForm` が出る原因を切り分ける。
4. Vital の状態を設定して Save As → File → Open → Save As を往復させる e2e を作る。
5. 上の 4 で得た実出力のバイト列を判定器のフィクスチャにし、固定オフセットを実データで検証する。
6. 判定器をゲートに組み込む場合は、同じ変更で `LOCKED_GATING_EXACT_FILES` に追加する。
7. `Closes #3145` の扱いを決める（前述の 2 ファイル）。

## 判定器の使い方（実出力が得られてから）

```sh
node tools/plugin-run/vital-state.mjs saved.flp resaved.flp \
  '{"preset":"<名前>","parameters":{"<パラメータ>":<値>}}'
```

`saved.flp` と `resaved.flp` は、必ず実際の保存先から取得する。入力ファイルで代用しない。
