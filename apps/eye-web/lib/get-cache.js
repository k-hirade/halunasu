// 同じ GET をまとめる（#102）。読み込み中の同じ要求は 1 本にし、ttl を付けたものは読み終えたあとも ttl のあいだ使い回す。
// 失敗した応答（ok でない・例外）は覚えない。更新（GET 以外）のあとは clear() で全部捨てる。
// fetcher は { ok, status, text } を返す。受け取る側がそれぞれ text を読む（同じオブジェクトを画面どうしで共有しない）。
export function createGetCache({ now = () => Date.now() } = {}) {
  const entries = new Map();
  function get(key, fetcher, { ttl = 0 } = {}) {
    const hit = entries.get(key);
    if (hit && (hit.pending || hit.expires > now())) return hit.promise;
    const entry = { pending: true, expires: 0, promise: null };
    entry.promise = Promise.resolve().then(fetcher).then(
      (result) => {
        if (entries.get(key) === entry) {
          if (result?.ok && ttl > 0) {
            entry.pending = false;
            entry.expires = now() + ttl;
          } else {
            entries.delete(key);
          }
        }
        return result;
      },
      (error) => {
        if (entries.get(key) === entry) entries.delete(key);
        throw error;
      }
    );
    entries.set(key, entry);
    return entry.promise;
  }
  return {
    get,
    // 先に読み始めておく（後から同じ要求をした画面が受け取る）。失敗は画面側の要求で改めて扱う
    prefetch(key, fetcher, { ttl }) {
      get(key, fetcher, { ttl }).catch(() => {});
    },
    clear() {
      entries.clear();
    },
    size() {
      return entries.size;
    }
  };
}

// 読み終えたあとも使い回す GET（ミリ秒）。施設の初期情報・ログイン中の利用者は 1 回の画面表示のあいだ同じ。
// ほかの端末での変更は、この時間が過ぎて画面を移るか読み込み直すと反映される
export const SHARED_GET_TTL_MS = 10_000;

export function sharedTtlFor(path) {
  return path === "/v1/eye/bootstrap" || path === "/v1/eye/context" ? SHARED_GET_TTL_MS : 0;
}
