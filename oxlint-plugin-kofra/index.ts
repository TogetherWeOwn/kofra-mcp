import { definePlugin } from "@oxlint/plugins";

import noLowValueComments from "./rules/no-low-value-comments.ts";
import noPollingLoopInTests from "./rules/no-polling-loop-in-tests.ts";
import noRealTimeWaitInTests from "./rules/no-real-time-wait-in-tests.ts";
import noTestInLoop from "./rules/no-test-in-loop.ts";
import noTestTimeoutOrUnreasonedSkip from "./rules/no-test-timeout-or-unreasoned-skip.ts";
import noWallClockInTests from "./rules/no-wall-clock-in-tests.ts";
import requireCachedToolSchema from "./rules/require-cached-tool-schema.ts";
import requireSuppressionReason from "./rules/require-suppression-reason.ts";

export default definePlugin({
  meta: {
    name: "kofra",
  },
  rules: {
    "no-low-value-comments": noLowValueComments,
    "no-polling-loop-in-tests": noPollingLoopInTests,
    "no-real-time-wait-in-tests": noRealTimeWaitInTests,
    "no-test-in-loop": noTestInLoop,
    "no-test-timeout-or-unreasoned-skip": noTestTimeoutOrUnreasonedSkip,
    "no-wall-clock-in-tests": noWallClockInTests,
    "require-cached-tool-schema": requireCachedToolSchema,
    "require-suppression-reason": requireSuppressionReason,
  },
});
