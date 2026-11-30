# Harness V2 E2E gate (tools/e2e/judge.jq):
# Hardened against V1 blind spots:
# - Requires achievedFps > 0 (0 FPS never passes).
# - Requires presentFps > 0 when presentFps is reported (real canvas presents, not just rAF).
# - Fails on any startStalls > 0 or engineLateWriteLost > 0.
# - Fails on skipped, dprOk == false, or scenario error (marked or unmarked).
# - Unmarked scenarios require ok == true and 0 pageErrors/consoleErrors/failedRequests/stuckToasts/engineStops.
(.[].scenarios[] | select(.expectFail != null and .ok == true)
  | debug("E2E 警告: \(.name) は印 \(.expectFail) の付いた既知の欠陥だが通った。印を外す") | empty),
(length >= 1 and all(.[];
  .servedHeadersMatch == true and .error == null
  and (.display.achievedFps | type) == "number" and .display.achievedFps > 0
  and (.display.presentFps == null or ((.display.presentFps | type) == "number" and .display.presentFps > 0))
  and (.scenarios | length) >= 1
  and all(.scenarios[];
    .skipped != true and .dprOk != false and .error == null
    and (.startStalls // 0) == 0
    and (.engineLateWriteLost // 0) == 0
    and (.presentFps == null or ((.presentFps | type) == "number" and .presentFps > 0))
    and (if .expectFail != null
      then .pageErrors == 0 and .consoleErrors == 0 and .failedRequests == 0
        and (.expectStop != null or ((.engineStops // 0) == 0 and (.engineStuckRunning // false) == false))
      else (.ok == true and .pageErrors == 0 and .consoleErrors == 0 and .failedRequests == 0 and .stuckToasts == 0) end))))
