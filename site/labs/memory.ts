import { checkedDial, type Plates } from "./transform.js";

// sessionStorage already separates origins and tabs. Separate deployments on a shared origin too.
export function plateMemory(deployment: string, storage: () => Pick<Storage, "getItem" | "setItem" | "removeItem">) {
  const key = `loop:rosette:v1:${deployment}`;
  let available = true;
  function clear() {
    try { storage().removeItem(key); }
    catch { available = false; }
  }
  return {
    get note() {
      return available
        ? "This tab keeps the active settings and one rollback, never the draft. Reset clears both."
        : "Tab storage unavailable. Save the SVG before leaving. Reset only clears this page.";
    },
    read(): Plates | undefined {
      let text: string | null;
      try { text = storage().getItem(key); }
      catch { available = false; return; }
      if (text === null) return;
      try {
        const data: unknown = text.length <= 128 && JSON.parse(text);
        if (Array.isArray(data) && data.length === 1) return { active: checkedDial(data[0]) };
        if (Array.isArray(data) && data.length === 2) return { active: checkedDial(data[0]), previous: checkedDial(data[1]) };
      } catch { /* Ignore corrupt or obsolete data as a unit. */ }
      clear();
    },
    write({ active, previous }: Plates) {
      const data = [checkedDial(active)];
      if (previous) data.push(checkedDial(previous));
      try { storage().setItem(key, JSON.stringify(data)); available = true; }
      catch { available = false; clear(); } // Don't bring back an older plate after a quota failure.
    },
    clear,
  };
}
