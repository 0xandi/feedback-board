/**
 * Real-browser smoke of <feedback-board>: the built element on a page whose
 * /api/feedback routes go to board.handler on PGlite in the test process.
 * Run with `npm run test:browser` (builds first).
 */
import AxeBuilder from "@axe-core/playwright";
import { PGlite } from "@electric-sql/pglite";
import { expect, test, type Page } from "@playwright/test";
import { build } from "esbuild";

// @ts-expect-error built JavaScript, typed through dist/index.d.ts
import { createBoard, fromJson } from "../dist/index.js";
// @ts-expect-error built JavaScript
import { themeParts, themeTokens } from "../dist/contract.js";

const ORIGIN = "http://fb.test";
/** Served path -> chunk; split like a host bundler would, so the operator tools are their own chunk. */
const chunks = new Map<string, string>();
let operatorChunk = "";

test.beforeAll(async () => {
  const out = await build({ entryPoints: ["dist/element.js"], bundle: true, splitting: true, outdir: "out", format: "esm", write: false, metafile: true, logLevel: "silent" });
  for (const f of out.outputFiles) chunks.set(`/${f.path.split("/").pop()}`, f.text);
  operatorChunk = `/${Object.entries(out.metafile!.outputs).find(([, o]) => o.entryPoint === "dist/element-operator.js")![0].split("/").pop()}`;
});

/** Paths the page requested, per page. */
const requested = new WeakMap<Page, string[]>();
/** The board behind each page. */
const boards = new WeakMap<Page, ReturnType<typeof createBoard>>();

