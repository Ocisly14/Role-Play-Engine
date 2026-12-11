# Occurrences and Dialogue

Occurrences are the objective, non-persistent record of what happened this
tick and the route by which other characters perceive action results. The
acting character also receives its own ending outcome directly. Both routes
must respect the same evidence and timing boundaries. One row
describes one moment for everyone who received any evidence of it, graded per
person. Determine sensory reach and each perceiver's grade under
`perception.md`, then encode that decision here.

## Shape and responsibility

Every occurrence has:

- `actionIds`: the non-empty set of actions whose trace this is;
- `perceivers`: one entry per character who received any evidence of this
  row, each `{ characterId, sight, hearing }`: sight `clear` / `partial` /
  `glimpse` / `none`, hearing `clear` / `muffled` / `faint` / `none` (see
  `perception.md`), never both `none`;
- `content`: an objective third-person description, always required. An action being ended is over now: its outcome, and any occurrence that shows it, say it as finished — what was done and the state it left — never a picture of it still under way ("she reads the letter to the last line; it is still open in her hand", not "she reads it line by line").

It may also identify `targetIds` and `sanityChecks` where the schema calls for
them. The actor and location are derived from the cited action. `sight` and
`hearing` are the perception fields. Do not output an actor, location, signals, fact
arrays, fact types, reference-id arrays or affected-character arrays; those
are not part of this occurrence shape.

A `no_change` ending must not be cited by any occurrence. Its lifecycle
transition already tells the actor the action ended. Observation or waiting
creates no retrospective event: keep actual events on their original source
actions, with each perceiver's grades, and deliver them when they occur.
If there are no new perceptible facts, submit `[]`; do not manufacture an
"observed nothing new" fact to fill the space.

Content contains no model reasoning, corrections, character-perspective
phrasing or imposed subjective interpretation. State the supported world fact
once; keep any evidence-based analytical uncertainty explicit.

## One occurrence, one fact, graded audience

One row states one objective fact. Write `content` at full detail regardless
of who is listed — never at the lowest shared level. Each perceiver's grades
says how much of that fact reached them; the Renderer degrades per grade. Never
give a character a higher grade than the evidence they received supports.

Use separate occurrences citing the same action for distinct facts, such as
events in different places with different audiences (a shove and a landing). Do not split copies of the
same fact merely by grade: those belong in one row, graded per perceiver.

For example, a glass knocked off the bar produces ONE row, with `perceivers`:

- the barman beside it at sight `clear`, hearing `clear`;
- the customer across the room looking the other way at sight `none`,
  hearing `clear`;
- someone through the wall who heard only a crash at sight `none`, hearing
  `faint`.

Choose perceivers by following `perception.md`. Do not automatically add the
actor: unconsciousness, sensory loss or being moved without awareness can make
someone unable to perceive their own action's consequence.

## Naming new and found things

When an occurrence shows an item coming into being or an unnoticed item
being found, its `content` names the item with its `[id]` right after the
name — "pries the left leg [item.chair_leg_1] off the chair". That tag is the
only way the people who perceive the row can point at the thing afterwards;
a row that describes it without the tag leaves them knowing it exists with no
way to reach it. Name nothing that was not created or found this tick, and
never a thing the perceivers could not see.

## Speech

Spoken words are never an occurrence here. Code delivers a command's words
when they are said — words alone once they have been said, the words of an
action that does something as it is done — as their own row, to the people
who hear them.
Words take as long as they take to say. A say command is nothing but its words and is heard the moment they have been said; any other command lasts the time of what it does, and its words are said as it is done — to speak first, the actor says it first.

- Never restate, summarize, translate or quote anyone's words in `content`.
- A pure speech action was decided `mode: "pure_speech"` in the endings phase:
  its whole result was the words, already heard. It sources no occurrence and
  has no outcome prose anywhere.
- A command that both speaks and changes the world—handing over a cup while
  speaking, for example—is a `mode: "outcome"` decision when it ends: one
  occurrence for the physical result, nothing for the words.

A settlement may record a supported visible intermediate attempt; it must not
summarize words still to be said, claim their intended effect, or complete all
later steps. Do not replay earlier physical effects. Starts run in a separate
session with no occurrence submission.

Intermediate work that changes position, ownership or another persistent field
needs the corresponding accepted change. This last phase cannot introduce that
change through narration after its owning phase has passed. Use the supported
attempt or existing state if no such change was established. Checking a window
during a longer inspection is possible; "every window checked, fire fed, gun
put away" needs evidence for that whole sequence, not just one minute elapsed.

## Other characters retain agency

For an interpersonal exchange, describe the actor's conduct — never their
words, which code delivers — at the time established by code, never the target's
unissued reply, nod, silence, concession, belief or emotional reaction. The target responds on
their own command. This does not prohibit an independently grounded physical
effect on a target, such as an injury or forced displacement.

Route the words, delivery, gestures and any evidence shown by the actor to
the people who actually perceive them. A recipient decides what to make of
that evidence.

Before submitting, check every clause about someone other than the action's
actor. A reply, nod, deliberate silence, refusal or group reaction needs that
person's own settled action or an already established fact, not an inference
from the speaker's roll. No response recorded is not a choice to remain silent.
Do not bridge two people's words by inventing that one person answered,
conceded or ignored the other; keep their source actions and timing distinct.

Descriptions such as "nobody answers", "nobody laughs" and "the room stays
tense" need support from established facts or the other actors' own actions. Accepted
outcomes remain read-only, but citing an outcome requires a perceptible trace
of its actor's attempt, not repetition of every clause or speculative reaction.

## Sanity declarations

When perceiving this occurrence warrants an involuntary SAN check, attach the
declaration here and follow `sanity-check.md`. A checked character must appear
in this occurrence's `perceivers` with sight `clear` or `partial`, or hearing
`clear` or `muffled`; someone who only glimpsed it or heard it faintly cannot
be checked, since a movement or sound with no source is not exposure. Do not
describe SAN loss or a subjective fear reaction in `content`.

## Unattended processes

An unattended process is a thing that goes on changing by itself with time while nobody tends it — a pot on a lit burner, bread in a hot oven, a bath filling from an open tap, a candle burning down. Merely being in a state — a lamp that is on, a door that stands open — is not one.

A due unattended process (listed under `Unattended Processes`, id `PROC_…`) is settled as what the time since its `untouchedSince` did to that thing, written as the state it is in now ("the soup has boiled dry; a black crust has formed on the bottom of the pot"), never as something a person did. It may reach beyond the thing — smoke or fire in the place is a scene condition, harm to another item is that item's change, harm to a person is that person's change — each sourced to the process id. If nothing worth recording has come of it yet, it changes nothing.

A row that traces a process cites its `PROC_…` id in `actionIds`; it has no actor and happens where the thing is. A process owes no row: one is written only when something perceptible came of it — a smell, smoke, a sound, water on the floor.
