# Sytrus の設定ウィンドウの縁（#2921）

## 結論

この Issue は作業者の変更だけでは完了しない。`node --test tools/e2e/test` は通るが、それは `visual/theme-sytrus-edge` の `expectFail: 'new'` が残っているためであり、要件（expectFail を外し、判定どおりに縁を描く）は満たしていない。

外すには次の 3 つが揃う必要がある。いずれも作業者の範囲外である。

1. 配色の判断（人間）: 四辺の輝度差（左 7・右 1・上 7・下 7、基準 20 以上）を満たすには、ウィンドウの内側か外側（デスク）の配色を変える必要がある。FL の見た目に関わるため作業者は決められない。判定の閾値は緩めない。
2. 保護パスの変更（人間）: `tools/e2e/test/judge-visual.test.mjs` の T-08（605 行目の `assert.equal(markedNew.length, 33)`）を同じ PR で更新する必要がある。`tools/e2e/test/` は `tools/harness/constants.mjs` の `LOCKED_GATING_PREFIXES`（37 行目）に含まれ、作業者ブランチからは編集が拒否される。現行 HEAD で `expectFail: 'new',` の 1 行だけを一時的に外して `judge-visual.test.mjs` を実行すると、T-08 が `32 !== 33` で失敗する（確認後、元に戻した）。
3. 実測（GitHub Actions、L-009）: visual レーンで `visual/diag-tmidiform-top-frame`（`4k-dpr1`）を HEAD 上で実行し、Sytrus の列ごとの輝度と `frameRows` を Issue に記録する。作業者は GitHub Actions を実行できない。

件名と PR 本文の `Closes #2921` は、作業者が変えられない場所で生成される。コミット 1e99f073 の件名は `tools/harness/worker/open-pr.sh` の 80 行目、PR 本文は `tools/harness/format-pr-body.sh` の 10 行目が `Closes #<N>` を出力する。どちらも保護パス（`tools/harness/`）である。このまま merge すると未完了の Issue が自動で閉じられる。人間が PR 本文と squash 時の件名を `Refs #2921` に直すか、merge を止める。

## 失敗の原因（現行 HEAD で確認）

判定はウィンドウの内側と外側の輝度差である（`tools/e2e/lib/visual.mjs` の `sideReading`、221 行目）。

- 外側は 0〜3 番目、内側は 8〜11 番目の中央値で、その差 `contrast` の絶対値が `EDGE_MIN_CONTRAST = 20`（24 行目）以上であること。
- フレームは 4〜9 番目で数える。2 px のフレームは 4〜5 番目か 6〜7 番目に現れ、輝度差の中央値の区間（0〜3、8〜11）には入らない。このためフレームだけを描き直しても、コードを読む限り `contrast` は変わらない。
- フレームは app が描く。`app/src/engine/desk-gl.ts` の `FRAME_PX = 2`（205 行目）と、mode 4 のフレームの色 `vec3(0.04)`（240 行目）。フレームの対象は `app/src/engine/worker.ts` の `updateContrastFrames`（1004 行目）で処理される。
- 前回の分割案は「エンジンが 3 px のフレームを描く」を前提にしていた。記録のフレームは 2 device px で基準（2 以下）内であり、この前提は記録と一致しない。
- `app/src` に Sytrus の指定はない（`git grep -i sytrus -- app/src` は一致なし、確認済み）。配色の決定元は FL 本体のテーマ資源 `Sytrus.flstheme`（`lift/harness/seeds/vfs-seed-idle1.tsv` の 186 行目に登録）と推定するが、確定していない。

## 実測の扱い

- 数値（左 7、右 1、上 7、下 7。フレーム 2 px、ぼけ 0 px）は run 50715486641（`95711bf9`、`4k-dpr1`）の記録である。現行 HEAD での再計測ではなく、その実行ログも本作業では確認していない。
- `app/src/engine/desk-gl.ts`、`tools/e2e/lib/visual.mjs`、`tools/e2e/test/judge-visual.test.mjs` は、`95711bf9` から現行 HEAD まで変更がない（`git diff --stat` が空、確認済み）。
- `tools/e2e/scenarios/visual/theme-sytrus-edge.mjs` は 2 行目の注記だけが変わった。`expectFail` と判定は変わっていない。
- FL 本体側の描画（`lift/`）は確認していないので、数値が現行 HEAD でも同じとは限らない。

## 受け入れ

現行 HEAD で `node --test tools/e2e/test` を実行した結果は 352 件成功、0 失敗（確認済み）。`theme-sytrus-edge` は「不合格になることが想定されている」として扱われており、判定そのものは通っていない。

## 診断シナリオ（`visual/diag-tmidiform-top-frame`）

作業ブランチの版は `origin/main` の版と異なる（`git diff origin/main HEAD` で確認）。作業ブランチの版は、作業前の画像を加えて `frame` の計算を変えているため、run 50715486641 の数値と直接比較できない。また `hiddenByBefore` は、作業前の画像の 1 画素を仮想値（255 または 0）に置いて判定する推定で、その結果は出力の `excludedByEstimate` に出る。

`origin/main` の版でも列ごとの輝度（`luminance`）と `frameRows` は出力されるため、Issue の実測要件はそれで満たせる。よって `origin/main` の版へ戻すのが望ましい（未実施）。このシナリオは `expectFail: null` の診断で、ゲートには影響しない。

## 残る作業（人間が判断・実施する）

1. 配色の判断（上の 1）。
2. 判定の反映（上の 2）: 1 の後に `theme-sytrus-edge.mjs` の `expectFail: 'new'` を外し、`judge-visual.test.mjs` の T-08 で Sytrus をマークなしの一覧へ移す。同じ PR で行う。
3. 実測の記録（上の 3）: `visual/diag-tmidiform-top-frame` の出力（列ごとの `luminance`、`frameRows`）を Issue に添付する。
4. 件名と PR 本文の `Closes` の訂正（上の段落）。
5. `visual/diag-tmidiform-top-frame` を `origin/main` の版へ戻す（上の診断シナリオの節）。
