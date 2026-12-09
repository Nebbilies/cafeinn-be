import type { Request, Response } from "express";
import { resourceId } from "../../common/schemas/resource-id.schema.ts";
import { requireToken } from "../auth/auth-cookie.ts";
import {
  createReportSchema,
  reportListQuery,
  reportPeriodQuery,
} from "./profit-reports.schema.ts";
import {
  createProfitReport,
  exportProfitReport,
  listProfitReports,
  profitReportDetail,
  reportExpenseSummary,
  reportRevenueSummary,
  reviewProfitReport,
} from "./profit-reports.service.ts";

export async function list(req: Request, res: Response) {
  res.json(
    await listProfitReports(
      requireToken(req),
      reportListQuery.parse(req.query),
    ),
  );
}

export async function expenseSummary(req: Request, res: Response) {
  res.json(
    await reportExpenseSummary(
      requireToken(req),
      reportPeriodQuery.parse(req.query),
    ),
  );
}

export async function revenueSummary(req: Request, res: Response) {
  res.json(await reportRevenueSummary(requireToken(req), reportPeriodQuery.parse(req.query)));
}

export async function create(req: Request, res: Response) {
  res
    .status(201)
    .json(
      await createProfitReport(
        requireToken(req),
        createReportSchema.parse(req.body),
      ),
    );
}

export async function detail(req: Request, res: Response) {
  res.json(
    await profitReportDetail(
      requireToken(req),
      resourceId.parse(req.params.id),
    ),
  );
}

export async function check(req: Request, res: Response) {
  res.json(
    await reviewProfitReport(
      requireToken(req),
      resourceId.parse(req.params.id),
    ),
  );
}

export async function download(req: Request, res: Response) {
  const { csv, filename } = await exportProfitReport(
    requireToken(req),
    resourceId.parse(req.params.id),
    req.method === "GET",
  );
  res.attachment(filename).type("text/csv").send(csv);
}
