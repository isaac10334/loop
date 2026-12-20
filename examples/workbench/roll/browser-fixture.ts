/** Browser test entry only. The production mount does not export these hooks. */
import { mountRoll } from "./index.js";
import { createDocument } from "../document.js";
import { applyRoll, initialRoll } from "./domain.js";

const doc = createDocument(initialRoll(), applyRoll);
const open = () => mountRoll(document.querySelector("main")!, { document: doc });
const rollTest = {
  doc, view: open(),
  remount() {
    this.view.dispose();
    this.view = open();
  },
};
Object.assign(globalThis, { rollTest });
