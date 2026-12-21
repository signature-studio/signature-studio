# 設定ウィンドウの縁: de・es（#2824）の状況

## 結論

- #2824 は未完了。`visual/language-de-edge` と `visual/language-es-edge` の `expectFail: 'new'` は残している。
- 受け入れ `node --test tools/e2e/test` は作業時点の HEAD で 342 件すべて通る（pass 342・fail 0）。印が残っているため通るのであり、縁の判定が通ったことは示さない。
- commit `2a5b2b34` の件名は「expectFail を外す」だが、印は残している。件名の書き換えは履歴の書き換えになるため直していない。PR 本文と件名の `Closes #2824` は、マージ前に `Refs #2824` へ直す必要がある。
- PR 本文は harness が `Closes #2824` を付ける（`tools/harness/format-pr-body.sh:10`）。commit 件名も `(Closes #N)` の形式で harness が付ける（`tools/harness/worker/open-pr.sh:80`）。マージすると #2824 が自動で閉じる。未完了の Issue を閉じないためには、マージ前に PR 本文を `Refs #2824` に直すか、マージ後に Issue を開き直す必要がある。作業者はどちらも変えられない（保護パス）。
- 要件との対応は次の表のとおり。

| 要件 | 状態 | 理由 |
|---|---|---|
| 1. 印を外し、四辺の判定を通す | 未達 | `tools/e2e/test/judge-visual.test.mjs:605` の T-08 が印付き 33 件を固定している。印を 2 件外すと 31 件になり、このテストが失敗する。`tools/e2e/test/` は保護パスで作業者が変えられない。製品も直していない |
| 2. 原因の切り分け（results.profiles）と製品の修正 | 未達 | 切り分けには CI の E2E 実行結果が要る。本作業では E2E を実行していない（L-009）。製品の修正は下記「製品を直す場合の影響」のとおり依頼者の判断が要る |
| 3. 閾値・読み取りを緩めない | 達成 | `EDGE_MIN_CONTRAST`（`tools/e2e/lib/visual.mjs:24`）と `sideReading`（同 :221）を変更していない |
| 4. 他の言語・テーマ・DPR の印を変えない | 達成 | 他のシナリオの `expectFail` を変更していない |

## 要件 1 と 4 が両立しない理由（作業時点の HEAD）

- 印の数: `tools/e2e/scenarios/visual/*-edge.mjs` で `expectFail: 'new'` は 33 件。うち設定ウィンドウ（`visual/edge/tmidiform` と `tmidiform-2`）を測るのは 30 件。
- 言語: de・es のほかに fr・ja・ko・vi・zh の `language-*-edge` も印付きで、同じウィンドウ（`visual/edge/tmidiform`）を測る。ゴールデン `tools/e2e/golden/visual/language.tsv` の `*/settings@dpr1` は 7 言語で同じ sha256 である。このため、製品の描画で de・es の縁を通すと、他 5 言語の縁も通る見込みである（外側の画素はウィンドウの周りの同じ画面から読まれる）。
- その場合、要件 4（他の言語の印を変えない）と、印付きで通ったシナリオを失敗させる規則（`tools/e2e/judge.jq:34-35`、S-03）が衝突する。製品の修正だけでは要件 1 と 4 を同時に満たせない。
- 印の解除と T-08: `tools/e2e/test/judge-visual.test.mjs:605` の `markedNew.length === 33` は、de・es の印を外すと 31 になって失敗する。このファイルは `tools/harness/constants.mjs:37`（`tools/e2e/test/`）の保護パスで、作業者ブランチから変更できない。
- 印を外して commit すると、受け入れは T-08 で失敗し、縁は未達のまま未印になるため、E2E の判定も赤くなる。そのため印は残している。
- 結論: 要件 1 と 4 は、製品の修正（面と背景の差を見た目の判断で決める）、T-08 の件数更新、印の解除（他言語を含む）、ゴールデンの再記録を 1 つの人間マージにまとめる判断が要る。作業者だけでは完了できない。

## 現在の HEAD で確認した事実

| 項目 | 場所 | 内容 |
|---|---|---|
| 印 | `tools/e2e/scenarios/visual/language-de-edge.mjs:37`、`language-es-edge.mjs:37` | `expectFail: 'new'` |
| 固定件数 | `tools/e2e/test/judge-visual.test.mjs:605` | `markedNew.length === 33` |
| 保護 | `tools/harness/constants.mjs:36-37`（`tools/e2e/lib/`・`tools/e2e/test/`）、`:58`（`tools/e2e/judge.jq`） | 作業者ブランチから変更できない |
| 印の強制 | `tools/e2e/judge.jq:34-35` | 印付きのシナリオが `ok == true` なら失敗する（S-03） |
| 判定式 | `tools/e2e/lib/visual.mjs:221`（`sideReading`） | contrast = 面（添字 8〜11 の中央値）− 外側（添字 0〜3 の中央値）。`sharp` は band ≤ 2、frame ≤ 2、\|contrast\| ≥ 20 |
| フレーム | `app/src/engine/desk-gl.ts:205`（`FRAME_PX = 2`）、`:240` | 選択中の設定ウィンドウの 4 辺に 2 device px の暗いフレーム（`vec3(0.04)`）を描く |
| 言語による差 | `tools/e2e/golden/visual/language.tsv:6-15` | de・es・fr・ja・ko・vi・zh の `settings@dpr1` が同じ sha256（`76c383…`）。この sha256 はヘッダに `sha256 (RGB of the rectangle)` と書かれた矩形の RGB バイト列の値なので、記録時点で設定ウィンドウの画素は言語間で同一 |
| 同じウィンドウを測る印付き件数 | `tools/e2e/scenarios/visual/*-edge.mjs` | 印付き 33 件のうち 30 件が設定ウィンドウを測る。29 件は `covers` が `visual/edge/tmidiform`（テーマ 12、DPR 9、言語 7、`window-tmidiform-edge` 1）。1 件は `window-tmidiform-2-edge`（F11、`visual/edge/tmidiform-2`） |
| 比較に使える既存の出力 | `tools/e2e/scenarios/visual/window-tmidiform-edge.mjs:22-27` | 既定の言語で `results.profiles` を出す（#2347）。de・es と同じウィンドウ・同じ 4k-dpr1 |
| `results` の出力 | `tools/e2e/run.mjs:427`、`:611` | シナリオの `results` をそのまま実行結果に入れる |
| PR 本文・commit 件名の `Closes` | `tools/harness/format-pr-body.sh:10`、`tools/harness/worker/open-pr.sh:80` | harness が付ける。作業者は変えられない（保護パス） |

