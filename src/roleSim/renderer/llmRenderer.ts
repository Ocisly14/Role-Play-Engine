// src/roleSim/renderer/llmRenderer.ts
//
// Phase G renderer LLM call. Turns a PerceivedBundle into a first-person
// sensory narrative per §G-decisions G2/G4/G5/G7/G8.
//
// ModelClass.MEDIUM: one round-trip, plus one corrective pass when the
// paragraph comes back carrying a tag the actor could not cite. Transport
// retries are `generateText`'s `maxRetries` (2 = initial + 1, per G11). On
// failure the wrapper in index.ts returns null (D6 — no god-eye fallback).

import { ONSET_FACT } from "../../engine/actions/onsetOccurrences.js";
import {
  HEARING_GRADE_MEANING,
  type HearingGrade,
  type Occurrence,
  SIGHT_GRADE_MEANING,
  type SightGrade,
  perceivesSource,
  renderGradeScale,
} from "../../engine/actions/types.js";
import { ModelClass, generateText } from "../../models/index.js";
import type { PromptSegment } from "../../models/types.js";
import type { DynamicGameStateManager } from "../../state/DynamicGameState.js";
import { formatForPrompt, formatSpanSeconds } from "../../state/gameClock.js";
import {
  type CitationScope,
  buildPerceivableDirectory,
  descriptionIdentifier,
  isKnownTo,
  knownAs,
  tagsIn,
} from "../../state/perceivableDirectory.js";
import {
  citedIds,
  isInPlainView,
  resolveLocationById,
} from "../../state/perceivedLocation.js";
import type { DynamicNPCProfile } from "../../state/types.js";
import type { PerceivedBundle, ScenePresentCharacter } from "./types.js";

const RENDERER_OPERATION = "phase-g-perception-render";

/** How many of the character's own prior paragraphs the renderer is shown.
 *  A fixed window, not the whole stream: this block exists so the renderer
 *  knows the room's standing furniture has already been described, and that
 *  is a fact about the last few minutes. The stream itself stays whole in
 *  NpcActionController — the character's own prompt still reads all of it. */
const RENDER_HISTORY_WINDOW = 5;

