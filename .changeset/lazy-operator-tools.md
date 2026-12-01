---
"feedback-board": patch
---

`<feedback-board>` loads its operator controls (Hide, Publish, Stage, Duplicate and the card context) with `import()` the first time the server says the viewer is an operator, so other users never download them. The module is an internal file next to `dist/element.js` that bundlers emit as its own chunk (under 2 KB min+gzip); serve it with the element. If it cannot load, the element fires `board-error` with `action: "operator"` and tries again on `reload()`. The /element size budget is now 16 KB min+gzip and counts only what every viewer downloads. No public API change.
