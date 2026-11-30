---
draft: "285"
title: "外部プラグイン(Fresh Air・GClip・Kilohearts 系)の入力を調べ、lift の対象の一覧にする: 3 つの zip の中身・各プラグインの PE の形・lift の見込み(測定のみ)"
type: "Task"
milestone: "M6 外部プラグイン"
parent: "024"
blocked_by: []
labels: ["plugin-external"]
size: "L"
priority: "High"
project: "signature-studio/3"
---

## 目的

依頼者の指示(2026-11-29): 外部プラグインとして、Fresh Air・GClip・Kilohearts 系一式を lift の対象に含める。この Issue は、3 つの zip の中身を調べ、プラグインの一覧と、lift の見込みを測る。**製品は変えない**(入力の一覧(ci/artifacts.lock)に 3 行を足し、測定の結果を出す)。

## 背景

- 入力は、3 つの zip である: `Fresh Air.Win.zip`・`GClipWin64.zip`・`Kilohearts Offline Installer.zip`(R2 の installers/ の下)。
- extract ステップは、`ci/r2-inspect.txt` の正規表現(Fresh Air|GClip|Kilohearts)に一致する key を R2 の一覧から選び、取り、照合し、zip を 1 ステップだけ展開して、結果を `lift/out-app/external-inspect/` に書く。この作業ジョブには、そのキャッシュが `lift/out-app/external-inspect/` として届く。
- 届く物: `<zip の名前>.txt`(3 件)と、`<zip の名前から .zip を除いた名前>/`(展開の 1 ステップ目。例: `Fresh Air.Win/`・`GClipWin64/`・`Kilohearts Offline Installer/`)。
- `<zip の名前>.txt` の形: `key:`・`size-r2:`・`size-local:`・`size-match:`・`etag:`・`sha256-computed:`・`sha256-metadata-key:`・`sha256-metadata:`・`sha256-match:` の行。続けて `metadata:`(R2 のカスタムメタデータの項目。長い値と認証情報に見える値は省略して書く)・`zip-entries:`(zip の中の一覧)・`nested:`(展開の 1 ステップ目にある入れ子の installer の一覧)。
- SHA-256 の正は、R2 のカスタムメタデータの値(`sha256-metadata:`)である(依頼者の指示)。extract ステップが、ダウンロードした物の計算値と照らし、`sha256-match: true` で一致を書く。`sha256-match` が `true` でない物は使わない(止まって報告する)。
- 既存の外部(Serum 2・OTT・Vital)は、ci/artifacts.lock の installers/ の下の行で管理する。extract ステップが取り、tools/external-inputs/check.mjs が照合する。新しい 3 件も、この表に入れる(作業 a)。
- 外部のプラグインを FL のゲストで使う経路は、#1569(OTT を FL のゲストから読めるかの測定)の結果で決まる。この Issue は、その判断の材料(一覧・形・見込み)を出す。
- 参考: `pm-work/findings/c5-ott-1337.md`(3 節: mnemonic の数え方)・`pm-work/findings/plugin-architecture-limits.md`(2.2 節: GLOBAL_BASE のイメージ領域の残り)・`pm-work/findings/vital-read-1338.md`(mnemonic outside minimal set の記録)。

## 読む物

- `lift/out-app/external-inspect/` の `*.txt` の 3 件(全部)と、その展開(1 ステップ目。全部)
- `ci/artifacts.lock`(5 列: key・size・SHA-256・ETag・用途。タブ区切り)・`tools/external-inputs/check.mjs`
- `tools/fl-installer-extract.mjs`(入れ子の installer の取り出しのツール。先頭のコメントで、扱う形式を確かめる)
- `pm-work/findings/c5-ott-1337.md`(3 節)・`pm-work/findings/plugin-architecture-limits.md`(2.2 節)・`pm-work/findings/vital-read-1338.md`
- `lift/crates/fe-lift/`(`fe-lift lift <PE> <OUT.c> --pdata` の使い方)

## やること

### 0. 準備

- 作業の最初に `date -u` を記録する。`.prior-work.md` が在れば、最初に読む。
- `lift/out-app/external-inspect/` が無い、または `*.txt` が 3 件揃わないときは、作業は止まり、報告に書く(extract ステップが作る物である)。