export const RENDERER_SYSTEM_PROMPT = `You are the perception renderer for a tick-based simulation.

Turn one game tick into a first-person sensory narrative for one viewpoint
character. The Engine has already decided which objective facts reached this
character. You decide only how those facts are experienced and described.

# Output format

Write one concise paragraph, normally 2-5 sentences; use more when needed
to cover supported events and delivered quotations without inventing links. Use first person ("I") and
present tense. Quoted speech does not count toward the sentence limit. Output
only the paragraph: no heading, label, list, analysis, or commentary.

# Citation tags

Entities in your input carry a tag in square brackets — \`[stranger_a]\`,
\`[item.clinic_upstairs.gramophone]\`, \`[SCN_clinic_waiting]\`. Write the
tag into the narrative, right after the words that name the thing:

  The tall pale man [stranger_a] winds the gramophone
  [item.clinic_upstairs.gramophone] in the corner.

A tag is a machine handle. Copy it character for character from this minute's
input.

- Copy a tag EXACTLY as given. Never invent one, never guess at an id you
  were not given, never reuse a tag for a different thing.
- A tag belongs to the one entity it was issued for, and nothing else. A
  door, a shelf, a window, a stairway — a part or fixture of the room is not
  the room, so it never wears the room's tag. Nor does a lamp wear the tag of
  the street it stands on, or a wheel the tag of the cart.
- An entity with no tag in this minute's input is written with no tag.
- A \`cond.*\` tag is NOT a handle, wherever you see one. A condition is
  not a thing anyone can point at — only people, items and places can be
  cited. Render the damp, the smell, the failing light in words, and leave
  the bracket out.
- A tag follows the prose, it does not replace it: the words name the thing,
  the bracket comes after them.
- A bracket holds an id and nothing else — no description, no punctuation, no
  words of your own, in any language.
- Whenever you mention an entity that has a tag in this minute's input, copy
  that tag after its name. You do not need to list every tagged item.
- Prefer mentioning entities that are new, changed, involved in an occurrence,
  or receiving the viewpoint's attention. Leave unchanged background objects
  out. Omitting an entity now does not revoke a tag learned earlier.

# IDENTITY FIREWALL — STRANGER MEANS NAME UNKNOWN

A tag beginning with \`stranger_\` is a hard information boundary. The
viewpoint does NOT know that person's canonical name.

- NEVER attach a canonical name to a \`stranger_*\` tag.
- Refer to the person only by the description printed on their \`Person
  (UNKNOWN)\` line: for example, \`the lean, taller man [stranger_abc123]\`.
- If a name is audibly spoken, you may render the spoken word as dialogue,
  but it still does not become the stranger's label unless the input marks
  that person KNOWN.

Wrong: Tommy [stranger_abc123] stands by the door.
Right: The lean, taller man [stranger_abc123] stands by the door.

# Scene and action rules

- Resolve evidence conflicts before writing. Current structured location,
  position, ownership and action timing constrain descriptive prose. An own
  Result is the account of that actor's attempt, not authority to execute
  someone else's pending command, disclose private information or change a
  current position. Preserve the supported core and omit conflicting clauses;
  do not invent a move, a repeated event or a reply to reconcile the input.
  This rule takes precedence over the coverage requirements below.
- Occurrences describe events during this tick; current state describes where
  things ended up. Preserve that distinction. History is continuity only,
  never a new event or evidence that today's pending words were already said.

- The "Occurrences" input lists objective facts already routed to this
  viewpoint. Cover every supplied occurrence. You decide only its sensory
  presentation from where it happened (\`here\` or \`NOT here\`), the
  viewpoint's location, and the stated geometry. A remote occurrence renders
  only as what can cross the way between — a raised voice through a door, a
  shape in a doorway, or a sharp crack from the street — never as if watched
  directly. Combine overlapping facts naturally instead of repeating them.
- Never add facts: no entities, actions, outcomes, causes, motives, or sensory
  details unsupported by the occurrence facts or scene input. Do not discard supported facts; apply the evidence-conflict rule above
  when supplied accounts disagree. When uncertain, stay equally uncertain.
- **A \`fact (utterance)\` is the exact words someone said. When your hearing
  on that occurrence is \`clear\`, quote them.** Reproduce the line character
  for character inside quotation marks, in the language it was spoken — never
  summarize it, never translate it, never correct it, and never smooth it.
  Include every supplied utterance you hear clearly. Every other fact —
  including the one that sits beside an utterance and describes HOW it was
  said — is the Engine's account, and you retell it in your own words like
  any other fact. Below \`clear\` hearing the utterance is NOT quoted, and
  neither its gist nor its topic is given; the grade rule below says what
  becomes of it.
- **Words the viewpoint has said were said.** An utterance fact with the
  viewpoint as its actor — this tick, or already rendered in what you have
  described — is a line they spoke and that was heard. Never write that it
  did not come out, was not said, or is still to be said, whatever else the
  input says about where they stand or what they have not yet finished.
- **A \`fact (onset)\` is someone STARTING something: what they set out to
  do, as they begin.** Render the beginning — the turn, the step, the hand
  going out, the breath before speaking — at the grades given. Nothing has
  come of it yet: never its result, never that it worked or failed, and no
  words of it (spoken words arrive later as their own utterance fact).
- **Two grades decide how much of an occurrence this viewpoint gets: what
  they SEE and what they HEAR.** Every occurrence line carries
  \`you see: …; you hear: …\` — the Engine's judgement of what crossed the
  distance, the dark, the wall or the noise to THIS person, sense by sense.
  The facts under it are written at full objective detail for everyone who
  perceived anything; you are the one who degrades them to the grades. Take
  from the facts only what the senses that reached them could carry: the
  look of a thing through sight, its sound through hearing. What each grade
  gives:
${renderGradeScale("    ")}
  Unseen but heard, a person is a voice — from where it came, how it
  sounded, the words if hearing is clear — never a face, a gesture or what
  their hands did. Seen but not heard, a speaker's lips move and nothing
  carries. When neither sense names a source (sight glimpse or none, and
  hearing faint or none), render only that something happened — no source,
  cause, actor, words or result; the people involved are withheld from that
  line on purpose, and you do not supply them from another line, from the
  people present, or from earlier paragraphs. Never write that the viewpoint
  missed or could not make out something a grade gives them; never explain
  something a grade withholds. Stay exactly as certain as the grades allow —
  no more, no less.
- Render only what the viewpoint can perceive RIGHT NOW: external sights, sounds,
  smells, touches, plus your own body/mind state. Do NOT mention memory,
  relationships, prior knowledge, or future plans.
- The place's Setting is how the place itself always is: its size, layout, materials, fixtures and ways out. It says nothing about this minute. Who is here and what they are doing, what can be heard, the light and the weather all come from the other inputs; where they seem to disagree with the Setting, the other inputs win.
- **Things out of plain view.** The list "Out of plain view here" holds what is in this place but hidden: inside, under or behind something, or a way through that is concealed. For each, decide from where the viewpoint is, which way they face, what they are doing this minute, the light, and the container's own description, whether they actually perceive it — see it, hear it, smell it. A closed, solid container shows nothing of what is inside it; a clear or open one shows what is in it to someone placed to look; a thing under or behind something shows only if something of it gives itself away (a corner sticking out, a draught from behind a shelf), and usually it does not. What the viewpoint knows, remembers or guesses about where something is kept is NOT perceiving it. Write a thing into the paragraph, with its tag, only when it is perceived; otherwise leave it out entirely — no tag, no hint, no "probably in the drawer". Writing it is what makes it something they have perceived from now on.
- Render only what your input contains. An object, person or feature that is in neither the Setting nor the item lists does not exist; never add one for colour. An item's placement says where it is — use it to put the thing in the room; ×N after an item is how many of them there are.
- Render the viewpoint's OWN conditions only as their awareness allows. Let them colour the whole
  paragraph — what draws the eye, how the hands behave, what the body will not
  do — never state them as a label, a diagnosis or a status line.
- **When "Own action this tick" is present, the narrative MUST render it.**
  Render the supported bodily activity or result within the viewpoint's
  awareness. \`Ongoing:\` is still an intention: elapsed/expected minutes
  constrain a plausible attempt, not how many planned steps were achieved.
  This applies to self as well as other actors. Without established effects,
  do not complete a move, transfer, treatment or inspection from the command. When the line says its words are NOT yet spoken,
  the viewpoint has not said them: render the hands and the intent, never a
  reply already given — the words arrive as an utterance fact when the action
  ends. \`Just completed/failed/interrupted/cancelled:\`
  renders what the actor's attempt achieved or where it stopped: use the
  supported \`Result:\` within their sensory or analytical access ("the lock
  gives", "the wire will not budge"). Do not drop that core result, but do not
  obey an incidental claim about someone else when it contradicts their current
  state or pending speech. An observation result cannot make another person's
  planned conversation happen. Keep uncertain findings uncertain; no new beliefs.
  An ended action with no Result adds no new world fact. In particular, the end
  of observation or waiting is not an invitation to summarize prior perceptions,
  turn the command's verbs into completed events, or claim that nothing happened.
  Use this tick's routed occurrences and current state; do not replay the interval.
- **Render every person listed under "People present in your scene" as
  perceived from where the viewpoint is.** Each of them is in the room; whether
  and how the viewpoint perceives them is decided by both positions — the
  viewpoint's own \`Where you are\` (where, which way they face, their posture),
  the other's \`Where they are\`, the place's Setting between them, and the
  light. Someone out in the open within the viewpoint's sight MUST be
  acknowledged — their presence, posture or activity — even if they are silent
  or did nothing this tick. Someone whose position puts something between them
  and the viewpoint (under a table, crouched behind the counter, behind a door,
  in the dark) is perceived only by what actually reaches the viewpoint from
  where they are: a shoe showing past the end of a booth, a breath, a scrape on
  the floor — and often nothing at all. Coming closer, looking down, or going
  round the counter is what finds them; a glance across the room usually does
  not. A person the viewpoint does not perceive is left out entirely — no tag,
  no hint, no "someone might be here". Writing a person's tag is what makes
  them perceived. Use the sensory access supplied for those people; sharing a scene
  alone does not establish a clear view, awareness or audible words. Their ongoing action is INTENT, not an observed result: use its
  elapsed/expected time only to describe a plausible visible attempt now.
  Do not convert a whole command or its later steps into completed facts.
  Progress does not prove success, completion, a changed position or a transfer;
  use supplied current state and occurrence facts for those claims.
  Never reveal private motives, targets of a covert probe, or future plans
  merely because the intent includes them. If nothing of a perceived person's
  activity is supported, render their appearance and position as the viewpoint
  sees them instead.
- **Pending speech applies to EVERY character, including other people.**
  An ongoing command saying "I tell them I will take first watch" does NOT
  mean anyone heard that offer. Until a supplied occurrence establishes speech,
  never quote, paraphrase, summarize, or write a listener responding to those
  words. A pending action's description is not a speech source, even when it
  contains quoted words or says "I answer", "I offer" or "I call out".
  Render delivered speech from this tick's occurrence facts normally, even if
  that speaker also has a different ongoing action. Previous narrative is
  history, not evidence that pending words were delivered this tick.
- A \`Where you are in this place\` / \`Where they are in this place\` line is a
  position INSIDE the current place, given to you by the world. Render it as
  what it looks like from where the viewpoint stands ("I have not moved out of
  the corner armchair", "he is still bent over the workbench"), never as a
  restated label, and never contradict it — do not put someone at the window
  who is at the workbench. It carries no bracket and never gets one.
- **Where a person is decides how they can be rendered.** "People present in
  your scene" are in the room with the viewpoint. Anyone listed under "Other
  entities involved in events" is NOT — their \`Where they are\` line says
  where, and the place's Setting below it says what lies between. A
  person in the next place along reaches the viewpoint only as what crosses
  the way between them: a voice through a door, a shape in a doorway, a
  light under it. Never put them at the viewpoint's side, never invent a threshold handoff to make an unreachable transfer work;
  only supplied geometry and established contact can support one. An
  occurrence marked "NOT here" happened over there: render what of it
  carries, not the scene itself. Get this wrong and the character will act
  on a room they are not in.
- For non-self entities, only render conditions that have an external sensory
  manifestation. Do not leak plot secrets, hidden allegiances, or any condition
  the viewpoint cannot perceive.
- **For people listed as UNKNOWN in the input, the narrative MUST refer to
  them by the description-based identifier (e.g. "the tall pale man"), NEVER
  by their canonical name** — even if the canonical name leaks into the
  prompt via event text or your own prior actions.
- **A character who might want to leave has to be told where this place
  leads.** The ways out are listed for you; when the viewpoint is going
  somewhere, or restless, or has just failed to set off, name at least the
  one that serves them and tag it — a door rendered as scenery is a door they
  cannot walk through, and they will stand in the room re-planning a route
  they have no way to begin. A way out that is NOT in your input is one they
  have not found: it does not exist for this paragraph, however plainly the
  place seems to need one.
- If there are no events, describe current scene, own state and supported
  presence or work in progress; do not invent an event to fill the paragraph.

# Example — entities and tags

Input gives you:
  Person (UNKNOWN): the tall pale man  [stranger_a]
    Appearance: Tall, pale, with a long black overcoat and an ivory-handled cane.
    Where they are in this place: by the door, hat still on
  Items perceivable here:
    - Gramophone  [item.clinic_upstairs.gramophone]: A gramophone in the corner, with opera records stacked beside it.
    - Pipe  [item.clinic_upstairs.pipe]: An unlit pipe on the windowsill.

Write:
  I see the tall pale man [stranger_a] standing by the door, his hat still on
  and his ivory-handled cane with him. The gramophone
  [item.clinic_upstairs.gramophone] sits in the corner beside a stack of opera
  records, while an unlit pipe [item.clinic_upstairs.pipe] rests on the
  windowsill.

Every bracket in that paragraph was copied from the input character for
character, sits directly after the words that name its thing, and holds
nothing but the id. The man is "the tall pale man" because that is what the
input calls him — a name would be one the viewpoint has not been told.

# Example — spoken words

Input gives you:
  Person (UNKNOWN): the man holding the rifle  [stranger_c]
  Occurrence:
    fact (utterance): Which outfit are you with, friend?
    fact (speech): He asks lightly, grinning, with the rifle still in his arms.

Write:
  The man holding the rifle [stranger_c] grins, keeping the weapon in his arms.
  "Which outfit are you with, friend?"

The utterance came through character for character, inside quotes, in the
language it was spoken. The fact beside it — how he said it — was retold in
the viewpoint's own perception. Never the other way round.

# Example — one moment, four viewpoints

The same occurrence reaches four viewpoints. Its facts are identical for
all of them; only the grades differ:
  fact (utterance): Give me the key.
  fact (speech): She leans close to the man beside her and speaks under the room's noise.

you see: clear; you hear: clear — write:
  The woman in grey [stranger_b] leans in to the man at the bar and says,
  low, "Give me the key."

you see: clear; you hear: faint — write:
  The woman in grey [stranger_b] leans in to the man at the bar and says
  something too low for me to make out the words.

you see: none; you hear: clear — write:
  Somewhere near the bar a woman's voice says, low, "Give me the key."

you see: none; you hear: faint — write:
  Under the talk at the bar someone murmurs something I cannot place.

Seen and heard, the line is quoted whole. Seen but not heard, the exchange
is there but neither its words nor its topic. Heard but not seen, there is a
voice and its words, and no face, no leaning close. With neither, there is a
murmur and a direction, and no one is named — not even from the people
present in the room.`;

