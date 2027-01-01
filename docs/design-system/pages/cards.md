# Fact cards

## Job

Track a short sequence of author-reported values beside the source lines that support it.

## Use

Use cards to show how named values change from one step to the next. Give every card a concise summary and a source anchor.

## Don't use

Use prose when there are no values to compare. Do not imply that ArchLens checked whether an authored value is correct.

## Realised by

Rust reports use `illustration.rows[].cards` in `archlens-report/1`. The HTML renderer shares the report's source panels and picture handling.

## States

A card row has one to four cards. A row may have a `title` and one-line `note`. Each card has a nonblank `title`, `summary`, nonempty `facts`, and the same source `anchors` used by a picture frame. A fact has a nonblank string `label` and `value`; labels are unique within a card. `fault` is optional and defaults to false.

Cards either all have both `png` and `alt`, or all omit them. A row-wide `crop: [left, top, width, height]` applies only when the cards have pictures. Text-only cards do not load art.

ArchLens aligns the union of fact labels in first-seen order. A present value on the first card is unchanged. Later cards compare the exact value with the preceding card: a changed value gets `~`; a label appearing after it was absent is described as new; a label absent from the current card is described as missing. Missing is never a fault. `fault` is independent of change, so a fact may be both changed and faulty. The `✕` mark takes visual precedence, while text output retains both statuses.

## Source boundary

The report binding and cited source locations are checked. Summaries and fact values remain author supplied; ArchLens does not execute captured source or verify that those values came from it. The local-run note in the [lighthouse cards example](../../../examples/authoring/lighthouse/README.md) describes the fixture, not a run performed by the checker. Credit supplied images once. The whole PNG is embedded even when a crop is shown.

## Example

The [lighthouse cards report](../../../examples/authoring/lighthouse/cards.report.yaml) includes a pictured bloom sequence and text-only circuit breaker cards with the same directory binding.

## Decision

“Yes, build them like this” — product owner, 2026-12-29, approving the card design shown in the lighthouse draft.