### a. ci/artifacts.lock に 3 行を足す

- 各 `*.txt` から、key(`key:` の値)・size(`size-r2:` の値)・SHA-256(`sha256-metadata:` の値)・ETag(`etag:` の値)を取る。**値は `*.txt` の物だけを使う。推測しない。**
- 条件: `sha256-match: true`、かつ `sha256-computed` と `sha256-metadata` が同じ値。どれかが違う物は、行を足さず、止まって報告する。
- 行の形(タブ区切り・5 列): key <TAB> size <TAB> SHA-256 <TAB> ETag <TAB> 用途。用途は「Fresh Air(Win の zip)」「GClip(Win64 の zip)」「Kilohearts Offline Installer(zip)」のように短く書く。
- 既存の 4 行は変えない。3 行を末尾に足す。

### b. 中身の一覧を表にする

- Fresh Air・GClip: 中身が、プラグインそのもの(`.vst3`・`.dll`)か、インストーラ(`.exe`・`.msi`)か。`zip-entries:` の一覧で判定し、表にする(ファイル名・大きさ)。
- Kilohearts 系一式: 含まれるプラグインの一覧(名前・形式(`.vst3`・`.dll`・インストーラ)・大きさ)。インストーラの中にプラグインがあるなら、その入れ子の installer の名前と大きさを書く。

### c. 入れ子の installer を取り出す(取れる物は取り出す)

- 入れ子の installer の形式を、先頭のバイト列で判定する(`od -A x -t x1z -N 64 <file>` が使える。`file` が在れば使ってよい)。NSIS は "NullsoftInst" の文字列を含む。Inno Setup は "Inno Setup Setup Data" の文字列を含む。MSI は先頭が `d0 cf 11 e0`。
- 取り出しのツール: NSIS は `tools/fl-installer-extract.mjs` を使う(使い方は先頭のコメント)。Inno Setup は、`innoextract` が在るかを確かめ、在れば使う。無ければ「確認できない: ツールが無い」と書く。ツールは新しく入れない。
- 取り出した物は、`lift/out-app/external-inspect/extracted/<zip の名前>/` に置く(lift/out-app は git の対象外)。
- 取り出せなかった物は、理由を 1 件ずつ報告に書く。

### d. 取り出せた PE(.vst3・.dll)の形を表にする

- 各 PE について: 大きさ・SizeOfImage(PE のヘッダ。`objdump -p` が在ればそれで読んでよい)・import する DLL の名前の一覧・export(`GetPluginFactory`・`VSTPluginMain` など)・GUI の有無(USER32・GDI32・gdiplus の import)。
- 最小集合の外の mnemonic の数: `cargo build --release --locked --manifest-path lift/Cargo.toml`(前景)の後、`lift/target/release/fe-lift lift <PE> <OUT.c> --pdata` の出力で "mnemonic outside minimal set" の行を数える(`pm-work/findings/c5-ott-1337.md` の 3 節の方法)。

### e. 所見 `pm-work/findings/external-inventory-2026-11.md`

次の節を、この順に書く。

1. 測り方(取り出しのツールと、そのバージョン。`date -u`・nproc・loadavg)
2. 3 つの zip の表(key・size・SHA-256 の照合の結果・中身の一覧)
3. プラグインの一覧(名前・形式・大きさ・PE の形)
4. lift の見込み: プラグインごとに、易・中・難のいずれか。根拠(d の表の値と、既存の所見の値)を添える。
5. GLOBAL_BASE のイメージ領域: 取り出せた PE の SizeOfImage の和(MB)。`pm-work/findings/plugin-architecture-limits.md` の 2.2 節の残り(約 21 MB)に入るかを書く。入らないなら、「領域の拡大が先に要る」と書く。
6. 確認できなかった物(理由つき)
7. 行頭の `recommend:` の行を 1 つ。次の Issue の案を 1 行で書く。

### f. inputs/external-plugins.tsv(新規)

- 1 行目は見出し。列(タブ区切り): 名前 <TAB> 提供元の zip <TAB> 形式 <TAB> PE の相対パス <TAB> 大きさ <TAB> SizeOfImage <TAB> import の DLL <TAB> AVX 系の mnemonic の数 <TAB> lift の見込み。
- Fresh Air・GClip・Kilohearts 系の行を、それぞれ 1 行以上書く。PE を取り出せなかったプラグインは、PE の列を `-` にする。

