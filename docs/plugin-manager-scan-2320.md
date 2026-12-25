# #2320: Plugin Manager の走査停止と回帰確認

## 過去の停止と現行の製品コード

- #1569 の停止報告（`15a4feb2` の `pm-work/findings/external-guest-ott.md`、付録）には、`DispatchMessageW: the message is for a window that another thread owns: the page gives no behaviour`、`SIGABRT`、終了コード 134 が残っている。#1576 では、単一の入力キューの宛先が上書きされ、別スレッドのウィンドウへの `WM_MOUSELEAVE` を走査側のスレッドで取り出す経路を再現した（`2fa9b19a` の `pm-work/findings/plugin-manager-scan.md`）。現行の [`ss_input.c`](../lift/runtime/ss_input.c) の `out_push` は同じキューに別スレッド宛てのメッセージを混ぜず、そのスレッドに `ss_thread_post` する。現行の [`ss_win.c`](../lift/runtime/ss_win.c) の `dispatch_message` も、他スレッドのウィンドウプロシージャを呼ばずに戻る（`07812088`）。
- #1576 の後続ログには、Delphi の例外コード `0xeedfade` がレジスタにあり、`indirect call to 0x13b22f40 is not a known function entry` で停止した記録もある。別の停止であり、その呼び先が設定された経路は当時も未確定。後続の製品修正 `087ee755` は、走査中の `ComObj.CreateComObject` などで例外を捕捉できるよう、[`plugin.tsv`](../lift/plugins/plugin-manager/plugin.tsv) に `--pdata --seh-handler 0x10530` を登録した。現行の [`plugin.tsv`](../lift/plugins/plugin-manager/plugin.tsv) は手動の RVA 指定を持たない。separate モジュール（プラグイン）には例外の着地点を作らない（`ss-wasmgen` の `seh_landings_of`）ため、この捕捉は現行コードでは成立しない。[`ss_realmod.c`](../lift/runtime/ss_realmod.c) の `program_tls_attach` でゲストプログラムのスレッドに PE TLS を割り当てている処理は現行コードにある。この計測では古いバイナリを再構築していないため、後者の停止を個々の修正に切り分けたわけではない。

## 今回の観測

Attempt 11 の開始時点 (`712050a8`)、CI が用意したバンドル `517ba07fe806` で `--engine-logs` と `--shots` を付けて計測した。DPR 1 では #1569 と同じゲスト座標 `(150, 45)` にクリックを送り、DPR 1.03、1.38 と合わせて 3 行とも `engineState: "engine-idle"`、`engineStops: 0`、`engineStop: null`。クリック後の `fle:` は全行で 0 件だった。旧条件の `fle.length > 0` は、走査が成功した場合も不合格にする一方、過去の停止も同じ接頭辞を出しており、走査完了の証拠にならない。

DPR 1 のログでは、起動時の `Installed` ルートは `enum-dir-entries: 4 "Effects" "Effects.nfo" "Generators" "Generators.nfo"` で、すでに `Installed\Effects\Fruity` と `Installed\Generators\Fruity` を列挙していた。クリック後は実ファイルの `Plugins\Fruity\Effects`（62 件）と `Plugins\Fruity\Generators`（22 件）を列挙し、続いて `enum-dir-entries: 5 ".Plugins.ini" "Effects" "Effects.nfo" "Generators" "Generators.nfo"` とプリセットの再列挙を記録した。したがって、単なる `Installed` の列挙ではなく、この順序と `engine-idle` を合格条件にした。クリックだけを送らない負の対照（DPR 1、計測時のみ）では、エンジンは `engine-idle` だったが、クリックの時点以降にどちらの実フォルダも列挙されず、判定は `ok false` だった。

クリック位置の幅補正は開始時点のブランチから変更していない。ゲストのウィンドウ幅は DPR 1 で 1069 px、DPR 1.38 で 1604 px。受け入れ時の DPR 2.67 では幅 2673 px で、旧固定座標の y=45 は実測したタイトルバーの範囲内だった。幅補正後の `(384.0729653882133, 118.52291861552852)` では上記の走査ログを確認した。

指定の受け入れコマンドは DPR 1、1.88、2.67 の 3 行で合格した。すべてで両フォルダの走査、`.Plugins.ini` とプリセットの再列挙、`engine-idle`、停止 0 件を確認した。停止は今回のバンドルで再現しなかったため、新規の製品コード修正は入れていない。外部プラグインの検出や、過去の停止バイナリの再実行は今回の確認範囲外。
