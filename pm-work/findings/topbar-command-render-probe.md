# トップバー drop-down の Render 押下先の計測（Issue #3259、#3238 の前提）

状態: **未計測**。シナリオ（`tools/e2e/scenarios/topbar/command-render-probe.mjs`）は追加したが、この作業では実行していない。結果表は、e2e の実行（GitHub Actions）の出力を転記してから埋める（L-009）。ローカルでは `run.sh` の前提（wrangler dev --local）を動かせない（L-112・L-132）。

作成時の HEAD: `6de1b8f0`。

## 計測

- シナリオ: `tools/e2e/scenarios/topbar/command-render-probe.mjs`（id `topbar/command-render-probe`、4k-dpr1、covers なし、expectFail なし、needsMs 1200000）。
- 実行: `node tools/e2e/run.mjs --area topbar --only topbar/command-render-probe --displays 4k-dpr1`（e2e の実行で行う）。
- 受け入れ: `node --test tools/e2e/test`（シナリオの登録と検査だけを行う。計測はしない）。

## 手順

1. 上段（y 0〜41）の部品を `_view-button.mjs` の `rowBlocks` で列挙し、幅が 80 px を超える最初の部品の中心を左クリックして drop-down を開く。drop-down の矩形はウィンドウの表から読む（座標は決め打ちしない）。この最初の開きは高さを測るためだけに使い、`closeNew` で閉じる。最初の開きで drop-down が開かなければ、開いたウィンドウを閉じて打ち切る（ok false）。
2. drop-down の高さを 10 px 刻みに区切り、各帯の中央の点（x は drop-down の中央）を 1 点ずつ左クリックする。帯の数は、これまでに見えた最も高い drop-down の高さから `ceil(高さ / 10)` とする。各点の前に drop-down を開き直し、伸びていれば帯を増やして記録に残す（縮んだ場合は、帯の始まりが drop-down の外に出る点を未押下として記録する）。
3. 押下後 1.2 秒待ち、新しく開いたウィンドウ（class・題名・矩形）、drop-down 内と画面全体で変わった画素数、drop-down の残存、エンジンの状態を記録する。開いたウィンドウと drop-down は `closeNew` で閉じる。
4. 押さなかった点は記録だけ残し、次の帯へ進む（打ち切らない）。(a) drop-down を開き直せなかった点、(b) 開き直した drop-down が縮んでいて、帯の始まりがその下に出る点。どちらも押さず、その点の基準（ブロックを押した時点）から新しく開いたウィンドウ（開き直した drop-down を含む）を記録し、`closeNew` で閉じる（エンジンが停止していれば閉じない）。
5. エンジンが停止（`isEngineStopped`）したら、その点で打ち切って停止を記録する。停止以外の理由では打ち切らない。

## 判定の規則

- Render の候補: class が `TWAVRenderForm` のウィンドウが開いた点を候補として記録する。1 点も開かなければ「見つからなかった」と書く。見つけたとは書かない。
- Save のダイアログなど別のウィンドウが開いた点は、答えを出さず、ウィンドウの class・題名・矩形を記録する。
- ok: drop-down を 1 回以上開き、1 点以上押せたとき真。Render の候補が無いことは失敗ではなく、記録の結果とする。

## 前提の確認

- drop-down の高さは前回の計測の値（619 px）で、点数は約 62 点になる見込み。1 点あたり約 15 秒（前回の 12 点の計測 185241 ms から推定）で、全体は約 16 分。`needsMs` は 20 分とした。
- 幅 80 px を超える最初の部品（前回は x 4〜296）と、drop-down の高さ（前回は 237x619）は、前回の計測（`pm-work/findings/topbar-command-menu-probe.md`、計測時の HEAD `3e50394f`、コミット `4ffb98a6`）の値である。現在の HEAD では未確認。シナリオはこれらを毎回読むので、値は決め打ちしない。
- `app/src` の変化は、この作業で `git diff --name-only 3e50394f HEAD -- app/src` を実行して確認した（追加・変更・削除を含むパスが 18 件）。ただし変化の内容は見ていない。

## 結果表

未計測。e2e の run 出力（`results` と `notes`）から、点・中心・新しく開いたウィンドウ・変化・エンジンを転記する。押さなかった点は「未押下」と書き、後始末の欄に理由（開き直せなかった、帯が drop-down の外）を書く。

| 点 | 中心 (x,y) | 新しく開いたウィンドウ（class「題名」 矩形） | Render の候補（TWAVRenderForm） | 変化（drop-down 内 / 画面全体） | drop-down が残った | エンジン | 後始末 |
|---|---|---|---|---|---|---|---|

Render の候補の結論: 未判定（計測後に書く）。

## 未了の項目

- 結果表の転記と、Render の候補の有無の判定（この文書は計測の記録だけを行う）。
- 4 語（Undo・Save as・Render・Edit audio）と点の対応は、この計測だけでは決めない（#3238 が判定する）。
- 押下した項目の状態は元に戻していない。プロジェクトの状態が変わった可能性がある。
