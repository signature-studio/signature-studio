# #2823: ja・ko・zh の設定ウィンドウの縁

この文書は、作業ブランチ `agent/issue-2823` の HEAD（`a2ad062f`）で確かめた事実だけを記録する。行番号はこの HEAD のコードを指す。前版は `9271059a` を対象にしていたが、その commit は現在の履歴に見つからないため、対象を改めた。

## 結論

- 要件 1（3 シナリオの `expectFail: 'new'` の除去）: 未達。HEAD では 3 マークが残っている。除去すると次の 2 点が起きる。(a) 保護テスト `T-08 visual edge inventory`（`tools/e2e/test/judge-visual.test.mjs`）が `actual: 30`・`expected: 33` で落ちる。`tools/e2e/test/` と `tools/e2e/lib/` は保護パスのため、作業者ブランチから変更できない。(b) 対比が 20 未満なら、3 シナリオは判定で落ちる（ja・ko・zh の対比は未実測）。
- 要件 2（上辺 3 px の切り分け）: 未確定。ja・ko・zh の実測がない。コードを読むと、「描画側に 3 px 目のフレームはない」「読み取り側は開く前後で変わらない外側画素を除外する」の 2 点が言える。ただし、どちらも ja・ko・zh の画素で確かめたものではない。
- 残る不合格の要因は、対比の可能性が高い。既定テーマの記録では四辺の対比が 3〜9 である。これは製品の色の判断であり、上辺のフレームの問題とは別である。

## 検証（HEAD `a2ad062f`）

- `node --test tools/e2e/test`: 342 件すべて成功する。ただし 3 マークが残っているため、要件 1 の達成証拠ではない。
- 3 マークを `null` にすると T-08 が落ちる（`actual: 30`、`expected: 33`）。前の作業で実測した。T-08 が数えるのは `expectFail === 'new'` の edge シナリオの件数だけなので、この HEAD でも結果は同じになる。

## 切り分け（要件 2）

### 読み取り側

- `sideReading`（`tools/e2e/lib/visual.mjs`、221〜236 行）は、開く前の画像（`beforeProfile`）を渡されると、外側の index 4・5 のうち開く前後で変わらない画素（`EDGE_UNCHANGED_DELTA` = 1 以内）をフレームに数えない。
- `languageEdge`（同 829 行）は開く前の画像を渡すため、ja・ko・zh でもこの除外が効く。除外は `086e0fe4`（#2766）で入り、HEAD の祖先である。
- 既定テーマ・4k-dpr1 の記録（`tools/e2e/scenarios/visual/dpr-1-edge.mjs` の注釈）では、上辺の index 5 はウィンドウを開く前後で同じ値（54）だった。

### 描画側

- `app/src/engine/desk-gl.ts` の `FRAME_PX = 2`（205 行）と mode 4（240 行）は、ウィンドウの矩形の内側 2 px にフレームを描く。判定の index では 6・7 に当たり、index 5 は矩形の外側である。
- よって、ウィンドウの描画が index 5 を変えるのは、描画が矩形の外に及ぶ場合か、window table の矩形が 1 px ずれている場合だけである。どちらも実測していない。

### 未確認

- ja・ko・zh の index 4〜7 が、ウィンドウを開く前後で変わるか。
- 対比 `|contrast|` が `EDGE_MIN_CONTRAST`（20）以上か。

## CI で計測されない理由

`.github/actions/run-e2e/resolve-e2e-mode.sh` の `isOp` は、`agent/issue-*` の PR を運用者 PR から除く。`tools/e2e/` を変える非運用者 PR では `use_head` が立たないため、この PR の CI は main のシナリオを走らせる。ブランチ上の診断は、この PR の CI では出ない。

## 次の作業（人間の判断）

1. 計測: main に入った後、GitHub Actions で `node tools/e2e/run.mjs --only visual/language-ja-edge,visual/language-ko-edge,visual/language-zh-edge --displays 4k-dpr1` を実行し、各シナリオの `results.beforeProfiles.top`・`results.profiles.top`（index 4〜7）と `results.sides` を見る。
2. 判定:
   - 開く前後で index 5 が同じで、index 6・7 だけが変わる: 上辺の 3 px フレームは背景の読み違いだった。除外（#2766）で解消しているはずであり、残る不合格は対比である。
   - index 5 が変わる: 描画が矩形の外に及ぶ（製品なら `app/src/engine/desk-gl.ts` を直す）か、矩形がずれている（読み取り側の問題。`tools/e2e/lib/` は保護パスなので人間が直す）。
   - 対比が 20 以上: 3 マークの除去と T-08 の期待値更新（マーク 33 → 30、未マーク 3 → 6）を 1 つの変更で行う。T-08 は保護パスなので、人間がマージする。マークだけを外すと `tools/e2e/judge.jq` が古い印として失敗する。
   - 対比が 20 未満: 既定テーマと同じ色の問題である。色の変更は製品判断として別 Issue にする。
3. PR と commit の題名: commit `a2ad062f` の題名（「expectFail を外す」「Closes #2823」）は、マークが残っている実態と合わない。マージすると Issue が閉じるため、マージ前に PR の題名・本文を `Refs #2823` に直す。作業者は push 済みの履歴を書き換えない。