## 原因の切り分け（results.profiles）

- de・es の `results.profiles`（前後の 12 点の輝度）と `results.sides` は、CI の E2E 実行で採取するまで手元にない。この作業環境では `gh` に認証がなく（`GH_TOKEN` 未設定）、CI 成果物を読めなかった。ローカルで E2E を回すことは L-009 により対象外。
- 言語間で設定ウィンドウの画素が同一なので、de・es だけ読み取りが変わる根拠はない。ja・fr・ko・vi・zh も同じ判定になる見込みで、CI の結果で確かめる。
- 比較対象は `visual/window-tmidiform-edge` の `results.profiles`（既定の言語、同じウィンドウ、同じ表示）。ja・fr などの `languageEdge` は `profiles` を出さない（`tools/e2e/lib/` は保護パス）ため、比較対象にならない。
- 切り分けの読み方は次のとおり（`results.sides` と `results.profiles` で見る）。
  - `measuredSides` が 4 未満: 外側が読めない辺がある（ウィンドウが画面の端まで広がっている）。読み取りの範囲を疑う。
  - `contrast` が 20 未満: 面と外側の輝度差が足りない。製品の描画（面の色、外側の影）が原因の候補。ただし読み取り位置が別の面を読んでいる場合も同じ数値になる。
  - `frame` または `band` で落ちた: 縁の描画（`FRAME_PX` のフレーム、ぼかし）を疑う。
  - `contrast` が 20 以上で落ちている: 読み取り側（`sideProfile` の採取位置）を疑う。

## 製品を直す場合の影響

- 設定ウィンドウの描画を変えると、同じウィンドウを測る印付き 30 件の判定が同時に変わる。通るようになったシナリオは S-03 で失敗するため、印は同じ変更で外す必要がある。
- 要件 4 は「他の言語・テーマ・DPR の印を変えない」なので、製品修正と両立しない。依頼者の判断が要る。
- 同じウィンドウを測る印付きシナリオは、言語別（ja・ko・zh・fr・vi を含む）・テーマ別・DPR 別に別 Issue へ分かれている。判定を変える変更は、これらの印の解除と T-08 の件数更新を 1 つの人間マージにまとめる必要がある。
- 設定ウィンドウの描画を変えると `settings@dpr1` のゴールデン（`tools/e2e/golden/visual/language.tsv`）の判定も変わる。再記録の要否を同じ変更で決める。
- 面と背景の差を 20 以上にする方法（面の色、外側の影、縁の色のどれを変えるか）は見た目の判断であり、依頼者が決める。

## 残作業（分割案）

1. 依頼者の判断: 設定ウィンドウの面と背景の差を 20 以上にする方式と、同じウィンドウを測る印付き 30 件の扱い（要件 4 との関係）。
2. GitHub Actions で E2E を実行し、`visual/language-de-edge`・`visual/language-es-edge` の `results.profiles` と `results.sides`、および比較用の `visual/window-tmidiform-edge` の `results.profiles` を成果物として採取する。上の切り分けで原因（製品の描画か読み取りか）を決める。
3. 原因が製品なら製品を直す。同時に保護パスの変更（`tools/e2e/test/judge-visual.test.mjs` の T-08 の件数更新、対象の印の解除、ゴールデンの再記録）を、人間マージで 1 つの変更にまとめる。
4. 原因が読み取りなら、読み取りの修正も保護パス（`tools/e2e/lib/`）の変更になるため、人間マージで行う。
5. `Closes` の扱い: PR 本文と commit 件名は harness が付けるため、マージ前に人手で `Refs #2824` に直すか、マージ後に Issue を開き直す。harness 側を変える場合は保護パスのため人間マージで行う。

## 軽微な事項

- de・es の `run` は、`tools/e2e/lib/visual.mjs` の `languageEdge`（:822）と同じ読み取りに `results.profiles` を足した複製。`DISPLAY_NOTE`（同 :613）は複製していないため、note の文面が他の言語の縁シナリオと異なる。`tools/e2e/lib/` は保護パスのため、共通化は別の変更で行う。
- de・es の合格条件は「四辺すべてに外側がある（`measured === 4`）かつ各辺が sharp」。`languageEdge` の「2 辺以上」より厳しく、要件 1 の四辺の判定に合わせた。
- 前回の測定値（各辺の輝度差など）は現在の HEAD で再現していない。本資料では引用しない。