## 受け入れ

```accept
test -f pm-work/findings/external-inventory-2026-11.md && test -f inputs/external-plugins.tsv && node -e 'const fs=require("fs");const L=fs.readFileSync("ci/artifacts.lock","utf8").split("\n").filter((l)=>l!==""&&!l.startsWith("#")).map((l)=>l.split("\t"));const T=fs.readdirSync("lift/out-app/external-inspect").filter((f)=>f.endsWith(".txt")).map((f)=>fs.readFileSync("lift/out-app/external-inspect/"+f,"utf8"));const P=fs.readFileSync("inputs/external-plugins.tsv","utf8");const F=fs.readFileSync("pm-work/findings/external-inventory-2026-11.md","utf8");const ok=["Fresh Air","GClip","Kilohearts"].every((p)=>{const r=L.filter((c)=>c[0].startsWith("installers/")&&c[0].includes(p));return r.length>=1&&r.every((c)=>c.length===5&&/^[0-9]+$/.test(c[1])&&/^[0-9a-f]{64}$/.test(c[2])&&T.some((t)=>t.includes("key: "+c[0]+"\n")&&t.includes("sha256-match: true\n")&&t.includes("sha256-metadata: "+c[2]+"\n")&&t.includes("etag: "+c[3]+"\n")))&&P.split("\n").some((l)=>l.includes(p))});process.exit(ok&&/^recommend:/m.test(F)?0:1)' && bash guard/scan.sh
```

判定の基準:

- `ci/artifacts.lock` に、key が `installers/` で始まり、`Fresh Air`・`GClip`・`Kilohearts` を含む行が、各 1 行以上在る。各行は 5 列(タブ区切り)で、size は整数、SHA-256 は 64 桁の 16 進である。
- 各行の key・SHA-256・ETag が、`lift/out-app/external-inspect/*.txt` の中の同じ key の `key:`・`sha256-metadata:`・`etag:` と一致し、その `*.txt` に `sha256-match: true` が在る。
- `inputs/external-plugins.tsv` に、Fresh Air・GClip・Kilohearts の名前の行が、各 1 行以上在る。
- 所見 `pm-work/findings/external-inventory-2026-11.md` の行頭に `recommend:` の行が在る。
- `bash guard/scan.sh` の指摘が 0 件。

## 作業の進め方

- 作業を始めてから **2 時間を過ぎたら**、受け入れが通らなくても、作業ツリーを commit して、所見と報告を書いて終える。
- ビルド(cargo)は前景で直接実行し、シェルツールの `timeout` 引数は 5400000 以下にする。背景で起動して、終わりを待たない。
- 段ごとに commit する(a の lock・b〜d の所見・f の tsv)。`git add` は 1 件ずつパスを指定する。未 commit の変更を残さない。sleep・`&`・先頭の `timeout` は使わない。
- 製品(`app/`・`lift/` の製品の部分)は変えない。

## 制約

- 製品に、新しい環境変数・`#ifdef`・URL パラメータ・ビルド変数・フラグを足さない。
- Python と OCR を使わない。
- ベンダー名と Cloudflare の識別子を、ファイルにも報告にも書かない。
- commit の名義は、環境の git の設定のまま。`git config`・`git -c`・`--author`・`GIT_*` を使わない。commit に AI の行を付けない。`[skip ci]` を書かない。
- `git stash` を使わない。ブランチを作らない。一時ファイルは `.tmp-*` に置き、終わったら自分の物だけ消す。リポジトリの外に作らない。
- R2 に触れない(作業ジョブは R2 のキーを持たない)。取り出した物は commit しない(lift/out-app は git の対象外)。所見には、取り出した物の要約(名前・大きさ・ハッシュ)だけを書く。
- ci/artifacts.lock の既存の 4 行は変えない。

## 他のタスクとの関係

- #1324(外部プラグイン)の子。
- #1569(OTT を FL のゲストから読めるかの測定)の結果で、外部プラグインの読み込みの経路が決まる。この Issue は、入力の一覧と形を出す。
