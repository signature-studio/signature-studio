# #2825: 言語 fr・vi の設定ウィンドウの縁（診断と停止理由）

## 結論

- 結論は blocked。`visual/language-fr-edge` と `visual/language-vi-edge` の `expectFail: 'new'` は残す。要件 1（印を外す）は満たせない。
- 印を外すと、保護パスの `tools/e2e/test/judge-visual.test.mjs` の T-08（`visual edge inventory`）が落ちる。印は 33 件に固定されており、2 件外すと 31 件になる。HEAD `75a13524` で印を一時的に外して `node --test --test-name-pattern "T-08 visual edge inventory" tools/e2e/test/judge-visual.test.mjs` を実行し、`31 !== 33` で落ちることを再確認した（ファイルは `git checkout` で戻した）。

```text
✖ T-08 visual edge inventory: 33 carry expectFail: new, theme-veela-edge tracks #2074, and 3 live-verified scenarios remain unmarked (22.128487ms)
  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:
  31 !== 33
```

- 印を残した現在の HEAD では、受け入れコマンド `node --test tools/e2e/test` が 342 件すべて通る（pass 342、fail 0）。通ることは要件 1・2 の達成を意味しない。
- 印は fr・vi だけでなく、他の言語・テーマ・dpr・ウィンドウの縁にも付いている（下の「印の範囲」）。原因が言語固有とは限らない。
- 要件 2（原因の切り分け）は未解決。診断として `results.profiles` を足したが、CI の結果がない。L-009 によりローカルでは実測しない。

## 要件ごとの状況

| 要件 | 状況 |
| --- | --- |
| 1. expectFail を外す | 未達。T-08 が落ちるため、保護パスの変更なしには外せない。 |
| 2. 原因の切り分け | 未解決。`results.profiles` の診断は足したが、CI の結果がない。 |
| 3. 閾値・読み取りを緩めない | 守った。`edgeReadings` と `sideReading` は locked のまま使う。 |
| 4. 他のシナリオの expectFail は変えない | 守った。 |

## 印の範囲（この HEAD）

`tools/e2e/scenarios/visual/*-edge.mjs` の 37 件（`cursor-window-edge.mjs` は T-08 の対象外）の内訳は次のとおり。

| 区分 | 件数 | 対象 |
| --- | --- | --- |
| `expectFail: 'new'` | 33 | 言語 7（de・es・fr・ja・ko・vi・zh）、dpr 9、テーマ 12、ウィンドウ 5（`window-tmidiform-edge` などの設定窓を含む） |
| `expectFail: '#2074'` | 1 | `theme-veela-edge` |
| 印なし | 3 | `window-right-click-channel-rack-edge`・`window-right-click-mixer-edge`・`window-tedgebrowser-edge` |

fr・vi を除く 31 件（言語 5、dpr 9、テーマ 12、ウィンドウ 5）が同じ原因で落ちているかは、この文書では確認していない。原因が共通なら、fr・vi だけを直しても残りは落ちたままになる。分割の単位は言語ではなく原因である。

## 判定基準の出典

- `tools/e2e/features/visual.tsv:15`（`visual/edge/tmidiform`）: 各辺のコントラスト 20 以上、フレーム 2 device px 以下、ソフトな帯なし。
- `tools/e2e/lib/visual.mjs:218` の注記は、既定テーマの TMIDIForm の縁のコントラストが約 3〜9 と書く。判定側の注記で、この HEAD では再測定していない。
- `tools/e2e/scenarios/visual/language-fr-edge.mjs:2` の注記（#1496 の実行、2026-11-26）は、上辺が 3 device px のフレームを読むと書く。この実行は、この HEAD で確かめていない。

## 確認したコード（この HEAD）

以下は場所の確認だけであり、描画の原因の結論ではない。

- `app/src/engine/worker.ts:999` の `updateContrastFrames` は、`class "TMIDIForm"` のウィンドウをフレーム描画の対象（`contrastFrameLids`、同ファイル 995 行で宣言）にする。
- `app/src/engine/desk-gl.ts:205` の `FRAME_PX = 2`。同ファイル 221 行の mode 4 は、選択された設定ウィンドウの四辺に 2 device px のフレームを描く（240 行）。フレームの色は `vec3(0.04)`。
- `lift/runtime/ss_desk.c:977` は `sc.background` に `SS_DESK_BACKGROUND_R/G/B` を書く。その値は `lift/runtime/ss_desk.h:36-38` で 5, 7, 10（`tools/e2e/lib/visual.mjs:50` の輝度 `0.299R + 0.587G + 0.114B` で約 7）。

過去の試行の記述（既定テーマの配色が原因という断定や、輝度の実測表）は、出典の run ID がなく、この HEAD で再現していないため引用しない（AGENTS.md の「過去の調査資料は現在の HEAD で確かめずに引用しない」）。

## 次に必要なこと

1. CI で次を実行し、`results.profiles` と `results.sides` で原因を切り分ける。
   `node tools/e2e/run.mjs --area visual --only visual/language-fr-edge,visual/language-vi-edge,visual/language-de-edge,visual/window-tmidiform-golden --displays 4k-dpr1`
2. 原因が既定テーマの配色なら、配色を変えるかどうかは依頼者が決める。配色を変えると `visual/window-tmidiform-golden`（`expectFail: null`、CI でゲート）の画像も変わり、再記録は GitHub Actions で行う（L-009）。
3. 印を外す変更では、T-08 の件数と未印の一覧を同じ変更で更新する。`tools/e2e/test/` は保護パスなので、人間のマージが要る。
4. マージ前に人間が直すこと。
   - PR 本文は `tools/harness/format-pr-body.sh:10` が `Closes #2825` を生成する。PR タイトルは Issue の題名（`tools/harness/worker/open-pr.sh:59`）。どちらも作業者からは変えられない。blocked のまま保つには、本文を `Refs #2825` へ直す。
   - コミット `75a13524` の件名は「expectFail を外す」と `Closes #2825` を含むが、そのコミットは印を外していない。`agent/issue-2825` は push 済みのため、作業者は履歴を書き換えない。squash する場合は件名を直す。
5. PM の前提分解の候補: (a) 印の範囲の共通原因の確定（上の 1）、(b) 既定テーマの配色判断と golden の再記録（上の 2）、(c) 印の削除と T-08 の件数の同時更新（上の 3）。fr・vi の印は (a)〜(c) が済んでから外す。

## 運用上の注意

- `_language-edge-profiles.mjs` は `languageEdge`（`tools/e2e/lib/visual.mjs:822`）と同じ判定（`edgeReadings(...).sharp`）を使う。ラッパーは複製しているため、片方を変えるときは両方を変える。notes は `result()` が前置する `DISPLAY_NOTE` を含まない。同期を検査するテストは `tools/e2e/test/`（保護パス）に置く必要があるため、この変更では足していない。
- `tools/e2e/run.mjs` は `_` で始まるファイルをシナリオとして読まない（78 行）。
