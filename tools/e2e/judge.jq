# Harness V2 E2E gate (tools/e2e/judge.jq):
# Hardened against V1 blind spots:
# - Requires servedHeadersMatch == true and accessGate == true (fail-closed Access enforcement).
# - Requires achievedFps > 0 (0 FPS never passes).
# - Requires presentFps > 0 when presentFps is reported (real canvas presents, not just rAF).
# - Fails on any startStalls > 0 or engineLateWriteLost > 0.
# - Fails on skipped, dprOk == false, or scenario error (marked or unmarked).
# - Unmarked scenarios require ok == true and 0 pageErrors/consoleErrors/failedRequests/stuckToasts/engineStops.
# - Marked scenarios (expectFail != null) fail closed if ok == true (stale expectFail mark, S-03) or on browser/request errors or undeclared engine stops.
# - Enforces locked runtime allowlist for smoke, delivery, and page (0 suppressions) and regression (pre-existing baseline subset only).
def gating_marks:
  if . == null then []
  elif type == "array" then .
  else [.] end;
def mark_subset($allowed):
  (. as $actual |
    (($actual | length) <= ($allowed | length))
    and (all($actual[]; . as $m |
      ([$actual[] | select(. == $m)] | length) <= ([$allowed[] | select(. == $m)] | length))));
def is_gating_area:
  .area == "smoke" or .area == "regression" or .area == "delivery" or .area == "page";
def allowed_gating_suppression:
  if (is_gating_area | not) then true
  else
    ((.expectFail // null) | gating_marks) as $ef |
    ((.expectStop // null) | gating_marks) as $es |
    if ($ef | length) == 0 and ($es | length) == 0 then true
    elif ($es | length) > 0 and ($ef | length) == 0 then false
    elif .area == "regression" and (.name // .id) == "language-switch-all-7" then
      (($ef | mark_subset(["#1395", "new"])) and ($es | mark_subset(["#1395"])))
    else false
    end
  end;
(.[].scenarios[] | select(.expectFail != null and .ok == true)
  | debug("E2E 失敗: \(.name // .id) は印 \(.expectFail) の付いた既知の欠陥だが通った (stale expectFail)。印を外す") | empty),
(length >= 1 and all(.[];
  .servedHeadersMatch == true and .accessGate == true and .error == null
  and (.display.achievedFps | type) == "number" and .display.achievedFps > 0
  and (.display.presentFps == null or ((.display.presentFps | type) == "number" and .display.presentFps > 0))
  and (.scenarios | length) >= 1
  and (([.scenarios[] | select(is_gating_area) | [(.name // .id), (.repeat // 1)]] | length == (unique | length)))
  and all(.scenarios[];
    allowed_gating_suppression
    and .skipped != true and .dprOk != false and .error == null
    and (.startStalls // 0) == 0
    and (.engineLateWriteLost // 0) == 0
    and (.presentFps == null or ((.presentFps | type) == "number" and .presentFps > 0))
    and (if .expectFail != null
      then .ok != true and .pageErrors == 0 and .consoleErrors == 0 and .failedRequests == 0
        and (.expectStop != null or ((.engineStops // 0) == 0 and (.engineStuckRunning // false) == false))
      else (.ok == true and .pageErrors == 0 and .consoleErrors == 0 and .failedRequests == 0 and .stuckToasts == 0) end))))