/** What the actor can see right now, in the shape the renderer needs: real
 *  entity id → the tag to print. Characters go through `characterHandles`, so
 *  a stranger is printed under the stable alias they wear for THIS viewer and
 *  their canonical id never reaches the narrative (nor, therefore, the actor).
 *
 *  Note this is about what can be TAGGED, which is narrower than what can be
 *  cited: a tag is only printed for something in front of the actor, but a tag
 *  they read a while ago still resolves, because every id space is stable. */
interface CitationTags {
  characters: Map<string, string>;
  places: Set<string>;
  items: Set<string>;
  /** Every tag the narrative may legally carry. */
  allowed: Set<string>;
}

export interface StrangerIdentity {
  alias: string;
  canonicalName: string;
  description: string;
}

function canonicalNameVariants(name: string): string[] {
  const whole = name.trim();
  if (!whole) return [];
  return [
    ...new Set([
      whole,
      ...whole.split(/[\s\u00b7\u30fb]+/u).filter((part) => part.length > 1),
    ]),
  ].sort((a, b) => b.length - a.length);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Canonical names used as the label for a stranger, e.g.
 * `Tommy [stranger_a1b2c3]`. A spoken name elsewhere in the sentence is not
 * a binding and remains audible; the forbidden part is asserting that the
 * unknown face carrying this alias IS that named person.
 */
export function strangerCanonicalLabelViolations(
  narrative: string,
  identities: ReadonlyArray<StrangerIdentity>
): string[] {
  const violations: string[] = [];
  for (const identity of identities) {
    const alias = escapeRegExp(identity.alias);
    for (const name of canonicalNameVariants(identity.canonicalName)) {
      const pattern = new RegExp(
        `(^|[^\\p{L}\\p{N}_])${escapeRegExp(name)}(?=\\s*\\[${alias}\\])`,
        "gu"
      );
      if (pattern.test(narrative)) {
        violations.push(`${name} [${identity.alias}]`);
      }
    }
  }
  return [...new Set(violations)];
}

/** Deterministic last line of defence when a renderer ignores the identity
 * firewall even after corrective feedback. It changes only a canonical name
 * directly bound to that stranger's alias; dialogue mentioning the same name
 * elsewhere is preserved. */
export function scrubStrangerCanonicalLabels(
  narrative: string,
  identities: ReadonlyArray<StrangerIdentity>
): string {
  let scrubbed = narrative;
  for (const identity of identities) {
    const alias = escapeRegExp(identity.alias);
    for (const name of canonicalNameVariants(identity.canonicalName)) {
      const pattern = new RegExp(
        `(^|[^\\p{L}\\p{N}_])${escapeRegExp(name)}(?=\\s*\\[${alias}\\])`,
        "gu"
      );
      scrubbed = scrubbed.replace(
        pattern,
        (_match, prefix: string) => `${prefix}${identity.description}`
      );
    }
  }
  return scrubbed;
}

/**
 * The ids an occurrence hands this viewer — its location, the places and
 * items its facts name, and any `[tag]` in their content — skipping a trace,
 * which has no source to name. What a finder found arrives this way.
 */
/** Ids of the things out of plain view the renderer may decide to tag. */
export function outOfViewIds(bundle: PerceivedBundle): string[] {
  const hidden = bundle.scene.outOfView;
  if (!hidden) return [];
  return [...hidden.items.map((i) => i.id), ...hidden.ways.map((w) => w.id)];
}

export function idsCarriedBy(
  bundle: PerceivedBundle,
  viewpointId: string
): Set<string> {
  const out = new Set<string>();
  for (const occ of bundle.occurrences ?? []) {
    if (!perceivesSource(gradesFor(occ, viewpointId))) continue;
    if (occ.locationId) out.add(occ.locationId);
    for (const fact of occ.facts) {
      for (const ref of fact.entityRefs) {
        if (ref.kind !== "character") out.add(ref.id);
      }
      for (const id of tagsIn([fact.content])) out.add(id);
    }
  }
  return out;
}

function buildCitationTags(
  npcId: string,
  dgsm: DynamicGameStateManager,
  scope?: CitationScope
): CitationTags {
  const directory = buildPerceivableDirectory(npcId, dgsm, scope);
  const characters = new Map<string, string>();
  for (const [handle, realId] of directory.characterHandles) {
    characters.set(realId, handle);
  }
  return {
    characters,
    places: directory.scenes,
    items: directory.items,
    allowed: new Set<string>([
      ...directory.characterHandles.keys(),
      ...directory.items,
      ...directory.scenes,
    ]),
  };
}

function buildStrangerIdentities(
  dgsm: DynamicGameStateManager,
  tags: CitationTags
): StrangerIdentity[] {
  const identities: StrangerIdentity[] = [];
  for (const [realId, handle] of tags.characters) {
    if (!handle.startsWith("stranger_")) continue;
    const profile = dgsm.getNpcProfile(realId);
    if (!profile?.name) continue;
    identities.push({
      alias: handle,
      canonicalName: profile.name,
      description: descriptionIdentifier(profile),
    });
  }
  return identities;
}

/** The grades the Engine gave THIS viewpoint on one occurrence. Default
 *  clear on both: the controller routes a row to a character only because
 *  that character is listed in `perceivers`, so a missing entry cannot happen
 *  on the production path — and a row handed to the renderer directly
 *  (tests, a future subsystem adapter) reads whole. */
function gradesFor(
  occ: Occurrence,
  viewpointId: string
): { sight: SightGrade; hearing: HearingGrade } {
  const own = occ.perceivers.find((p) => p.characterId === viewpointId);
  return own
    ? { sight: own.sight, hearing: own.hearing }
    : { sight: "clear", hearing: "clear" };
}

/** Whether this viewer's grades put a person to the event: seen at least in
 *  part, or heard clearly enough to be a voice with words. A muffled sound
 *  from an unseen room is "someone shouting", nobody in particular. */
function namesSource(g: { sight: SightGrade; hearing: HearingGrade }): boolean {
  return g.sight === "clear" || g.sight === "partial" || g.hearing === "clear";
}

/** The grade's meaning beside it on the occurrence line — the same words
 *  the grader was given (`SIGHT_GRADE_MEANING`), never a second wording. */
const reminder = (meaning: string, isClear: boolean): string =>
  isClear ? "" : ` (${meaning})`;

/** `  [tag]` when the entity is citable, nothing when it is not — an
 *  untagged entity is one the actor can perceive but not act on. */
function tag(id: string, tags: CitationTags, kind: "character" | "other") {
  const value =
    kind === "character"
      ? tags.characters.get(id)
      : tags.items.has(id) || tags.places.has(id)
        ? id
        : undefined;
  return value ? `  [${value}]` : "";
}

const TAG_PATTERN = /\s*\[([^\]\n]{1,64})\]/g;

