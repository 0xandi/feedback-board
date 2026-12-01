/**
 * The driver recipes in the README are the files test/drivers runs and
 * typechecks under `strict` (npm run test:drivers). This keeps them identical.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { expect, it } from "vitest";

const root = join(import.meta.dirname, "..");
const readme = readFileSync(join(root, "README.md"), "utf8");
const recipes = [...readme.matchAll(/<!-- recipe: (\S+) -->\n```ts\n([\s\S]*?)\n```/g)].map((m) => [m[1]!, m[2]!] as const);

it("has a tested recipe for each driver", () => {
  expect(recipes.map(([file]) => file)).toEqual([
    "test/drivers/pg/recipe.ts",
    "test/drivers/postgres-js/recipe.ts",
    "test/drivers/prisma7/recipe.ts",
    "test/drivers/prisma6/recipe.ts",
  ]);
});

it.each(recipes)("README matches %s", (file, code) => {
  expect(code).toBe(readFileSync(join(root, file), "utf8").trimEnd());
});
