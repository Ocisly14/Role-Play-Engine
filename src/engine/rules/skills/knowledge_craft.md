---
id: knowledge_craft
title: "Knowledge & Craft"
description: "Apply humanities, law, finance, appraisal, art, and practical craft knowledge to a problem."
durationGuidance:
  default: 600
  range: "10-7200"
  notes: "a glance-value appraisal or a date/period identification 10 s-5 min; a document analysis, ledger audit, or artifact reading 15-30 min; a made object or a full forensic reconstruction 60-120 min"
---

# Knowledge & Craft guidance

Use for learned knowledge and made things: history, law, finance,
anthropology, archaeology, appraisal, and the practical crafts. What the actor
knows or can build is bounded by their background and what is in front of them.

## Applicability

- Accepted for recalling or interpreting human knowledge, valuing an object,
  reading a document for what it means in its field, and making or restoring
  something by hand.
- Rejected for natural-science reasoning (Science & Nature), for finding the
  source in the first place (Investigation), for reading a language the actor
  does not have (Languages), and for repairing machinery (Repair & Engineering).
- Knowledge the setting has no record of cannot be recalled at any success
  level. Treat that absence as a real limit rather than inventing a source.

## Success levels

- **Regular** — The actor places the thing correctly: period, provenance,
  legal effect, rough value, or a serviceable piece of work. Enough to act on,
  short on detail.
- **Hard** — Specifics come with it — the maker, the statute that governs it,
  the discrepancy in the ledger, a piece made well enough to pass inspection.
- **Extreme** — The actor sees what the object or record implies beyond
  itself: supported provenance or discrepancies, or a piece of superior work.
  Unknown authorship, intent and deliberately missing entries remain uncertain
  unless supplied evidence establishes them.

## Failure

- No usable conclusion. The actor cannot place it, or a made piece comes out
  crude and obviously so. Materials and time are spent either way.
- **Fumble** — An erroneous analysis or defective artifact may result; describe
  the actual error without forcing the actor to believe it or changing world
  truth to match it. Physical spoilage can mean an artifact damaged, a ledger defaced or
  material wasted.
  Record the damage as a real item change.

## State surface

Typical deltas this domain produces. Not a requirement and never a substitute
for what actually happened — a one-off descriptive result is occurrence
`content`, not a state change.

- `item.create` — a new object actually made from supplied materials. Restoration
  preserves the existing item id and uses `set`, not a duplicate `create`.
- `item.set` — an object worked on, damaged or altered but still in play;
  `item.destroy` when the work ruins it or consumes the material.
- Knowing something is NOT a state change. Put supported findings or explicitly tentative analysis in occurrence
  `content` with the actor in `perceivers` at `full`; the character records it
  or does not.