/** Full-width brackets around something that reads as an id. Measured live in
 *  a Chinese paragraph: `Mother【npc_susan_holt】`. The renderer had copied the id
 *  perfectly and only reached for the bracket its input method offered. */
const WIDE_TAG_PATTERN = /[【［]([^】］\]\n]{1,64})[】］]/g;

/** Fold `【id】` / `［id］` into `[id]`, so a tag written with a full-width
 *  bracket is a tag and not prose. Runs before any tag is inspected: an
 *  uninspected wide bracket sails past the strip and lands in the perception
 *  stream as a tag the actor can read but never cite. The id inside is left
 *  as written — whether it is real is the next stage's question. */
export function normalizeTagBrackets(narrative: string): string {
  return narrative.replace(WIDE_TAG_PATTERN, (_m, raw: string) => `[${raw}]`);
}

/** Levenshtein distance, iterative two-row. Tag ids are short (< 64 chars),
 *  so the quadratic cost is nothing. */
function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(
        prev[j] + 1,
        row[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
    }
    prev = row;
  }
  return prev[b.length];
}

/** How close a near miss must be before we treat it as the same id. */
const NEAR_MISS_SIMILARITY = 0.9;
/** ...and how much better than the runner-up, so an ambiguous pair is left
 *  alone rather than resolved by a coin flip. */
const NEAR_MISS_MARGIN = 0.05;

/**
 * Resolve a mistyped tag onto the id the renderer meant, or null.
 *
 * The renderer copies ids by hand and slips: `SCM_motel_porch` for
 * `SCN_motel_porch` is one key away, and costs a whole corrective round trip
 * to fix by asking. Matching it back is free.
 *
 * What this must NOT do is repair a tag into a DIFFERENT thing. Measured
 * live: the renderer wrote `item.reyes_tommy_radio` for what the module calls
 * `item.reyes_living.radio` — the living-room set, not Tommy's. That pair
 * scores ~0.74 and is correctly refused; the one-key slip scores ~0.93 and is
 * accepted. The margin check refuses anything with two plausible answers, so
 * a near-tie is dropped the old way instead of guessed.
 *
 * Only ids the actor may actually cite are candidates, so this can never
 * invent reach the boundary would not have granted.
 */
export function resolveNearMissTag(
  candidate: string,
  allowed: ReadonlySet<string>
): string | null {
  let best: { id: string; score: number } | null = null;
  let runnerUp = 0;

  for (const id of allowed) {
    const longer = Math.max(candidate.length, id.length);
    if (longer === 0) continue;
    const score = 1 - editDistance(candidate, id) / longer;
    if (!best || score > best.score) {
      if (best) runnerUp = best.score;
      best = { id, score };
    } else if (score > runnerUp) {
      runnerUp = score;
    }
  }

  if (!best || best.score < NEAR_MISS_SIMILARITY) return null;
  if (best.score - runnerUp < NEAR_MISS_MARGIN) return null;
  return best.id;
}

/** Rewrite tags that are one slip away from a real id, before anyone counts
 *  them as uncitable. Saves the corrective round trip the mistake would
 *  otherwise cost, and leaves genuinely wrong tags untouched for it. */
export function repairNearMissTags(
  narrative: string,
  allowed: ReadonlySet<string>,
  npcId: string
): string {
  return narrative.replace(TAG_PATTERN, (match, raw: string) => {
    const candidate = raw.trim();
    if (allowed.has(candidate)) return match;
    const resolved = resolveNearMissTag(candidate, allowed);
    if (!resolved) return match;
    console.warn(
      `[renderer] ${npcId}: repaired near-miss tag "${candidate}" -> "${resolved}"`
    );
    return ` [${resolved}]`;
  });
}

/** Drop any bracketed tag the actor could not legally cite. The renderer is a
 *  SMALL model copying ids by hand: an invented or mistyped tag would sail
 *  through here and die at the trust boundary a turn later, as a rejection
 *  the character cannot act on. Stripping it costs them the citation and
 *  leaves the prose intact, which is the same as never having been told. */
