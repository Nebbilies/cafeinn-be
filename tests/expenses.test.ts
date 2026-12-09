import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.ts";
import { serve } from "./support/http-fixture.ts";

const expenses = "/api/v1/expenses";

test("expense routes require staff auth and reject cross-origin writes before database access", async (context) => {
  const base = await serve(createApp(), context);
  for (const [method, path] of [
    ["GET", expenses],
    ["GET", `${expenses}/1`],
    ["POST", expenses],
    ["PATCH", `${expenses}/1`],
    ["POST", `${expenses}/1/cancel`],
  ]) {
    const anonymous = await fetch(base + path, { method });
    assert.equal(anonymous.status, 401);
    assert.equal((await anonymous.json()).error.code, "SESSION_REQUIRED");
    assert.equal(anonymous.headers.get("cache-control"), "private, no-store");
    if (method !== "GET") {
      const crossOrigin = await fetch(base + path, {
        method,
        headers: { Origin: "https://outside.example" },
      });
      assert.equal(crossOrigin.status, 403);
      assert.equal((await crossOrigin.json()).error.code, "ORIGIN_REJECTED");
    }
  }
});

test("expense routes reject invalid filters, dates, identifiers and revision input", async (context) => {
  const base = await serve(createApp(), context);
  const headers = {
    cookie: "cafeinn_session=" + "a".repeat(64),
    "content-type": "application/json",
  };
  for (const filter of [
    "fromDate=2026-12-02&toDate=2026-12-01",
    "category=H6",
    "pageSize=51",
    "page=1&page=2",
    "sort=amount.desc",
    "status=deleted",
    "fromDate=2026-02-29",
    "page=42949674&pageSize=50",
  ]) {
    const result = await fetch(base + expenses + "?" + filter, { headers });
    assert.equal(result.status, 400, filter);
  }

  for (const [method, path, body] of [
    ["GET", `${expenses}/1e1`, undefined],
    ["POST", expenses, { occurredOn: "2026-11-30" }],
    [
      "POST",
      expenses,
      {
        allocationEndsOn: "bad-date",
        monthlyStatementReceivedOn: "2026-12-02",
        allocationBasis: "November statement",
        amount: 1000,
        category: "H4",
        description: "Electricity",
        sourceCode: "UTILITY/NOVEMBER",
      },
    ],
    ["PATCH", `${expenses}/1`, { revision: 1, reason: "No change" }],
    ["POST", `${expenses}/1/cancel`, { revision: 0, reason: "Void" }],
  ] as const) {
    const result = await fetch(base + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    assert.equal(result.status, 400, `${method} ${path}`);
    assert.equal((await result.json()).error.code, "INVALID_INPUT");
  }
});

test("Swagger and OpenAPI expose the expense contract", async (context) => {
  const base = await serve(createApp(), context);
  const specification = await (await fetch(base + "/api-docs.json")).json();
  const path = specification.paths[expenses];
  const detail = specification.paths[expenses + "/{id}"];
  const cancel = specification.paths[expenses + "/{id}/cancel"].post;
  const required =
    path.post.requestBody.content["application/json"].schema.required;
  assert.ok(required.includes("sourceCode"));
  assert.ok(required.includes("allocationEndsOn"));
  assert.ok(!required.includes("monthlyStatementReceivedOn"));
  assert.equal(
    path.post.responses["201"].content["application/json"].schema
      .additionalProperties,
    false,
  );
  assert.deepEqual(
    path.get.parameters.map(({ name }: { name: string }) => name),
    ["page", "pageSize", "fromDate", "toDate", "category", "status", "sort"],
  );
  assert.deepEqual(detail.patch.security, [{ staffCookie: [] }]);
  assert.match(cancel.description, /expenses\.manage/);
  assert.ok(cancel.responses["409"]);
  assert.equal((await fetch(base + "/api-docs/")).status, 200);
});
