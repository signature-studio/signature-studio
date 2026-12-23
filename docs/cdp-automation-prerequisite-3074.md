# Issue #3074: CDP 検証ツールの前提修正

アプリは `navigator.webdriver === true` の場合にだけ `window.__app` を公開する（`app/src/perf/automated-browser.ts`、`app/src/main.ts`）。Playwright の E2E はこの条件を満たす。共有 CDP ランチャー `tools/boot-check/cdp.mjs` の `launchChrome()` は固定の起動引数に `--enable-automation` を含まないため、この条件を満たさず、`window.__app` を読むツールが動かない。

## 再現結果

作業者が次の環境で手元の観測として確認した（HEAD `099459ff`、2026-12-23 に再測定し、下表と同じ値を得た）。ほかの環境での再現は未確認。

- Chrome: `159.0.8154.58`（PATH 上の `google-chrome`）
- 製品: `npm --prefix app run build` の `app/dist` を、COOP/COEP ヘッダー付きの静的サーバーで `/` として配信し、読み込み後 4 秒で評価した。エンジンバンドルは使わず、観測口の公開だけを確認した。

| 起動方法 | `navigator.webdriver` | `window` に `__app` がある | `typeof window.__app?.deskDumpBase64` |
| --- | --- | --- | --- |
| `tools/boot-check/cdp.mjs` の `launchChrome({ profile, url })`（既定） | `false` | `false` | `'undefined'` |
| 同じ `launchChrome` に `extraArgs: ['--enable-automation']` | `true` | `true` | `'function'` |
| `tools/e2e/node_modules/playwright`（1.65.1）の `launchPersistentContext()`、`executablePath` は同じ Chrome | `true` | `true` | `'function'` |

Playwright の行は `tools/e2e/lib/browser.mjs` の `launchBrowser()` を呼ばず、同じ `launchPersistentContext()` の呼び出しを手で再現した。

評価式（`Runtime.evaluate` で値として返す。読み込み後に実行する）:

```js
JSON.stringify({ webdriver: navigator.webdriver, hasApp: Object.hasOwn(window, '__app'), pixelRead: typeof window.__app?.deskDumpBase64 })
```

## 判定信号の性質

`navigator.webdriver` は、利用者が `--enable-automation` 付きで Chrome を起動すれば `true` になる。したがって、この判定は通常のページへ `window.__app` を出さないための絞り込みであり、セキュリティ境界ではない。User-Agent（HeadlessChrome）は DevTools で利用者が変えられるため、判定に使わない（`app/test/unit/automated-browser.test.ts`）。

## 影響

`--enable-automation` がないと `window.__app` は公開されない。次のツールは `cdp.mjs` の `launchChrome()` を使い、`window.__app` を読む。どれも locked パス（`tools/boot-check/`、`tools/smoke/`、`tools/plugin-run/`、`tools/p2-frames/`、`tools/p3-audio-probe/` 等）のため、作業者ブランチでは修正できない。

- `tools/boot-check/`: `boot.mjs`、`boot-bundle.mjs`、`warm.mjs`、`perf-check.mjs`、`resize-observe.mjs`、`screen-observe.mjs`、`g-observe.mjs`（`window.__app` が未定義なら状態が読めず、`window.__app not set` で失敗する）
- `tools/smoke/welcome-flow.mjs`
- `tools/plugin-run/run.mjs`
- `tools/p2-frames/measure.mjs`、`tools/p3-audio-probe/measure.mjs`、`tools/p3-audio-probe/measure-live.mjs`
- `tools/verify-kit/lib/browser.mjs`（同じ `launchChrome()` を使う）

AGENTS.md の製品検証コマンド（`tools/boot-check/boot-bundle.mjs`、`tools/smoke/welcome-flow.mjs`、`tools/plugin-run/run.mjs`）が、この変更のままでは通らない。現時点では、この PR をマージすべきでない。

## 人間が決めること

前提タスクとして、次のどちらかを人間が選ぶ（いずれも作業者ブランチでは変更しない）。

- (a) 推奨: `tools/boot-check/cdp.mjs` の `launchChrome()` の固定起動引数（`const args = [...]`）に Chrome 標準の `'--enable-automation'` を加える。利用者が設定する環境変数・URL パラメータ・ビルド変数・オプションは増えない（`L-002`）。`app/src` で `navigator.webdriver` を読むのは `automated-browser.ts` だけで、ほかの挙動は変わらない。
- (b) Issue #3074 の要件 2 の公開条件を変える。ただし、利用者が設定できない別の信号はこの調査では見つからなかった。User-Agent（HeadlessChrome）は利用者が変更できるため使えない。

(a) を入れたあとは、GitHub Actions 上で実エンジンバンドルを使い、次の実出力を報告に貼って確認する。

```sh
node tools/boot-check/boot-bundle.mjs "$bundle_dir"
node tools/smoke/welcome-flow.mjs "$bundle_dir"
```

## E2E 側の確認方法

E2E は `tools/e2e/lib/browser.mjs` の `launchPersistentContext()` で起動する。このとき `navigator.webdriver` は `true` になり、`window.__app` が定義される。開いたページで `page.evaluate(() => typeof window.__app?.deskDumpBase64)` を実行し、`'function'` が返ることを確認する。
