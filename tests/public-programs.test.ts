import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.ts";
import { expectInvalidQueries, openApiParameters } from "./support/http-contract.ts";
import { serve } from "./support/http-fixture.ts";

test("public program routes validate input and publish anonymous OpenAPI operations", async (context) => {
  const base = await serve(createApp(), context);
  const path = "/api/v1/public/programs";
  await expectInvalidQueries(base, path, [
    "fromDate=2030-02-30", "fromDate=2030-05-08&toDate=2030-05-07", "pageSize=51", "search=a&search=b", "status=DRAFT",
  ]);
  const invalidId = await fetch(base + path + "/0");
  assert.equal(invalidId.status, 400);
  assert.match((await invalidId.json()).error.message, /Check the program ID/);
  const docs = await (await fetch(base + "/api-docs.json")).json();
  assert.deepEqual(Object.keys(openApiParameters(docs.paths[path].get)), ["fromDate", "toDate", "search", "page", "pageSize"]);
  for (const route of [path, path + "/{programId}"]) {
    assert.deepEqual(docs.paths[route].get.security, []);
    assert.ok(docs.paths[route].get.responses["200"].content["application/json"].schema);
  }
  const responseSchema = (route: string) => docs.paths[route].get.responses["200"].content["application/json"].schema;
  assert.equal(responseSchema(path).properties.items.items.properties.artistNames.items.type, "string");
  assert.equal(responseSchema(path + "/{programId}").properties.venueName.nullable, true);
  assert.equal((await fetch(base + "/api-docs/")).status, 200);
});
