# 0010 - Last-letter rule switch

## Status

Accepted (2026-12-03). Amends ADR 0009's last-draft rule; the rest of ADR 0009 stands.

## Context

ADR 0009's last-draft rule stops the last draft (every place under the cap taken, no other draft open) from being
submitted while any expected ULB is in no letter. A letter can't hold an ineligible ULB, so in practice the last draft
waits until every remaining ULB becomes eligible, and the eligible ULBs already in it wait too.

The program team wants States to claim ULBs as and when they become eligible. The rule exists because of the cap, not
the claim amount: once every place is used, a ULB in no letter has nowhere left to go. Turning it off therefore has
a cost, which the State has to see.

## Decision

**A formjson switch, on unless switched off.** formjson 26 `meta.lastLetterNeedsAllUlbs` (read by
`ClaimLetterFormJsonService`). Only an explicit `false` turns the rule off; a missing key, `true` or any other value
keeps it on, so deploying the code changes nothing and removing the key turns the rule back on. An unseeded year keeps
it on too.

**Off means warn and confirm, not silence.** The last draft with ULBs in no letter:

- the detail shows an amber note instead of the blocking one, and the "Submit to MoHUA?" dialog names the cost;
- the request carries `confirmedUlbsLeftOut`, the number of left-out ULBs the warning showed. Submit refuses with
  409 `ULBS_LEFT_OUT_NOT_CONFIRMED` (naming the ULBs) while more are left out than that. A count, not a yes/no,
  because the set can grow after the warning: a page that loaded before this draft became the last, or the same
  draft dropping ULBs in another tab;
- both submit checks (before and inside the transaction) apply it, as they apply the rule;
- the submit's history row stores the ULBs left out (`ulbsLeftOut`, from the check inside the transaction), since
  the expected set changes over time and this can't be rebuilt later. Nothing displays it yet.

With the rule on, `confirmedUlbsLeftOut` is ignored and the 400 stays as before.

**The read paths carry the switch** (`lastLetterNeedsAllUlbs` on the eligibility summary, the claim context and the
detail), so the list banner, the ULB picker's note and the detail pick their wording. `isLastPlace` and
`remainingUlbCount` are computed in both modes.

## Consequences

- A ULB left out of the last letter has no place for this installment until a letter is returned (which frees one),
  or the cap is raised. 10 (`CLAIM_LETTER_MAX_LETTERS_LIMIT`, and the schemas' `batchNumber` bounds) is the ceiling
  without a code change.
- MoHUA's "ULBs pending" and balance stay above zero for such a State; installment 2 must allow for that.
- Go-live is a formjson edit, `meta.maxClaimLetters` and `meta.lastLetterNeedsAllUlbs: false`, followed by clearing
  the no-TTL FormJson cache (`formJson:<NODE_ENV>:*`).
