import { PrismaClient } from "@prisma/client";
import type { Sql, Transaction } from "feedback-board";

export const prisma = new PrismaClient();

type Rows = Record<string, unknown>[];

export const sql: Sql = (text, params) => prisma.$queryRawUnsafe<Rows>(text, ...params);

export const transaction: Transaction = (fn) =>
  prisma.$transaction((tx) => fn((t, p) => tx.$queryRawUnsafe<Rows>(t, ...p)));
