# Ultra green の設定ウィンドウの縁: 所有者と frame の調査記録（Issue #2922）

前提は Issue #2922 です。Issue #2922 は、テーマ Ultra green を開いたときに設定ウィンドウ（TMIDIForm）の縁が判定どおりに描かれ、`visual/theme-ultra-green-edge` の expectFail を外せる状態にすることを求めています。

## 結論

**未解決。** 作業環境には縁の実測値がなく、製品側の原因も確定していません。

- 作業環境に製品のビルド（`lift/target/release/ss-build`）と FL 本体がなく、E2E を実行できません。製品作業と実測は GitHub Actions で行います（L-009）。
- `visual/theme-ultra-green-edge` の expectFail（`'new'`）と閾値は変えていません。`tools/e2e/run.mjs` 30 行目の規則のとおり、expectFail のシナリオが ok になると stale mark として失敗するため、expectFail は実測で sharp と読まれる製品修正の後にしか外せません。
- PR 本文は `tools/harness/format-pr-body.sh` 10 行目が常に `Closes #<N>` で作り、`tools/harness/worker/open-pr.sh` 80 行目がコミット件名に `(Closes #$ISSUE)` を付けます。このため、この PR をマージすると未解決の #2922 が閉じられます。作業者は `tools/harness/` を変更できないため、人が PR 本文を Refs 参照に直すか、この PR を #2922 の前提作業として扱うかを決める必要があります。

## この変更で行ったこと

- `visual/theme-ultra-green-edge-probe` のウィンドウ表の読み取りを `deskDumpBase64(true)`（peek）にした。`picture()` と同じ描画状態を読み、非 peek の読み取りが行う再合成（`resync` と `compose`）を避ける。WebGL 時の peek は `describe()` の表を返す（`app/src/engine/worker.ts` の `deskDump` 1329 行と、`pendingDump` の応答 1086 行）。
- 判定・閾値・expectFail・`app/`・`lift/` は変えていない。

## コードで確認したこと（HEAD。実測ではない）

- frame を描く条件: `app/src/engine/desk-gl.ts` 1016 行の `framed = w.contrastFrame && !layered && !glass && w.cl === 0 && w.ct === 0 && w.cr === w.w && w.cb === w.h`。
- frame の幅: 同 207 行の `FRAME_PX = 2`。ウィンドウの四辺の各 2 device px。上辺では probe の index 6・7（ウィンドウの上端の行 y と y+1）に当たる。frame の色: 同 244 行の `vec3(0.04)`（8 bit で約 10）。
- `contrastFrame` の付与: `app/src/engine/worker.ts` 1128–1140 行の `updateContrastFrames`。1133 行がウィンドウ表の `class "TMIDIForm"` を読む。判定はクラス名だけで、テーマの値は使わない。
- 領域（SetWindowRgn）: `lift/runtime/ss_desk.c` 478 行で cl・ct・cr・cb を既定値（0 と w・h）にし、485–491 行で領域があれば置き換える。領域のあるウィンドウは framed が偽になり、frame は描かれない。
- ウィンドウ表の 1 行: `lift/runtime/ss_desk.c` 563 行。`layered`・`premultiplied`・`alpha`・`key` の語と、560 行の ` region(...)` が出る。
- 縁の判定: `tools/e2e/lib/visual.mjs` の `sideProfile` 199 行（上辺は `E - 6 + i` の行を読む）、`sideReading` 221 行、`edgeReadings` 239 行。sharp は |contrast| >= `EDGE_MIN_CONTRAST`（24 行、20）かつ frame <= 2 かつ band <= 2。
- 所有者の判定: probe の `ownerOf` 69 行。閉じた後に外側 2 px（index 4–5）が基準面より 8 以上暗ければ「デスクまたは合成」、閉じた後は暗くなく、開いている間だけ暗ければ「ウィンドウ」、それ以外は「判定不能」。
- golden: `tools/e2e/golden/visual/window.tsv` の `tmidiform@dpr1` と、`language.tsv` の `*/settings` の行が、設定ウィンドウの画素を固定している。フレームの幅や条件を変えると、テーマを問わず設定ウィンドウの画素が動き、これらの golden が変わる。

## 未確認の仮説（実測で確かめる）

- frame: ウィンドウの 3 行目（index 8）が背景と違って数えられる。ゲスト自身の画素か製品の frame かは実測で決まる。
- contrast: ウィンドウの内側と外側の差が 20 未満なら、frame を直しても sharp は偽のままになる。
- 領域・layered: ウィンドウ表に `layered` か ` region(` があれば、framed は偽になる。

## CI での実測（作業者は実行しない）

1. `.github/workflows/quarantine.yml` を `workflow_dispatch` で起動し、`areas` に `visual` を指定する。probe は `displays: ['4k-dpr1']` のため、既定の `displays` でよい。
2. 実行した HEAD の SHA と run ID を控える。
3. notes の次の行を転記する。
   - 設定ウィンドウの表の行: `ultra-green Settings window table line ...`（`layered`・`region(...)` の有無を読む。`not read` は表の読み取りに失敗したこと）
   - 上辺の 12 点: `ultra-green top side, 12 luminances ...`
   - frame の位置: `ultra-green top frame at index ...`
   - 判定: `ultra-green top judgement: ...`
   - 閉じた後の所有者: `ultra-green top outer line owner (after close): ...` と `ultra-green left outer line owner (after close): ...`
   - 外側の帯と重なるウィンドウ: `... outer band owner: ...`
4. 転記した値から、frame が製品の描画か（`framed` の条件を満たすか）と、所有者がウィンドウの外かを判定する。判定は実測の値が出てから行う。
5. sharp と読まれたら、`visual/theme-ultra-green-edge` の expectFail を外す。読まれなければ、expectFail はそのままにする。

## 注意

- この記録に実測の数値はない。実測の値が出るまで、所有者や原因を書かない。
- 過去の記録（Issue #1496 などの run の注記）は、現在の HEAD で確かめていないため引用しない。
