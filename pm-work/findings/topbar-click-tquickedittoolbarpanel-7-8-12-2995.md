# topbar/click-tquickedittoolbarpanel-7・-8・-12 の左クリック（Issue #2995）

- 受け入れコマンド: `node tools/e2e/run.mjs --only topbar/click-tquickedittoolbarpanel-7,topbar/click-tquickedittoolbarpanel-8,topbar/click-tquickedittoolbarpanel-12`
- 結果: `rows 4, accepted true`（終了コード 0）。ただし通ったのは部品 8 だけで、部品 7 と 12 は `expectFail: 'new'` を残したまま既知の失敗として通っている。
- 変更: 部品 8 の `expectFail` を外した。部品 7 と 12 の印は残し、コメントを今回の実測に合わせた。判定（`lib/topbar.mjs` の `gradePartOperation`）は変えていない。

## 実測（この HEAD、4 行 = 4k-dpr1、4k-random の 2 行（DPR 2.7 と 1.01）、4k-dpr2）

| 部品 | 4k-dpr1 | 4k-random 2.7 | 4k-random 1.01 | 4k-dpr2 | 判定の内容（4k-dpr2） |
|---|---|---|---|---|---|
| tquickedittoolbarpanel-8（TQuickEditToolbarPanel #8） | ok | ok | ok | ok | `effect (picture changed; opened none; colours 441)` |
| tquickedittoolbarpanel-7（TQuickEditToolbarPanel #7、CPU メーター） | ng | ng | ng | ng | `no verifiable effect (moves by itself)`（画素は変わるが、自己描画のため帰属できない） |
| tquickedittoolbarpanel-12（TQuickEditToolbarPanel #12） | ng | ng | ng | ng | `no effect (picture unchanged; opened none; colours 10)` |

- 4k-dpr2 の出力（改変なし。抜粋）:
  - `topbar/click-tquickedittoolbarpanel-12 (4k-dpr2, DPR 2): ok false, engine engine-idle, errors 0/0/0, stuck 0, 26769 ms`
  - `topbar/click-tquickedittoolbarpanel-7 (4k-dpr2, DPR 2): ok false, engine engine-idle, errors 0/0/0, stuck 0, 26399 ms`
  - `topbar/click-tquickedittoolbarpanel-8 (4k-dpr2, DPR 2): ok true, engine engine-idle, errors 0/0/0, stuck 0, 26613 ms`
  - `rows 4, accepted true`

## 判断

- 部品 7: 自己描画する CPU メーターで、クリックの前後で画素が変わっても「勝手に動く」と判定され、帰属しない（`tools/e2e/test/topbar.test.mjs` の「self-animating ... fail closed」と同じ規則）。窓も開かない。印を外すには、クリックに別の効果（窓の表示など）があることを示す必要がある。判定を緩めて通すことはしない。
- 部品 12: 画素も窓も変わらない。この実行では窓の配送（`WM_LBUTTONDOWN` が届いたか）をトレースしていないため、配送の不具合か、クリックに効果が無いのかは未確認。届いていないと確認できた場合のみ `app/` か `lift/runtime/` の配送経路を直す。
- 部品 8: DPR 1、DPR 2、ランダム DPR（1.01 と 2.7）の全行で `effect`。`expectFail` を外しても全行が通るので、印を外した。

## 未了（PM 判断）

- 部品 7 と 12 の `expectFail: 'new'` は残っている。Issue の「印を外す」は両方とも満たしていない。
- 部品 12 の配送経路（窓の `WM_LBUTTONDOWN` の到達）は、トレース付きの探針で確かめる必要がある。
- 受け入れ経路: `tools/e2e/run.mjs` が `wrangler dev --local` を子プロセスとして起動する（`tools/e2e/lib/delivery.mjs`）。AGENTS.md の L-112・L-132 との関係は PM の確認が必要（`pm-work/findings/topbar-wheel-twpcontrol-dpr2.md` と同じ論点）。
