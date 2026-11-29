// 録音中に画面を離れようとしたときの見張り（画面の外から呼べるよう、ページ全体で 1 つ）。
// 録音の部品（components/voice-chip.js）が録音中だけ受け手を置き、画面の移動（router.push・リンク）はここを通す。
// 受け手があるときは移動を止めて受け手に渡す（受け手が「止めて移動」を聞き、よければ proceed() で移る）。

let guard = null;

// 受け手を置く。戻り値で外す（ほかの受け手に置き換わっていたら触らない）
export function setNavigationGuard(handler) {
  guard = handler;
  return () => {
    if (guard === handler) guard = null;
  };
}

export function isNavigationGuarded() {
  return Boolean(guard);
}

// 移動の前に呼ぶ。止めたとき true（移動はしない。受け手が proceed を呼べば移る）
export function interceptNavigation(href, proceed) {
  if (!guard) return false;
  guard(String(href || ""), proceed);
  return true;
}

// リンクのクリックのうち、見張る移動（同じサイトの別の画面。新しいタブ・修飾キー付き・ダウンロードは除く）の行き先。見張らないときは ""
export function guardedLinkTarget(event, location) {
  if (!event || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return "";
  const link = event.target?.closest?.("a[href]");
  if (!link || link.target === "_blank" || link.hasAttribute?.("download")) return "";
  const url = new URL(link.getAttribute("href"), location.href);
  if (url.origin !== location.origin || url.pathname === location.pathname) return "";
  return `${url.pathname}${url.search}${url.hash}`;
}
