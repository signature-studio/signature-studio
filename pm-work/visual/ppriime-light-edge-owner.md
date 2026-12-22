# PPRIIME Light の設定ウィンドウの上辺のフレーム: 所有者の調査記録（Issue #2923）

前提は Issue #2920 です。#2920 では、PPRIIME Light の設定ウィンドウ（TMIDIForm）の上辺に 3 device px のフレームが見えるという報告がありました。製品がフレームを描いているのか、判定が設定ウィンドウの外の影（デスクまたは合成）を読んでいるのかは、まだ確かめられていません。

## 結論

**確認できない。** この記録では、PPRIIME Light のフレームの所有者を判定しません。

- 作業者の環境で probe を実行していません。上辺・左辺の 12 点輝度と所有者行は、どれも実測の出典がありません。
- 所有者の判定語も、この記録では書いていません。

## 変更した内容

- `tools/e2e/scenarios/visual/theme-dedzii-light-edge-probe.mjs` の `TARGETS` に `['ppriime-light', false]`（対象）と `['ppriime-dark', true]`（対照）を加えた。
- probe の読み取り方（12 点の輝度、閉じた後の所有者判定、`DARK_STEP` = 8）、`EDGE_MIN_CONTRAST`、`ok`（常に true の診断）は変えていない。
- 冒頭コメントの対象テーマの一覧を、追加した 2 テーマに合わせた。
- 作業開始時の HEAD は `e12995be2ab925192db4e809cd57f503e1da4ba8`（`origin/main` と一致）。probe の変更はこの上に作った。

## 実行しなかった理由

1. probe は `tools/e2e/run.mjs` の E2E 基盤で動く。配信には `wrangler dev --local` を使う（`tools/e2e/lib/delivery.mjs`）。`AGENTS.md` の L-112・L-132 により、作業者はローカルで `wrangler` を実行しない。
2. 製品の実測は GitHub Actions で行う（L-009）。作業者の受け入れは `node --test tools/e2e/test` だけで、E2E の結果は読めない。
3. 実行していない値を推測で書かない（L-036）。

## 実行の方法（Actions で行う）

1. `quarantine.yml` を `workflow_dispatch` で起動し、`areas` に `visual` を指定する。probe は `displays: ['4k-dpr1']` のため、`displays` は既定値のままでよい（probe は 4k-dpr1 の行でだけ走る）。
2. 実行した HEAD の SHA と run ID を控える。
3. run の出力（notes の行）から、次の行を下の表へ転記する。
   - 設定ウィンドウを開いたままの上辺: `ppriime-light top side, 12 luminances ...` と、`control ppriime-dark top side, 12 luminances ...`
   - 閉じた後の上辺・左辺: `... after close top side, 12 luminances ...` と `... after close left side, 12 luminances ...`
   - 所有者行: `ppriime-light top outer line owner (after close): ...` と `ppriime-light left outer line owner (after close): ...`（対照は `control ppriime-dark` で同様）
4. 判定語は probe の出力をそのまま書く。

## 判定の規則（probe の定義）

- 外側の 2 device px（index 4 と 5）の最暗値を、外側の基準面（index 0 から 3 の中央値）と比べる。差が 8 以上なら「暗い」とする。
- 設定ウィンドウを閉じた後にも暗い: `所有者はデスクまたは合成（窓の外）`
- 閉じた後は暗くなく、開いている間だけ暗い: `所有者は窓（scene 記述かゲストの面）`
- どちらでもない、または設定ウィンドウが閉じていない: `判定不能`

## 結果の表（未実施）

実行した HEAD の SHA: 確認できない（実行していない）。

| 対象 | 面 | 12 点輝度（index 0 から 11） | 所有者行（probe の出力どおり） |
|---|---|---|---|
| ppriime-light（対象） | 上辺（開いたまま） | 確認できない | 該当なし |
| ppriime-light（対象） | 上辺（閉じた後） | 確認できない | 確認できない |
| ppriime-light（対象） | 左辺（閉じた後） | 確認できない | 確認できない |
| ppriime-dark（対照） | 上辺（開いたまま） | 確認できない | 該当なし |
| ppriime-dark（対照） | 上辺（閉じた後） | 確認できない | 確認できない |
| ppriime-dark（対照） | 左辺（閉じた後） | 確認できない | 確認できない |

## 注意

- `tools/e2e/scenarios/visual/theme-ppriime-light-edge.mjs` の Known 注記（#1496 の run の 3 device px のフレーム）は過去の記述です。現在の HEAD では確かめていないため、この記録では引用しません。
- `expectFail`、閾値、製品コード（`app/`・`lift/`）は変えていません。
