import type { Request, Response } from "express";
import { resourceId } from "../../common/schemas/resource-id.schema.ts";
import { requireToken } from "../auth/auth-cookie.ts";
import {
  cancelExpenseSchema,
  createExpenseSchema,
  expenseListQuery,
  patchExpenseSchema,
} from "./expenses.schema.ts";
import {
  cancelExpense,
  createExpense,
  expenseDetail,
  listExpenses,
  updateExpense,
} from "./expenses.service.ts";

export async function list(req: Request, res: Response) {
  res.json(
    await listExpenses(requireToken(req), expenseListQuery.parse(req.query)),
  );
}

export async function create(req: Request, res: Response) {
  res
    .status(201)
    .json(
      await createExpense(
        requireToken(req),
        createExpenseSchema.parse(req.body),
      ),
    );
}

export async function detail(req: Request, res: Response) {
  res.json(
    await expenseDetail(requireToken(req), resourceId.parse(req.params.id)),
  );
}

export async function update(req: Request, res: Response) {
  res.json(
    await updateExpense(
      requireToken(req),
      resourceId.parse(req.params.id),
      patchExpenseSchema.parse(req.body),
    ),
  );
}

export async function cancel(req: Request, res: Response) {
  res.json(
    await cancelExpense(
      requireToken(req),
      resourceId.parse(req.params.id),
      cancelExpenseSchema.parse(req.body),
    ),
  );
}