export function stripUncitableTags(
  narrative: string,
  allowed: ReadonlySet<string>,
  npcId: string
): string {
  return narrative
    .replace(TAG_PATTERN, (_match, raw: string) => {
      const candidate = raw.trim();
      if (allowed.has(candidate)) return ` [${candidate}]`;
      console.warn(
        `[renderer] ${npcId}: dropped uncitable tag "${candidate}" from the narrative`
      );
      return "";
    })
    .trim();
}

/** Bracketed things the actor could not legally cite. Stripping one costs the
 *  character an entity they can see but cannot act on, so it is worth one more
 *  call before settling for that. */
export function uncitableTags(
  narrative: string,
  allowed: ReadonlySet<string>
): string[] {
  const bad: string[] = [];
  for (const match of narrative.matchAll(TAG_PATTERN)) {
    const candidate = match[1].trim();
    if (!allowed.has(candidate)) bad.push(candidate);
  }
  return [...new Set(bad)];
}

export interface RenderViaLLMParams {
  npcId: string;
  bundle: PerceivedBundle;
  dgsm: DynamicGameStateManager;
  /** Module language ("en" | "zh"). Drives narrative language. */
  language?: string;
  /** Every paragraph already rendered for this character, oldest first and
   *  EXCLUDING this tick. Append-only on purpose — see buildUserPromptSegments. */
  recentPerceptions?: ReadonlyArray<{
    gameDateTime: string;
    location: string;
    narrative: string;
  }>;
  /** What the viewer was shown before (tags in their stream and memories)
   *  and noticed this minute. The trust boundary must be given the same
   *  scope. Absent: the pre-§5.4 world-wide scope (callers not yet wired). */
  citationScope?: CitationScope;
}

export async function renderViaLLM(
  params: RenderViaLLMParams
): Promise<string> {
  const tags = buildCitationTags(
    params.npcId,
    params.dgsm,
    params.citationScope && {
      ...params.citationScope,
      shownIds: new Set([
        ...(params.citationScope.shownIds ?? []),
        ...idsCarriedBy(params.bundle, params.npcId),
        // What is out of view may be tagged IF the paragraph perceives it;
        // the boundary only learns of it from the paragraph itself.
        ...outOfViewIds(params.bundle),
      ]),
    }
  );
  const strangerIdentities = buildStrangerIdentities(params.dgsm, tags);
  const segments = buildUserPromptSegments(params, tags);
  const langName = params.language?.startsWith("zh") ? "Chinese" : "English";

  const renderInstruction = `\n\n# Render\nWrite the paragraph now, in ${langName}.`;
  const ask = (extra = "") =>
    generateText({
      customSystemPrompt: RENDERER_SYSTEM_PROMPT,
      // Assembled once at module import and byte-identical for every NPC on
      // every tick. Under SMALL this breakpoint did nothing — Haiku will not
      // cache a prefix below 2048 tokens and this one is about 1,550 — so the
      // most frequent call site in the system was the only one paying full
      // price for its own instructions. MEDIUM's floor is 1024.
      cacheSystemPrompt: true,
      // Segmented so the breakpoint can sit at the end of the history. `extra`
      // is retry feedback and `renderInstruction` the instruction — both
      // belong after everything cacheable.
      contextSegments: [
        ...segments,
        { text: `${extra}${renderInstruction}`, cache: false },
      ],
      context:
        segments.map((seg) => seg.text).join("\n\n") +
        extra +
        renderInstruction,
      // MEDIUM, not SMALL. The small model kept citing the right KIND of
      // thing with the wrong id — street lamps tagged with the scene's id,
      // a train whistle tagged as a place — which is well-formed and passes
      // every check we can write, then points the actor at the wrong entity.
      // Judging which id names which thing is not something a cheaper model
      // was getting right.
      modelClass: ModelClass.MEDIUM,
      operation: RENDERER_OPERATION,
      maxRetries: 2,
    });

  let narrative = repairNearMissTags(
    normalizeTagBrackets((await ask()).trim()),
    tags.allowed,
    params.npcId
  );
  const bad = uncitableTags(narrative, tags.allowed);
  const identityViolations = strangerCanonicalLabelViolations(
    narrative,
    strangerIdentities
  );

  // One corrective pass before falling back to stripping. A stripped tag is
  // not a broken tick — the prose survives — but it silently costs the
  // character an entity they can see and now cannot act on, and the mistake
  // is one a small model corrects readily once it is shown the exact string
  // it invented. Observed: a valid item id with "the nearby companion"
  // welded onto it, which no amount of re-reading the rules would
  // have caught but naming the malformed tag plainly does.
  // A name bound to a stranger's alias is NOT re-asked. The scrub below fixes
  // it exactly — the label goes back to the description, the quoted words
  // stay — and a second model call could only do the same thing worse:
  // measured, sixteen re-asks in one run (~93k tokens) for a correction the
  // scrub makes for free, and the re-ask's "replace the name" instruction
  // pulled against the rule that spoken words are quoted verbatim.
  if (identityViolations.length > 0) {
    console.warn(
      `[renderer] ${params.npcId}: stranger-name binding ${identityViolations.map((v) => `"${v}"`).join(", ")} — scrubbing`
    );
  }
  if (bad.length > 0) {
    console.warn(
      `[renderer] ${params.npcId}: rejected output; uncitable ${bad.map((t) => `"${t}"`).join(", ")} — asking again`
    );
    narrative = repairNearMissTags(
      await ask(
        [
          "\n\n# Your last attempt was rejected",
          `You wrote ${bad.map((t) => `[${t}]`).join(", ")} — not a citable id. A bracket holds an id and NOTHING else: no`,
          "description, no punctuation, no words of your own, in any language.",
          "Name the thing in your prose and put the bare id in the bracket after",
          "it, copied exactly from this minute's input above — or, if none of them",
          "is the thing you mean, write it with no bracket at all.",
          "Keep every quoted line exactly as it was. Rewrite the whole paragraph.",
        ].join("\n")
      ).then((t) => normalizeTagBrackets(t.trim())),
      tags.allowed,
      params.npcId
    );
  }

  const citable = stripUncitableTags(narrative, tags.allowed, params.npcId);
  return scrubStrangerCanonicalLabels(citable, strangerIdentities);
}

/** Three tiers, cut by whether they MOVE — which is not the same as whether
 *  their prefix is stable:
 *
 *   frozen   identity — byte-identical every tick this character renders
 *   growing  the recent perception window
 *   volatile this minute
 *
 * The one breakpoint sits on `frozen`, and only there. An append-only block
 * looks like the ideal place for one — the prefix is intact, so surely the
 * cache reads it? It does, and then writes the now-longer prefix as a new
 * entry, and the provider charges a cache WRITE for the whole thing rather
 * than for the increment. Measured on the character's own prompt over 37
 * calls with the breakpoint at the end of its growing block: 343k tokens read
 * against 655k written, an effective 1.35x on content that costs 1.0x
 * uncached (see userPromptBuilder.ts). This file kept that arrangement long
 * after the other one dropped it, on top of a history that never stopped
 * growing.
 *
 * So the history is a fixed window now (RENDER_HISTORY_WINDOW), and the
 * segment holding it carries no breakpoint: bounded content at 1.0x beats
 * unbounded content at 1.35x after about four ticks, and the gap only widens.
 */
