import assert from "node:assert/strict";
import test from "node:test";
import {
  canMarkReviewed,
  canUndoReview,
  parseReviewState,
  reviewChanged,
  reviewDetail,
  reviewStatusLabel,
} from "../web/src/class/hosted-review.ts";

const CTX = {
  project_id: "11111111-1111-4111-8111-111111111111",
  source_id: "22222222-2222-4222-8222-222222222222",
  agent: "codex",
  session_id: "s1",
} as const;

function base(overrides: Record<string, unknown> = {}) {
  return {
    schema_version: 1,
    ...CTX,
    state_version: 0,
    current_event_count: 2,
    current_max_source_sequence: 10,
    reviewed_event_count: null,
    reviewed_max_source_sequence: null,
    reviewed_at: null,
    is_reviewed: false,
    ...overrides,
  };
}

test("parseReviewState accepts valid unreviewed/reviewed states", () => {
  const unreviewed = parseReviewState(base(), CTX);
  assert.ok(unreviewed);
  assert.equal(unreviewed.is_reviewed, false);

  const reviewed = parseReviewState(
    base({
      state_version: 3,
      reviewed_event_count: 2,
      reviewed_max_source_sequence: 10,
      reviewed_at: "2026-12-07T00:00:00Z",
      is_reviewed: true,
    }),
    CTX,
  );
  assert.ok(reviewed);
  assert.equal(reviewed.is_reviewed, true);
});

test("parseReviewState rejects identity/schema/anchor/derived mismatches", () => {
  assert.equal(parseReviewState(base({ schema_version: 2 }), CTX), null);
  assert.equal(
    parseReviewState(base({ project_id: "33333333-3333-4333-8333-333333333333" }), CTX),
    null,
  );
  assert.equal(parseReviewState(base({ source_id: "bad" }), CTX), null);
  assert.equal(parseReviewState(base({ agent: "claude" }), CTX), null);
  assert.equal(parseReviewState(base({ session_id: "" }), CTX), null);
  // count 0 requires null max
  assert.equal(
    parseReviewState(base({ current_event_count: 0, current_max_source_sequence: 1 }), CTX),
    null,
  );
  // count > 0 requires positive max
  assert.equal(
    parseReviewState(base({ current_event_count: 1, current_max_source_sequence: null }), CTX),
    null,
  );
  // partial anchor
  assert.equal(
    parseReviewState(
      base({ reviewed_event_count: 1, reviewed_max_source_sequence: null, reviewed_at: null }),
      CTX,
    ),
    null,
  );
  // anchor present but is_reviewed false because revision mismatch is allowed? no - mismatch means is_reviewed must be false
  assert.ok(
    parseReviewState(
      base({
        state_version: 1,
        reviewed_event_count: 1,
        reviewed_max_source_sequence: 9,
        reviewed_at: "2026-12-07T00:00:00Z",
        is_reviewed: false,
      }),
      CTX,
    ),
  );
  // derived mismatch (claims reviewed but revision differs)
  assert.equal(
    parseReviewState(
      base({
        state_version: 1,
        reviewed_event_count: 1,
        reviewed_max_source_sequence: 9,
        reviewed_at: "2026-12-07T00:00:00Z",
        is_reviewed: true,
      }),
      CTX,
    ),
    null,
  );
  // derived mismatch (claims not reviewed but revision matches)
  assert.equal(
    parseReviewState(
      base({
        state_version: 1,
        reviewed_event_count: 2,
        reviewed_max_source_sequence: 10,
        reviewed_at: "2026-12-07T00:00:00Z",
        is_reviewed: false,
      }),
      CTX,
    ),
    null,
  );
  // bad timestamp
  assert.equal(
    parseReviewState(
      base({
        state_version: 1,
        reviewed_event_count: 2,
        reviewed_max_source_sequence: 10,
        reviewed_at: "yesterday",
        is_reviewed: true,
      }),
      CTX,
    ),
    null,
  );
  // anchor with state_version 0 is impossible
  assert.equal(
    parseReviewState(
      base({
        state_version: 0,
        reviewed_event_count: 2,
        reviewed_max_source_sequence: 10,
        reviewed_at: "2026-12-07T00:00:00Z",
        is_reviewed: true,
      }),
      CTX,
    ),
    null,
  );
  // reviewed count cannot exceed current count (append-only)
  assert.equal(
    parseReviewState(
      base({
        state_version: 1,
        current_event_count: 2,
        current_max_source_sequence: 10,
        reviewed_event_count: 3,
        reviewed_max_source_sequence: 10,
        reviewed_at: "2026-12-07T00:00:00Z",
        is_reviewed: false,
      }),
      CTX,
    ),
    null,
  );
  // reviewed max cannot exceed current max (append-only)
  assert.equal(
    parseReviewState(
      base({
        state_version: 1,
        current_event_count: 2,
        current_max_source_sequence: 10,
        reviewed_event_count: 2,
        reviewed_max_source_sequence: 11,
        reviewed_at: "2026-12-07T00:00:00Z",
        is_reviewed: false,
      }),
      CTX,
    ),
    null,
  );
  // unsafe ints
  assert.equal(parseReviewState(base({ state_version: -1 }), CTX), null);
  assert.equal(parseReviewState(base({ current_event_count: 1.2 }), CTX), null);
  assert.equal(
    parseReviewState(
      base({ current_max_source_sequence: 9007199254740992, current_event_count: 1 }),
      CTX,
    ),
    null,
  );
});

test("review helpers reflect evidence and actions", () => {
  const none = parseReviewState(
    base({ current_event_count: 0, current_max_source_sequence: null }),
    CTX,
  );
  assert.ok(none);
  assert.equal(canMarkReviewed(none), false);
  assert.equal(canUndoReview(none), false);
  assert.match(reviewStatusLabel(none), /No stored evidence/);

  const unreviewed = parseReviewState(base(), CTX)!;
  assert.equal(canMarkReviewed(unreviewed), true);
  assert.equal(canUndoReview(unreviewed), false);

  const reviewed = parseReviewState(
    base({
      state_version: 2,
      reviewed_event_count: 2,
      reviewed_max_source_sequence: 10,
      reviewed_at: "2026-12-07T00:00:00Z",
      is_reviewed: true,
    }),
    CTX,
  )!;
  assert.equal(canMarkReviewed(reviewed), false);
  assert.equal(canUndoReview(reviewed), true);
  assert.match(reviewDetail(reviewed), /personal review decision/);

  const reopened = parseReviewState(
    base({
      state_version: 2,
      current_event_count: 3,
      current_max_source_sequence: 11,
      reviewed_event_count: 2,
      reviewed_max_source_sequence: 10,
      reviewed_at: "2026-12-07T00:00:00Z",
      is_reviewed: false,
    }),
    CTX,
  )!;
  assert.equal(canMarkReviewed(reopened), true);
  assert.equal(canUndoReview(reopened), true);
  assert.equal(reviewChanged(reviewed, reopened), true);
});
