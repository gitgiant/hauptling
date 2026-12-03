## Decisions and why
- Tried holding cleared plan dependents while their dependency merge is in flight.
- This guard does not close the race: dependents can be released before merge starts.
- Existing plans intentionally allow dependents to stack on cleared heads.
- No regression test added; current plan tests show that a broad wait-for-merged change breaks stacking.
- Work is incomplete and needs a design-compatible merge/release ordering fix.
