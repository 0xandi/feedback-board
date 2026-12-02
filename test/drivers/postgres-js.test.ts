import { afterAll, it } from "vitest";

import { db, sql, transaction } from "./postgres-js/recipe.js";
import { runScenario } from "./scenario.js";

afterAll(() => db.end());

it("runs the board on postgres.js", () => runScenario("postgresjs", { sql, transaction }));
