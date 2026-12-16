# judge-coverage.jq (Issue #1485, S-03). Input: coverage.json (tools/e2e/coverage.mjs, from the runs of all shards together).
# Run with -e: exit 0 only when unknownCovers == 0, expectFail burndown has 0 unexpectedPass (top-level & per-area), and every area with a .min meets it using unmarked passing scenarios only.
# An area's minimum (tools/e2e/features/<領域>.min): `scenarios` (distinct unmarked passing scenarios of the area) and `coverage` (the covered share of its features, 0 to 1).
# An area with no .min is not judged on thresholds. Unknown covers, stale expectFail unexpectedPass counts, and each area below its minimum are named on stderr (debug).
def valid_expect_fail:
  type == "object"
  and (.total | type) == "number" and .total >= 0
  and (.failed | type) == "number" and .failed >= 0
  and (.unexpectedPass | type) == "number" and .unexpectedPass == 0
  and .total == (.failed + .unexpectedPass);
(select((.unknownCovers | type) != "number" or .unknownCovers != 0)
  | debug("E2E 網羅: unknownCovers は 0 でなければならない (got \(.unknownCovers))")
  | empty),
(select((.expectFail | valid_expect_fail) | not)
  | debug("E2E 網羅: expectFail burndown は unexpectedPass == 0 かつ整合した集計でなければならない (got \(.expectFail))")
  | empty),
(.perArea | to_entries[]
  | select((.value.expectFail | valid_expect_fail) | not)
  | debug("E2E 網羅: \(.key) の expectFail burndown は unexpectedPass == 0 かつ整合した集計でなければならない (got \(.value.expectFail))")
  | empty),
(.perArea | to_entries[] | select(.value.min != null)
  | select(.value.scenarios < .value.min.scenarios or .value.ratio < .value.min.coverage)
  | debug("E2E 網羅: \(.key) は最小 \(.value.min.scenarios) シナリオ・網羅率 \(.value.min.coverage) を下回る (シナリオ \(.value.scenarios)、網羅 \(.value.covered)/\(.value.features) = \(.value.ratio)、既知失敗 \(.value.expectFail.total // 0))")
  | empty),
((.unknownCovers | type) == "number" and .unknownCovers == 0
  and (.expectFail | valid_expect_fail)
  and (.perArea | to_entries | all(.[];
    (.value.expectFail | valid_expect_fail)
    and (.value.min == null or (.value.scenarios >= .value.min.scenarios and .value.ratio >= .value.min.coverage)))))
