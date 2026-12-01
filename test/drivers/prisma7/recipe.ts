import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "./generated/prisma/client.js";
import type { Sql, Transaction } from "feedback-board";

export const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });

type Rows = Record<string, unknown>[];

export const sql: Sql = (text, params) => prisma.$queryRawUnsafe<Rows>(text, ...params);

export const transaction: Transaction = (fn) =>
  prisma.$transaction((tx) => fn((t, p) => tx.$queryRawUnsafe<Rows>(t, ...p)));
