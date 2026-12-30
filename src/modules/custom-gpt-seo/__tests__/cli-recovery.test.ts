import assert from "node:assert/strict";
import test from "node:test";

import { describeCliReason } from "../cli-queue";

test("CLI progress and analysis errors have separate operator guidance", () => {
  assert.match(describeCliReason("CLI_PROGRESS_UNAVAILABLE"), /tiến độ/);
  assert.match(describeCliReason("CLI_REPEATED_SCHEMA_ERROR"), /3 sản phẩm/);
  assert.match(describeCliReason("MCP_INVALID_ARGUMENTS"), /dữ liệu/);
  assert.doesNotMatch(describeCliReason("CLI_PROTOCOL_ERROR"), /phiên bản/);
});
