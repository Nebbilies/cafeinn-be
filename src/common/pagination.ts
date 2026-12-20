import { z } from "zod";
import { MAX_SIGNED_INT } from "./constants/database-limits.constants.ts";
import {
  DEFAULT_PAGE,
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
} from "./constants/pagination.constants.ts";

const pageNumber = z.int().min(1);
const pageSize = pageNumber.max(MAX_PAGE_SIZE);
export const paginationParameters = {
  page: pageNumber.default(DEFAULT_PAGE),
  pageSize: pageSize.default(DEFAULT_PAGE_SIZE),
};

function fromQuery(value: unknown) {
  return typeof value === "string" && /^\d+$/.test(value)
    ? Number(value)
    : value;
}

export function validPageOffset(page: PageRequest) {
  return pageOffset(page) <= MAX_SIGNED_INT;
}

export const paginationQuery = z
  .object({
    page: z.preprocess(fromQuery, paginationParameters.page),
    pageSize: z.preprocess(fromQuery, paginationParameters.pageSize),
  })
  .refine(validPageOffset, {
    path: ["page"],
    message: "Page offset is too large.",
  });

type PageRequest = { page: number; pageSize: number };

export function pageOffset({ page, pageSize }: PageRequest) {
  return (page - 1) * pageSize;
}

export function pageResult<T>(
  items: T[],
  { page, pageSize }: PageRequest,
  totalItems: number,
) {
  return {
    items,
    pagination: {
      page,
      pageSize,
      totalItems,
      totalPages: Math.ceil(totalItems / pageSize),
    },
  };
}

export function paginatedResponse<T extends z.ZodType>(item: T) {
  return z.object({
    items: z.array(item),
    pagination: z.object({
      page: pageNumber,
      pageSize,
      totalItems: z.int().min(0),
      totalPages: z.int().min(0),
    }),
  });
}