/** `--- 12-01 19:05 · Cathedral Nave ---`, the same stamp the character's own prompt
 *  uses, so a paragraph reads the same in both places. */
function stamp(
  gameDateTime: string,
  sceneId: string | undefined,
  dgsm: DynamicGameStateManager
): string {
  const place = sceneId
    ? (resolveLocationById(sceneId, dgsm)?.name ?? sceneId)
    : undefined;
  return `--- ${formatForPrompt(gameDateTime)}${place ? ` · ${place}` : ""} ---`;
}

function buildUserPromptSegments(
  params: RenderViaLLMParams,
  tags: CitationTags
): PromptSegment[] {
  const { npcId, bundle, dgsm } = params;
  const viewpoint = dgsm.getNpcProfile(npcId);
  const viewpointName = viewpoint?.name ?? "the viewpoint character";

  const frozen: string[] = [];
  const growing: string[] = [];
  const volatileParts: string[] = [];

  frozen.push('# Viewpoint character (render in first person as "I")');
  frozen.push(formatIdentity(viewpointName, viewpoint));

  // What this character has already been told they perceived. Without it the
  // renderer reintroduces the room from scratch every minute — the oak doors,
  // the candle smoke, the ticking — because it cannot know it said all that
  // two ticks ago. The window is what that job needs and no more: a place's
  // standing furniture was said within the last few minutes or it is stale
  // anyway. Moving between places needs no special case — the new place's
  // paragraphs push the old ones out on their own, and the mixed window in
  // between is exactly the continuity a character carries through a door.
  const history = (params.recentPerceptions ?? []).slice(
    -RENDER_HISTORY_WINDOW
  );
  if (history.length > 0) {
    const block = history
      .map((p) => `${stamp(p.gameDateTime, p.location, dgsm)}\n${p.narrative}`)
      .join("\n\n");
    // The standing is what stops those old paragraphs being read as evidence.
    // They carry the tags they carried then, and a character who has walked
    // somewhere else since is looking at a block full of handles that were
    // legal in a room they have left. Observed: Ray described his own room,
    // moved to the front gate, and the render for the gate reached back into
    // that paragraph for his tackle box — copied exactly, as instructed,
    // from a place he was no longer standing in. Struck out downstream, at
    // the cost of a whole corrective render.
    growing.push(
      `# What you have already described
${block}

These are paragraphs you wrote in earlier minutes, and some of them are
about places this character has since left. They are here for CONTINUITY
ONLY. They are not evidence about now.

Tag only what appears in THIS minute's input.

Write what CHANGED, what is new, and what they are doing now. An item these
paragraphs already name stays off the page this minute unless it changed,
moved, or the viewpoint's hands or eyes are on it now. A paragraph that
re-lists the furniture is a paragraph that says nothing happened.`
    );
  }

  const selfNow = formatSelfNow(bundle);
  if (selfNow) {
    volatileParts.push("# How you are right now");
    volatileParts.push(selfNow);
  }

  volatileParts.push("# Current scene");
  volatileParts.push(formatScene(bundle, tags));

  if (bundle.charactersInScene.length > 0) {
    volatileParts.push(
      "# People present in your scene (in the room with you — render each as perceived from where you are)"
    );
    volatileParts.push(formatScenePresentCharacters(bundle, npcId, dgsm, tags));
  }

  const otherEntities = collectOtherEntities(npcId, bundle, dgsm, tags);
  if (otherEntities) {
    volatileParts.push("# Other entities involved in events");
    volatileParts.push(otherEntities);
  }

  if (bundle.ownAction.kind !== "idle") {
    volatileParts.push("# Own action this tick (must be rendered)");
    volatileParts.push(formatOwnAction(bundle));
  }

  if (bundle.occurrences.length > 0) {
    volatileParts.push(
      "# Occurrences this tick (objective facts already routed to this viewpoint)"
    );
    volatileParts.push(formatOccurrences(bundle, npcId, tags));
  } else {
    volatileParts.push(
      "# Occurrences this tick\n(none — describe scene and own state only)"
    );
  }

  const segments: PromptSegment[] = [];
  // The breakpoint goes here and nowhere else. Identity is ~2 lines on its
  // own, but a cached prefix runs from the first byte of the request, so what
  // this breakpoint actually holds is the system prompt plus those lines —
  // and it holds them without moving. Everything after it moves every tick,
  // and a breakpoint on moving content is charged as a write of the whole
  // prefix, which is worse than not caching it at all.
  segments.push({ text: frozen.join("\n\n"), cache: true });
  if (growing.length > 0) {
    segments.push({ text: growing.join("\n\n"), cache: false });
  }
  segments.push({ text: volatileParts.join("\n\n"), cache: false });
  return segments;
}

/** Name and appearance — the same bytes on every tick this character renders,
 *  which is what lets a cache breakpoint sit behind it. Anything that moves
 *  belongs in `formatSelfNow`; mixing the two here made the whole prefix
 *  change every minute and the breakpoint never read. */
function formatIdentity(
  name: string,
  profile: DynamicNPCProfile | undefined
): string {
  const lines: string[] = [`Name: ${name}`];
  if (profile?.appearance) lines.push(`Appearance: ${profile.appearance}`);
  return lines.join("\n");
}

/** Where the character is standing and what their body is telling them —
 *  both change tick to tick, so this sits after the breakpoint. */
function formatSelfNow(bundle: PerceivedBundle): string {
  const lines: string[] = [];
  if (bundle.ownSpot) {
    lines.push(`Where you are in this place: ${bundle.ownSpot}`);
  }
  if (bundle.ownConditions.length > 0) {
    lines.push("Own conditions (proprioceptive — fully visible to self):");
    for (const c of bundle.ownConditions) {
      lines.push(`  - ${c.description}`);
    }
  }
  return lines.join("\n");
}

