import { afterAll, it } from "vitest";

import { prisma, sql, transaction } from "./prisma7/recipe.js";
import { runScenario } from "./scenario.js";

afterAll(() => prisma.$disconnect());

it("runs the board on Prisma 7 with @prisma/adapter-pg", () => runScenario("prisma7", { sql, transaction }));
