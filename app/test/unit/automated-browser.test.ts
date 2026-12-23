import { describe, expect, it } from 'vitest';
import { isAutomatedBrowser } from '../../src/perf/automated-browser.ts';

describe('isAutomatedBrowser (Issue #3074): window.__app goes only to an automated browser', () => {
  it("a person's browser (no webdriver flag) is not automated", () => {
    expect(isAutomatedBrowser({ webdriver: false })).toBe(false);
    expect(isAutomatedBrowser({})).toBe(false);
  });

  it('navigator.webdriver (Playwright, WebDriver) makes the browser automated', () => {
    expect(isAutomatedBrowser({ webdriver: true })).toBe(true);
  });

  it('the user agent does not decide: a HeadlessChrome name without navigator.webdriver is not automated (a person can set it in DevTools)', () => {
    const nav = {
      webdriver: false,
      userAgent:
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/159.0.0.0 Safari/537.36',
    };
    expect(isAutomatedBrowser(nav)).toBe(false);
  });
});