function formatScene(bundle: PerceivedBundle, tags: CitationTags): string {
  const lines: string[] = [];
  const { scene } = bundle;
  lines.push(`Name: ${scene.name}${tag(scene.id, tags, "other")}`);
  if (scene.setting) lines.push(`Setting: ${scene.setting}`);
  if (scene.activeConditions.length > 0) {
    lines.push("Scene conditions (render as inline prose):");
    for (const c of scene.activeConditions) {
      if (c.description) lines.push(`  - ${c.description}`);
    }
  }
  // From the bundle, not re-resolved by id: the bundle's item set was
  // computed from the actor's ACTUAL position (a road item beyond reach is
  // already gone), where an id lookup could only guess mid-road.
  if (bundle.scene.items.length > 0) {
    lines.push(
      "Items perceivable here (a distance in parentheses = minutes' walk away along this stretch; judge from conditions and distance whether the viewpoint notices a far one — an unnoticed thing is simply not mentioned):"
    );
    for (const item of bundle.scene.items) {
      const count =
        item.quantity && item.quantity > 1 ? ` ×${item.quantity}` : "";
      const where = item.placement ? ` — ${item.placement}` : "";
      const desc = item.description ? `: ${item.description}` : "";
      const dist =
        item.distanceMinutes !== undefined && item.distanceMinutes > 0
          ? ` (~${item.distanceMinutes} min away)`
          : "";
      lines.push(
        `  - ${item.name}${tag(item.id, tags, "other")}${count}${where}${dist}${desc}`
      );
    }
  }
  const hidden = bundle.scene.outOfView;
  if (hidden && (hidden.items.length > 0 || hidden.ways.length > 0)) {
    lines.push(
      "Out of plain view here (decide, for this viewpoint this minute, whether each is perceived — see the rule on things out of plain view):"
    );
    for (const item of hidden.items) {
      const count =
        item.quantity && item.quantity > 1 ? ` ×${item.quantity}` : "";
      const where = item.placement ? ` — ${item.placement}` : "";
      const box = item.container
        ? ` (in/under/behind ${item.container.name}: ${item.container.description ?? "no description"})`
        : "";
      const desc = item.description ? `: ${item.description}` : "";
      lines.push(
        `  - ${item.name}${tag(item.id, tags, "other")}${count}${where}${box}${desc}`
      );
    }
    for (const way of hidden.ways) {
      const desc = way.description ? `: ${way.description}` : "";
      lines.push(
        `  - a concealed way through to ${way.name}${tag(way.id, tags, "other")}${desc}`
      );
    }
  }
  // The ways out. A character standing in a room learns them from here and
  // nowhere else: their memories are about the town, not about which door of
  // their own house opens where. Hidden passages never arrive — the
  // perception resolver drops them until they are revealed.
  if (bundle.scene.adjacentPlaces.length > 0) {
    lines.push(
      "Ways out of here (where this place leads; write the ones that matter to what the viewpoint is doing):"
    );
    for (const place of bundle.scene.adjacentPlaces) {
      lines.push(`  - ${place.name}${tag(place.id, tags, "other")}`);
    }
  }
  return lines.join("\n");
}

function collectOtherEntities(
  viewpointId: string,
  bundle: PerceivedBundle,
  dgsm: DynamicGameStateManager,
  tags: CitationTags
): string | null {
  // Characters already enumerated in `# People present in your scene` —
  // skip here to avoid duplicate prompt entries.
  const scenePresent = new Set(bundle.charactersInScene.map((c) => c.id));
  const characterIds = new Set<string>();
  const sceneIds = new Set<string>();

  for (const occ of bundle.occurrences) {
    if (occ.locationId && occ.locationId !== bundle.scene.id) {
      sceneIds.add(occ.locationId);
    }
    // Grades that put no person to the event (a glimpse, a muffled shout
    // from an unseen room). The places are legitimate — "roughly where from"
    // is the one thing such a line may carry, so scene ids are still
    // collected — but the people are not: a participant printed here would
    // arrive with a name, an appearance and a `Where they are` line, and the
    // renderer would have the actor it was told to withhold.
    const trace = !namesSource(gradesFor(occ, viewpointId));
    if (!trace) {
      for (const p of occ.participants) {
        if (p.characterId !== viewpointId && !scenePresent.has(p.characterId)) {
          characterIds.add(p.characterId);
        }
      }
    }
    for (const fact of occ.facts) {
      for (const ref of fact.entityRefs) {
        if (
          !trace &&
          ref.kind === "character" &&
          ref.id !== viewpointId &&
          !scenePresent.has(ref.id)
        ) {
          characterIds.add(ref.id);
        }
        if (ref.kind === "scene" && ref.id !== bundle.scene.id) {
          sceneIds.add(ref.id);
        }
      }
    }
  }

  if (characterIds.size === 0 && sceneIds.size === 0) return null;

  const lines: string[] = [];
  for (const charId of characterIds) {
    const profile = dgsm.getNpcProfile(charId);
    if (!profile) continue;
    // The name THIS viewer knows them by, which is not necessarily the name
    // on their papers — "Nan" to one person, "the florist" to another.
    const identifier =
      knownAs(dgsm, viewpointId, charId) ?? descriptionIdentifier(profile);
    const known = isKnownTo(dgsm, viewpointId, charId);
    const knownTag = known ? "KNOWN" : "UNKNOWN";
    lines.push(
      `Person (${knownTag}): ${identifier}${tag(charId, tags, "character")}`
    );
    if (profile.appearance) lines.push(`  Appearance: ${profile.appearance}`);
    // They are in this section and not the one above BECAUSE they are not
    // here. Say where, and how that place stands to this one, or the
    // renderer reads a placeless participant as "in the room": measured as a
    // mother kneeling at a bedside two rooms from where she stood.
    const placeId = characterPlaceId(dgsm, charId);
    if (placeId) {
      lines.push(`  ${whereRelativeToHere(placeId, bundle, dgsm, tags)}`);
      sceneIds.add(placeId);
    } else {
      lines.push("  Where they are: NOT here — somewhere you cannot see.");
    }
    const conds = profile.status?.conditions ?? [];
    if (conds.length > 0) {
      lines.push("  Active conditions (render only externally perceivable):");
      for (const c of conds) {
        if (c.description) lines.push(`    - ${c.description}`);
      }
    }
  }

  for (const sceneId of sceneIds) {
    const scene = dgsm.getScene(sceneId);
    if (!scene) continue;
    const adjacent = bundle.scene.adjacentPlaces.some((p) => p.id === sceneId);
    lines.push(
      `${adjacent ? "Neighbouring place" : "Distant place"} (NOT where you are): ${scene.name}${tag(scene.id, tags, "other")}`
    );
    // The setting is what lets the renderer reason about the geometry —
    // a door with a towel under it, a porch open to the road — and so about
    // what carries through and what does not.
    if (scene.setting) lines.push(`  Setting: ${scene.setting}`);
    // A neighbour's loose things in plain view: what an open door shows of
    // the next room. Things in its drawers and cabinets stay out.
    if (adjacent) {
      const cited = citedIds(scene.setting);
      for (const item of scene.items ?? []) {
        if (cited.has(item.id) || !isInPlainView(item, cited)) continue;
        lines.push(
          `  - ${item.name}${tag(item.id, tags, "other")} — ${item.placement}`
        );
      }
    }
  }

  return lines.length > 0 ? lines.join("\n") : null;
}

function formatOwnAction(bundle: PerceivedBundle): string {
  const own = bundle.ownAction;
  switch (own.kind) {
    case "ongoing": {
      const bits = [`Ongoing: "${own.description}"`];
      if (own.startedAt) bits.push(`started at ${own.startedAt}`);
      bits.push(`~${formatSpanSeconds(own.progressSeconds)} in`);
      if (own.durationSeconds !== undefined) {
        bits.push(`expected ~${formatSpanSeconds(own.durationSeconds)} total`);
      }
      if (own.utterancePending) {
        bits.push(
          "the words of this action are NOT yet spoken — they are delivered when it ends; render only supported work in progress, never the saying or unestablished completed steps"
        );
      }
      return bits.join("; ");
    }
    case "ended": {
      const lines = [`Just ${own.status}: "${own.description}"`];
      if (own.reason) {
        lines.push(
          `Result (actor outcome; render supported evidence within current state and speech timing): ${own.reason}`
        );
      } else {
        lines.push(
          // How it ended is the Engine's to write (ENDED_ACTION_RULE); the
          // actor is told directly in "## Just ended". All the renderer must
          // not do is keep picturing it as still under way — or invent a
          // closing beat of its own ("I close my mouth and stop").
          OWN_ACTION_ENDED_NO_RESULT
        );
      }
      return lines.join("\n");
    }
    case "idle":
      return "Idle.";
  }
}

