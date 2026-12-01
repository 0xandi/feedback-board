import { describe, expect, it } from "vitest";

import { fromJson } from "../src/index.js";
import nuro from "./fixtures/nuro-changelog.json";
import { alice, make, request } from "./helpers.js";

const week26 = {
  id: "2025-06-27",
  title: "Week 26 Updates: Change log and Spain",
  date: "2025-06-27",
  sections: [
    {
      kind: "features",
      items: [
        "Ciao Italia: Added Idealista Italy",
        "Hola España: Added Idealista Spain",
        "Hola España: Added Fotocasa Spain Support",
        "Hello World: New change log page that will regularly show progress",
      ],
    },
    {
      kind: "improvements",
      items: ["Address field in the Listing Details modal is clickable and opens Google Maps with the the provided address"],
    },
    { kind: "fixes", items: ["added missing translations in 'manual add' form"] },
  ],
};

describe("changelog on the board", () => {
  it("renders nuro's public entries unchanged", async () => {
    const b = make({ changelog: fromJson(nuro) });
    const result = await b.api.changelog();
    expect(result.entries).toEqual([week26]);
    expect(result.stale).toBe(false);
    expect(Date.parse(result.fetchedAt!)).not.toBeNaN();
  });

  it("serves GET /changelog to signed-in users only, with a short private cache", async () => {
    const b = make({ changelog: fromJson(nuro) });
    const res = await request(b, "GET", "/changelog", { user: alice });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, max-age=60");
    expect(await res.json()).toMatchObject({ entries: [week26], stale: false, fetchedAt: expect.any(String) });
    expect((await request(b, "GET", "/changelog")).status).toBe(401);
    expect((await request(b, "POST", "/changelog", { user: alice, body: {} })).status).toBe(405);
  });

  it("without a source: 404 on the route, an empty api result and no changelog tab", async () => {
    const b = make();
    const res = await request(b, "GET", "/changelog", { user: alice });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: { code: "not_found" } });
    expect(await b.api.changelog()).toEqual({ entries: [], fetchedAt: null, stale: false });
    await b.api.migrate();
    expect((await b.api.list(alice, { kind: "feature" })).info.tabs).toEqual(["feature", "bug"]);
    const withSource = make({ changelog: fromJson(nuro) });
    expect((await withSource.api.list(alice, { kind: "feature" })).info.tabs).toEqual(["feature", "bug", "changelog"]);
  });

  it("rejects a changelog value that is not a source", () => {
    for (const bad of [{}, { read: () => [] }, { ttl: 1 }, { read: () => [], ttl: Number.NaN }, "feed.xml"]) {
      expect(() => make({ changelog: bad as never })).toThrow(/`changelog` must be a changelog source/);
    }
  });
});
