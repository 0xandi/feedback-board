import { afterAll, it } from "vitest";

import { pool, sql, transaction } from "./pg/recipe.js";
import { runScenario } from "./scenario.js";

afterAll(() => pool.end());

it("runs the board on node-postgres", () => runScenario("pg", { sql, transaction }));