/** A board with a few cards, served to `page` as `user`. */
async function open(page: Page, options: { dark?: boolean; user?: string; tracker?: boolean } = {}) {
  const user = options.user ?? "alice";
  const db = new PGlite();
  const bind = (q: Pick<PGlite, "query">) => (text: string, params: unknown[]) => q.query(text, params).then((r) => r.rows as Record<string, unknown>[]);
  const board = createBoard({
    sql: bind(db),
    transaction: (fn: (sql: ReturnType<typeof bind>) => Promise<unknown>) => db.transaction((tx) => fn(bind(tx))),
    getUser: (request: Request) => ({ id: request.headers.get("x-user") ?? "nobody" }),
    isOperator: (u: { id: string }) => u.id === "op",
    shareDefault: { feature: true, bug: true },
    // A tracker that files nothing back: the stage stays with it, operators still publish (FB-0009).
    ...(options.tracker ? { tracker: { submit: async () => ({ ref: "T-1" }), statuses: async () => new Map(), weightCapability: "none" } } : {}),
    changelog: fromJson({ entries: [{ title: "Dark mode", date: "2026-11-30", url: "https://example.com", sections: [{ kind: "features", items: ["Dark mode"] }] }] }),
  });
  await board.api.migrate();
  boards.set(page, board);
  const ops = { id: "op" };
  for (const [author, title, stage] of [["bob", "Export to CSV", "received"], ["bob", "Dark mode", "planned"], ["carol", "Offline mode", "done"]] as const) {
    const { card } = await board.api.create({ id: author }, { kind: "feature", title, body: "Some details about it." });
    await board.api.publish(ops, card.id);
    if (stage !== "received" && !options.tracker) await board.api.setStage(ops, card.id, stage);
    if (title === "Dark mode") await board.api.vote({ id: user }, card.id, true);
  }
  await board.api.create({ id: user }, { kind: "feature", title: "My own idea" });

  const colors = options.dark ? "background:#111418;color:#f4f6f8;color-scheme:dark" : "background:#fff;color:#16191d";
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Host</title>
<style>body{font-family:system-ui,sans-serif;${colors}}</style><style id="extra"></style>
<script type="module" src="/element.js"></script></head>
<body><main><h1>Host app</h1><feedback-board base-url="/api/feedback"></feedback-board></main></body></html>`;
  await page.route(`${ORIGIN}/**`, async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    requested.set(page, [...(requested.get(page) ?? []), url.pathname]);
    if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: html });
    if (chunks.has(url.pathname)) return route.fulfill({ contentType: "text/javascript", body: chunks.get(url.pathname)! });
    const headers = { ...(await req.allHeaders()), "x-user": user };
    const res: Response = await board.handler(new Request(req.url(), { method: req.method(), headers, body: req.postData() ?? undefined }));
    return route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: await res.text() });
  });
  await page.goto(`${ORIGIN}/`);
  const el = page.locator("feedback-board");
  await expect(el.getByRole("heading", { name: "Export to CSV" })).toBeVisible();
  return el;
}

async function axe(page: Page) {
  const result = await new AxeBuilder({ page }).include("feedback-board").withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
  return result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`);
}

for (const dark of [false, true]) {
  test(`axe clean in a ${dark ? "dark" : "light"} host with the form, hints and details open`, async ({ page }) => {
    const el = await open(page, { dark });
    expect(await axe(page)).toEqual([]);
    await el.getByRole("button", { name: "Request a feature" }).click();
    await el.getByLabel("Title").fill("export");
    await expect(el.getByText("Already on the board?")).toBeVisible();
    await el.getByRole("button", { name: "Details" }).first().click();
    expect(await axe(page)).toEqual([]);
    await el.getByRole("tab", { name: "Changelog" }).click();
    await expect(el.getByRole("link", { name: "Read more" })).toBeVisible();
    expect(await axe(page)).toEqual([]);
    // Users who are not operators never download the operator tools.
    expect(requested.get(page)).not.toContain(operatorChunk);
  });
}

test("axe clean for an operator, with the operator tools loaded lazily", async ({ page }) => {
  const el = await open(page, { user: "op" });
  await el.getByRole("button", { name: "Details" }).first().click();
  await expect(el.getByText("Team actions").first()).toBeVisible();
  expect(requested.get(page)).toContain(operatorChunk);
  expect(await axe(page)).toEqual([]);
  await el.getByRole("button", { name: "Hide" }).first().click();
  await expect(el.getByRole("button", { name: "Show again" }).first()).toBeVisible();
});

test("axe clean for an operator with a tracker: Publish, Unpublish and Merge into, no stage", async ({ page }) => {
  const el = await open(page, { user: "op", tracker: true });
  await el.getByRole("button", { name: "Details" }).first().click();
  await expect(el.getByText("Team actions").first()).toBeVisible();
  const unpublish = el.getByRole("button", { name: "Unpublish" }).first();
  await expect(unpublish).toBeVisible();
  // The only select is "Merge into" (FB-0014); the stage stays with the tracker (FB-0009).
  await expect(el.getByRole("combobox")).toHaveCount(1);
  await expect(el.getByRole("combobox", { name: "Merge into" })).toHaveCount(1);
  await expect(el.getByRole("combobox", { name: "Stage" })).toHaveCount(0);
  expect(await axe(page)).toEqual([]);
  await unpublish.click();
  await expect(el.getByRole("button", { name: "Publish", exact: true }).first()).toBeVisible();
  expect(await axe(page)).toEqual([]);
});

test("bug form: technical details with recent errors, axe clean, a removed line is not sent", async ({ page }) => {
  const el = await open(page);
  // An uncaught error and an unhandled rejection on the host page.
  await page.evaluate(() => {
    setTimeout(() => {
      throw new TypeError("x is undefined");
    });
    void Promise.reject(new RangeError("too deep"));
  });
  await el.getByRole("tab", { name: "Bug reports" }).click();
  await el.getByRole("button", { name: "Report a bug" }).click();
  await el.getByText("Technical details", { exact: true }).click();
  await expect(el.getByRole("button", { name: "Remove Recent error 2" })).toBeVisible();
  for (const label of ["Page", "Browser", "Screen size", "Language", "Recent error 1"]) await expect(el.getByText(label, { exact: true })).toBeVisible();
  expect(await axe(page)).toEqual([]);
  await el.getByRole("button", { name: "Remove Browser" }).click();
  await expect(el.getByRole("button", { name: "Remove Screen size" })).toBeFocused();
  await el.getByLabel("Title").fill("Crash on save");
  await el.getByRole("button", { name: "Send" }).click();
  await expect(el.getByRole("heading", { name: "Crash on save" })).toBeVisible();
  const { cards } = await boards.get(page)!.api.list({ id: "op" }, { kind: "bug" });
  const context = cards.find((c: { title: string }) => c.title === "Crash on save").context;
  expect(context).toMatchObject({ page: "/", language: expect.any(String), viewport: expect.stringMatching(/^\d+x\d+$/) });
  expect(context).not.toHaveProperty("browser");
  expect([context.error1, context.error2].sort()).toEqual([
    expect.stringMatching(/^RangeError: too deep, \d+s before$/),
    expect.stringMatching(/^TypeError: x is undefined( at [^ ]+:\d+)?, \d+s before$/),
  ]);
});

test("keyboard: tabs with arrows, visible focus, Escape returns focus", async ({ page }) => {
  const el = await open(page);
  await el.getByRole("tab", { name: "Feature requests" }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(el.getByRole("tab", { name: "Bug reports" })).toHaveAttribute("aria-selected", "true");
  await expect(el.getByRole("tab", { name: "Bug reports" })).toBeFocused();
  const outline = await el.getByRole("tab", { name: "Bug reports" }).evaluate((b) => getComputedStyle(b).outlineStyle);
  expect(outline).toBe("solid");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Enter");
  await expect(el.getByLabel("Title")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(el.getByRole("button", { name: "Request a feature" })).toBeFocused();
});

test("every ::part and every --fb-* token has an effect", async ({ page }) => {
  await open(page);
  await page.locator("feedback-board").getByRole("button", { name: "Request a feature" }).click();
  const parts: string[] = themeParts;
  await page.locator("#extra").evaluate((s, parts) => {
    s.textContent = parts.map((p) => `feedback-board::part(${p}){outline:3px dotted rgb(1, 2, 3)}`).join("\n");
  }, parts);
  // Parts present in this state (the happy-dom contract test checks that all parts render).
  const result = await page.evaluate((parts) => {
    const root = document.querySelector("feedback-board")!.shadowRoot!;
    const present = parts.filter((p) => root.querySelector(`[part~="${p}"]`));
    const unstyled = present.filter((p) => getComputedStyle(root.querySelector(`[part~="${p}"]`)!).outlineColor !== "rgb(1, 2, 3)");
    return { present: present.length, unstyled };
  }, parts);
  expect(result.unstyled).toEqual([]);
  expect(result.present).toBeGreaterThanOrEqual(25);

  await page.locator("#extra").evaluate((s) => (s.textContent = ""));

  // Token -> where it shows. Each is set to a distinctive value and must change that computed style.
  const probes: Record<string, [string, string, string]> = {
    "--fb-font": [":host", "fontFamily", "monospace"],
    "--fb-font-size": [":host", "fontSize", "23px"],
    "--fb-fg": [":host", "color", "rgb(9, 8, 7)"],
    "--fb-bg": [":host", "backgroundColor", "rgb(9, 8, 7)"],
    "--fb-muted": ["[part~=empty]", "color", "rgb(9, 8, 7)"],
    "--fb-surface": ["[part~=card]", "backgroundColor", "rgb(9, 8, 7)"],
    "--fb-column-bg": ["[part~=column]", "backgroundColor", "rgb(9, 8, 7)"],
    "--fb-border": ["[part~=card]", "borderTopColor", "rgb(9, 8, 7)"],
    "--fb-accent": ["[part~=button-primary]", "backgroundColor", "rgb(9, 8, 7)"],
    "--fb-accent-fg": ["[part~=button-primary]", "color", "rgb(9, 8, 7)"],
    "--fb-danger": ["[part~=error]", "color", "rgb(9, 8, 7)"],
    "--fb-focus": ["input[required]", "outlineColor", "rgb(9, 8, 7)"],
    "--fb-radius": ["[part~=card]", "borderTopLeftRadius", "13px"],
    "--fb-gap": [".cols", "columnGap", "31px"],
    "--fb-column-min": [".cols", "gridTemplateColumns", "900px"],
  };
  expect(Object.keys(probes).sort()).toEqual([...(themeTokens as string[])].sort());
  const dead = await page.evaluate(async (probes) => {
    const host = document.querySelector("feedback-board") as HTMLElement;
    const root = host.shadowRoot!;
    (root.querySelector("input[required]") as HTMLElement).focus();
    const read = (sel: string, prop: string) => {
      const node = sel === ":host" ? host : (root.querySelector(sel) as Element);
      return (getComputedStyle(node) as unknown as Record<string, string>)[prop];
    };
    const out: string[] = [];
    for (const [token, [sel, prop, value]] of Object.entries(probes)) {
      const before = read(sel, prop);
      host.style.setProperty(token, value);
      const after = read(sel, prop);
      host.style.removeProperty(token);
      if (before === after) out.push(`${token} (${sel} ${prop} stayed ${before})`);
    }
    return out;
  }, probes);
  expect(dead).toEqual([]);
});

test.describe("phone width (375x740)", () => {
  test.use({ viewport: { width: 375, height: 740 }, isMobile: true, hasTouch: true });

  /**
   * What sticks out sideways: the page's horizontal overflow, whether the board
   * fits the viewport, and every element of the board that leaves the board's
   * box without a scrolling or clipping ancestor inside the board.
   */
  async function sideways(page: Page) {
    return page.evaluate(() => {
      const doc = document.documentElement;
      const host = document.querySelector("feedback-board")!;
      const box = host.getBoundingClientRect();
      const clipped = (node: Element) => {
        for (let p = node.parentElement; p; p = p.parentElement) {
          if (getComputedStyle(p).overflowX !== "visible") return true;
        }
        return false;
      };
      const out = [...host.shadowRoot!.querySelectorAll("*")]
        .filter((node) => {
          const r = node.getBoundingClientRect();
          return (r.width > 0 || r.height > 0) && (r.left < box.left - 0.5 || r.right > box.right + 0.5) && !clipped(node);
        })
        .map((node) => `${node.localName}[part=${node.getAttribute("part") ?? ""}]`);
      return { page: doc.scrollWidth - doc.clientWidth, fits: box.right <= doc.clientWidth + 0.5, out };
    });
  }

  test("no horizontal overflow; columns stacked; vote and compose work", async ({ page }) => {
    const el = await open(page);
    expect(await sideways(page)).toEqual({ page: 0, fits: true, out: [] });

    // Every shown stage column (the other tab's panel is not rendered) is wide enough to read and lies inside the board.
    const columns = await el.evaluate((host) => {
      const box = host.getBoundingClientRect();
      return [...host.shadowRoot!.querySelectorAll("[part~=column]")]
        .map((c) => c.getBoundingClientRect())
        .filter((r) => r.width > 0)
        .map((r) => ({ width: Math.round(r.width), inside: r.left >= box.left - 0.5 && r.right <= box.right + 0.5 }));
    });
    expect(columns.length).toBeGreaterThanOrEqual(4);
    for (const column of columns) expect(column).toEqual({ width: expect.any(Number), inside: true });
    expect(Math.min(...columns.map((c) => c.width))).toBeGreaterThanOrEqual(200);

    // A card further down is reachable and its vote button works by touch.
    const vote = el.getByRole("article", { name: "Export to CSV" }).getByRole("button", { name: /I want this/ });
    await vote.tap();
    await expect(vote).toHaveAttribute("aria-pressed", "true");

    // The compose form opens, fits, and sends.
    await el.getByRole("button", { name: "Request a feature" }).tap();
    await el.getByLabel("Title").fill("Phone layout");
    await el.getByLabel("Details (optional)").fill("Typed on a small screen.");
    expect(await sideways(page)).toEqual({ page: 0, fits: true, out: [] });
    const send = el.getByRole("button", { name: "Send" });
    await send.scrollIntoViewIfNeeded();
    await expect(send).toBeInViewport();
    await send.tap();
    await expect(el.getByRole("heading", { name: "Phone layout" })).toBeVisible();
    expect(await sideways(page)).toEqual({ page: 0, fits: true, out: [] });
  });

  test("bug form with technical details and the changelog fit the width", async ({ page }) => {
    const el = await open(page);
    await page.evaluate(() => {
      setTimeout(() => {
        throw new TypeError(`a long error message without spaces ${"x".repeat(150)}`);
      });
    });
    await el.getByRole("tab", { name: "Bug reports" }).tap();
    await el.getByRole("button", { name: "Report a bug" }).tap();
    await el.getByText("Technical details", { exact: true }).tap();
    await expect(el.getByText("Recent error 1", { exact: true })).toBeVisible();
    expect(await sideways(page)).toEqual({ page: 0, fits: true, out: [] });
    await el.getByLabel("Title").fill("Crash on a phone");
    const send = el.getByRole("button", { name: "Send" });
    await send.scrollIntoViewIfNeeded();
    await expect(send).toBeInViewport();
    await send.tap();
    await expect(el.getByRole("heading", { name: "Crash on a phone" })).toBeVisible();
    await el.getByRole("tab", { name: "Changelog" }).tap();
    await expect(el.getByRole("link", { name: "Read more" })).toBeVisible();
    expect(await sideways(page)).toEqual({ page: 0, fits: true, out: [] });
  });
});
