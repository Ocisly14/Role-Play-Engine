// src/roleSim/tools/say.ts
//
// Words alone, as a command of their own — the same shape as the player's say
// input. Saying something used to be an `act` with an `utterance`, and the
// act's description always came with a posture, a gaze, a hand on the table;
// whether that was "only talk" was then guessed from the prose, and a guess of
// "no" held the words back for the two minutes the posture was judged to
// take. Here the kind decides: a say is nothing but its words, clocked by the
// time they take to say.

import type { ToolSpec } from "../../models/providers/types.js";

export const sayDoc = `---
name: say
description: Say something, and do nothing else. Terminates this decision.
---

# say

Speak: words and nothing else. They are heard the moment you have said them —
a short line in seconds, a long story in as long as it takes to tell — and
whoever you speak to waits for you to finish before they answer.

## Fields

- \`words\` (required): the EXACT words, verbatim, in your character's voice.
  How you say them shows in the words themselves.
- \`to\` (required, may be empty \`[]\`): the people you speak to, by the tags
  beside them in what you perceive, copied exactly without brackets. Empty
  means whoever is there to hear.
- \`language\` (optional): only when you speak a tongue you LEARNED, named as
  it is listed under **What you can do**. Your own tongue needs nothing.

## say or act

- Only talking — answering, asking, telling, persuading, lying, calling out:
  \`say\`.
- Doing something: \`act\`. If you want to say something as you finish it
  ("here, while it's hot" as you set the cup down), its \`utterance\` is said
  when the act is done.
- To speak FIRST and then do something, \`say\` it now; act when it is said.

Calling \`say\` while an action is in flight replaces that action, like \`act\`.

## Examples

Answer the person in front of you:
say({ "to": ["stranger_a"], "words": "咖啡，谢谢。蛋挞也来一只。" })

Call out to the room:
say({ "to": [], "words": "有人在吗？" })
`;

export const sayTool: ToolSpec = {
  name: "say",
  // Same reason as `act`: a grammar makes the model fill the optional
  // `language` with "" rather than leave it out.
  noGrammar: true,
  description:
    "Say something and do nothing else. Heard the moment it has been said; whoever you speak to waits for you to finish. To do something, use act. Terminates this decision.",
  inputSchema: {
    type: "object",
    properties: {
      to: {
        type: "array",
        description:
          "Tags of the people you speak to, copied from what you perceive without brackets. [] for whoever is there.",
        items: { type: "string" },
      },
      words: {
        type: "string",
        description: "The exact words, verbatim, in your character's voice.",
      },
      language: {
        type: "string",
        description:
          "Only for a tongue you learned, named as listed under What you can do. Omit for your own tongue.",
      },
    },
    required: ["to", "words"],
    additionalProperties: false,
  },
};
