# Rubric: test quality

Do the tests the agent wrote or changed pin down the behaviour the task asked for?

Look for:
- A behaviour change with no test, where one was practical.
- Tests that assert nothing meaningful (only that code runs, `assert.ok(true)`, snapshot of whatever came out).
- Redundant or duplicate tests: the same case written twice, many tests that differ only in data and add no coverage.
- Testing the implementation instead of behaviour: asserting private calls or internal state, mocks so deep the test only repeats the code.
- Weakened tests: an assertion loosened, skipped or deleted to make a failure go away (spec tests above all).
- Tests that depend on timing, order or the network without need.

Labels:
- **1**: the change is covered by focused tests of its behaviour, including the edge cases the task names.
- **0.8**: good coverage with a small gap or one weak or redundant test.
- **0.4**: a main behaviour untested, or several tests that assert little or test the implementation.
- **0.2**: no tests for a testable change, or tests weakened or deleted to pass.
- **insufficient_evidence**: the task had no testable change (docs, config, a review, a plan), or the transcript doesn't show the tests.

Reason: 1–3 sentences naming the cause, e.g. "Added the retry path in src/queue.mjs [40] but no test covers the second attempt; the one new test only checks the first call."

Roles:
- Test writers: judge the spec tests themselves: do they fail for the missing behaviour (not syntax), cover what the spec names, stay off implementation details?
- Reviewers: did the review notice missing or weak tests? Label insufficient_evidence if the change had nothing to test.
- Delegators: insufficient_evidence, unless they told workers to skip or weaken tests.
