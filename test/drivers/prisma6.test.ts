import { afterAll, it } from "vitest";

import { prisma, sql, transaction } from "./prisma6/recipe.js";
import { runScenario } from "./scenario.js";

afterAll(() => prisma.$disconnect());

it("runs the board on Prisma 6", () => runScenario("prisma6", { sql, transaction }));
