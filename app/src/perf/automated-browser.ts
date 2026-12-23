// Use the browser's WebDriver signal, not headless mode or the presence of a DevTools connection.
export function isAutomatedBrowser(nav: { webdriver?: boolean }): boolean {
  return nav.webdriver === true;
}
