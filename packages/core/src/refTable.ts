// The service worker's one ref table (D22). The ref counter lives in chrome.storage.session so numbers
// are never reused after a worker restart; the table does not survive one (D11), so old refs come back
// REF_STALE.
import { RefTable, type CounterStore } from "./refs";

const KEY = "refCounter";

const sessionStore: CounterStore = {
  async load() {
    try {
      const v = (await chrome.storage.session.get(KEY))[KEY];
      return typeof v === "number" ? v : 0;
    } catch {
      return 0;
    }
  },
  async save(n: number) {
    await chrome.storage.session.set({ [KEY]: n }).catch(() => {});
  },
};

export const refTable = new RefTable(sessionStore);