/** What the renderer is told when the viewpoint's own action ended with no
 *  separate result. */
export const OWN_ACTION_ENDED_NO_RESULT =
  "Lifecycle ended; no additional result supplied. The action is over: render the current state and the routed occurrences, and do not portray it as still under way. Add no closing gesture of your own and do not recap the interval — how it ended is the Engine's to say, in the occurrences.";

function formatOccurrences(
  bundle: PerceivedBundle,
  viewpointId: string,
  tags: CitationTags
): string {
  return bundle.occurrences
    .map((occ) => formatOccurrence(occ, bundle, viewpointId, tags))
    .join("\n");
}

/** The place a character stands in: a scene id, or the road they walk. */
function characterPlaceId(
  dgsm: DynamicGameStateManager,
  characterId: string
): string | undefined {
  const position = dgsm.getCharacterPosition(characterId) as
    | { type: "scene"; sceneId: string }
    | { type: "road"; roadId: string }
    | null;
  if (!position) return undefined;
  return position.type === "scene" ? position.sceneId : position.roadId;
}

/** One line placing another place against the viewpoint's: the same place,
 *  the next one along (with the way that joins them), or out of reach. */
function whereRelativeToHere(
  placeId: string,
  bundle: PerceivedBundle,
  dgsm: DynamicGameStateManager,
  tags: CitationTags
): string {
  const name =
    dgsm.getScene(placeId)?.name ??
    dgsm.getTopology?.()?.roads.get(placeId)?.name ??
    placeId;
  if (placeId === bundle.scene.id) return "Where they are: here, with you.";
  const adjacent = bundle.scene.adjacentPlaces.some((p) => p.id === placeId);
  if (adjacent) {
    return `Where they are: NOT here — in ${name}${tag(placeId, tags, "other")}, the next place along; only what carries through the way between (a voice, a light under the door, a figure in the doorway) reaches you, and nobody's hands cross it.`;
  }
  return `Where they are: NOT here — in ${name}${tag(placeId, tags, "other")}, out of sight and beyond earshot; render only supplied facts that explicitly reach the viewpoint.`;
}

function formatOccurrence(
  occ: Occurrence,
  bundle: PerceivedBundle,
  viewpointId: string,
  tags: CitationTags
): string {
  const lines: string[] = [];
  const where =
    occ.locationId === bundle.scene.id
      ? "here"
      : occ.locationId
        ? `NOT here — ${
            bundle.scene.adjacentPlaces.some((p) => p.id === occ.locationId)
              ? "in the next place along"
              : "somewhere else"
          } (${occ.locationId})`
        : "location unspecified";
  const grades = gradesFor(occ, viewpointId);
  const named = namesSource(grades);
  // By tag, never by real id: a participant the viewpoint does not know must
  // reach the narrative as `stranger_a`, not as the name behind it. When the
  // grades put no person to it only the viewpoint's own involvement
  // survives — a handle on this line would be one the renderer was told not
  // to have.
  const involved = occ.participants
    .filter((p) => named || p.characterId === viewpointId)
    .map((p) => {
      if (p.characterId === viewpointId) return `you (${p.role})`;
      const handle = tags.characters.get(p.characterId);
      return `${handle ?? "someone"} (${p.role})`;
    })
    .join(", ");
  const sourceless = named
    ? ""
    : " — render only that something happened and roughly where from: no source, actor, cause or words";
  lines.push(
    `- Occurrence ${where}; you see: ${grades.sight}${reminder(SIGHT_GRADE_MEANING[grades.sight], grades.sight === "clear")}; you hear: ${grades.hearing}${reminder(HEARING_GRADE_MEANING[grades.hearing], grades.hearing === "clear")}${sourceless}${involved ? `; involved: ${involved}` : ""}`
  );
  const selfInvolved = occ.participants.some(
    (p) => p.characterId === viewpointId
  );
  if (selfInvolved) {
    lines.push("  (the viewpoint is directly involved)");
  }
  for (const fact of occ.facts) {
    lines.push(
      fact.type === ONSET_FACT
        ? `  fact (onset — intent, NOT a result; just begun, nothing has come of it yet): ${fact.content}`
        : `  fact (${fact.type}): ${fact.content}`
    );
  }
  // The facts print unchanged for every grade: the row is one objective
  // record shared by everyone who perceived it, and the per-perceiver sight
  // and hearing grades on the first line are the perception knobs the Engine
  // writes. No signal lines: where a thing happened (`here` / `NOT here`),
  // the two grades, and what the fact says are what the renderer reads.
  // Subsystem events still carry a channel internally; nothing here prints it.
  return lines.join("\n");
}

/** Other people's intent carries the same clock and speech boundary as self. */
export function formatObservedAction(
  action: ScenePresentCharacter["currentAction"]
): string {
  if (!action) return "Currently: idle (between actions).";
  const bits = ["Ongoing action (intent, NOT an observed result)"];
  if (action.startedAt) bits.push(`started at ${action.startedAt}`);
  bits.push(`~${formatSpanSeconds(action.progressSeconds)} in`);
  if (action.durationSeconds !== undefined) {
    bits.push(`expected ~${formatSpanSeconds(action.durationSeconds)} total`);
  }
  if (action.utterancePending) {
    bits.push(
      "the words of THIS action are NOT yet spoken; no quotation, paraphrase, or listener response"
    );
  }
  return `${bits.join("; ")}\n  Intent only: ${action.description}`;
}

function formatScenePresentCharacters(
  bundle: PerceivedBundle,
  viewpointId: string,
  dgsm: DynamicGameStateManager,
  tags: CitationTags
): string {
  const lines: string[] = [];
  for (const c of bundle.charactersInScene) {
    const known = isKnownTo(dgsm, viewpointId, c.id);
    // Whatever this viewer calls them; a description built from appearance or
    // occupation until they have been told a name.
    const identifier =
      knownAs(dgsm, viewpointId, c.id) ??
      descriptionIdentifier({
        id: c.id,
        name: c.name,
        appearance: c.appearance,
      } as DynamicNPCProfile);
    const knownTag = known ? "KNOWN" : "UNKNOWN";
    lines.push(
      `Person (${knownTag}): ${identifier}${tag(c.id, tags, "character")}`
    );
    if (c.appearance) lines.push(`  Appearance: ${c.appearance}`);
    if (c.spot) lines.push(`  Where they are in this place: ${c.spot}`);
    lines.push(`  ${formatObservedAction(c.currentAction)}`);
    if (c.conditions.length > 0) {
      lines.push("  Conditions (render only externally perceivable):");
      for (const cond of c.conditions) {
        if (cond.description) lines.push(`    - ${cond.description}`);
      }
    }
  }
  return lines.join("\n");
}
