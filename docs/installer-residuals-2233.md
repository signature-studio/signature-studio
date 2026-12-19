# Issue #2233: 残余の宛先を検証するための前提

`ci/artifacts.lock` の固定版（26.1.7.5653）のインストーラ本体は、作業ジョブで利用できなかった。既存の `lift/out-app/host-extra/resources/RESIDUALS.tsv` には entry 番号・ストリームオフセット・展開後の SHA-256 があるが、抽出命令の前後の命令列は収録されていない。

公開版 26.2.2.5885 の NSIS 命令列と展開ストリームを照合したところ、固定版の残余 13 件すべてとサイズ・SHA-256 が一致した。ただし、この照合で確認できるのはペイロードの同一性であり、固定版の宛先の同一性ではない。

| 固定版の entry | 公開版の entry | 公開版で観測した宛先 |
| --- | --- | --- |
| 412 | 412 | entry 402 が HKCU から読み取る `Shared Data` の `DirectWave\Orchestral\Strings\Mellotron_02.dwp` |
| 416–436（偶数） | 同左 | 同じレジストリ値の `DirectWave\Orchestral\Strings\Mellotron_02\` 配下の WAV 11 件 |
| 59493 | 58883 | 直前の entry 58882 が `$0` に代入する `$TEMP\FLMobileAd.bmp`。展開後は 185,778 B の BMP、SHA-256 は `407072b6903e4e18d6d9e87c8d8ddcb5de47d595cc7b5f13d3d4d4be34699db1` |

DirectWave の分岐は `SetOutPath $0` の結果を `$_OUTDIR` に保存し、それ以降のディレクトリを `$_OUTDIR` から組み立てる。固定版についても `lift/harness/seeds/reg-seed-app.tsv` は entry 402 で `Shared Data` を読み、空でなければ DirectWave を展開すると記録している。ゲストの同じ値はユーザーのドキュメント配下を指し、`$INSTDIR` 配下ではない。したがって、この 12 件の配置には、レジストリで指定される共有データ領域を配信インベントリでどう表現するかの仕様が必要になる。WAV と同名の参照が `$INSTDIR` 配下の別のプリセットにあることは、NSIS の書き込み先を示す証拠ではない。

固定版の本体を、`ci/artifacts.lock` で検証した上で読める環境が次の前提となる。entry 59493 の代入元が公開版と同じなら `installer-only` とし、共有データの 12 件については別ルートの表現を決めてから再生成する。確認前にこれらを `$INSTDIR` へ移したり、`placed-fl-payload` として記録したりしない。
