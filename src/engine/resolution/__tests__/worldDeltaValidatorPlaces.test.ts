// M3 validator surface: the lookup is built from the FULL state (Tier-1 graph
// + full-world itemHolders), so node scenes and roads are first-class places —
// their items are movable, their conditions removable — and connection ids
// are checked against the registry-backed edge list. New operations:
// setSetting, connectionConcealed, removeCondition-by-id, item.create with
// a stable id, and the start row's one-use viaConcealedConnectionId grant.
// (Items have no hidden flag any more: an item is in plain view iff its
// place's description cites it, so a public reveal is a setSetting.)

import { describe, expect, it } from "vitest";
import type { ActionCommand } from "../../actions/types.js";
import {
  type EngineResolutionContext,
  type ResolutionError,
  formatErrorTarget,
} from "../types.js";
import type { RawTickResolution } from "../worldDeltaSchema.js";
import { validateRawResolution } from "../worldDeltaValidator.js";

const ACTION_ID = "action_c1";

const command: ActionCommand = {
  commandId: "c1",
  actorId: "npc_1",
  issuedAt: "1985-07-08T09:00:00",
  issuedSceneId: "SCN_1",
  description: "I search the crossing.",
  objectRefs: [],
  proposedDurationSeconds: 120,
};

function makeContext(): EngineResolutionContext {
  return {
    trigger: {
      triggers: [{ actionIds: [ACTION_ID], reason: "new_action" }],
      actionIds: [ACTION_ID],
    },
    tick: {
      tickId: "tick_1",
      tickStartTime: "1985-07-08T09:00:00",
      durationSeconds: 60,
    },
    rules: {
      resolutionGuide: "src/engine/rules/world-action-resolution.md",
      outputSchemaVersion: 1,
      worldInvariants: [],
    },
    state: {
      // Prompt tiers are material for the model; the validator reads only the
      // full-world lookups below (placeKinds/connectionIds/itemHolders).
      graph: {
        places: [
          {
            id: "J_A",
            kind: "scene",
            name: "Crossing",
          },
          {
            id: "R_MAIN",
            kind: "road",
            name: "Star Avenue",
          },
        ],
        edges: [
          { connectionId: "connection.home.junc", from: "LOC_TOWN", to: "J_A" },
          { connectionId: "connection.junc.home", from: "J_A", to: "LOC_TOWN" },
          {
            connectionId: "connection.rmain.a",
            from: "R_MAIN",
            to: "J_A",
            travelTimeMinutes: 10,
          },
        ],
      },
      blockedEdges: [],
      placeKinds: { SCN_1: "scene", J_A: "scene", R_MAIN: "road" },
      connectionIds: [
        "connection.home.junc",
        "connection.junc.home",
        "connection.rmain.a",
        "connection.junc.cellar",
      ],
      concealedConnectionIds: ["connection.junc.cellar"],
      places: [],
      items: [],
      itemHolders: {
        item_chair: "scene:SCN_1",
        item_lamppost: "scene:J_A",
        item_glove: "scene:R_MAIN",
        item_coin: "npc_1",
      },
      characters: [
        {
          id: "npc_1",
          name: "Ann",
          alive: true,
          attributes: {},
          skills: {},
          hp: 10,
          maxHp: 10,
          san: 50,
          maxSan: 60,
          fatigue: 0,
          maxFatigue: 10,
          position: { type: "scene", sceneId: "J_A" },
          locationId: "J_A",
          conditions: [],
          inventoryItemIds: ["item_coin"],
        },
      ],
    },
    actions: { newCommands: [command], activeActions: [] },
    events: { objectiveWorldEvents: [], deterministicResults: [] },
  };
}

const start = { actionId: ACTION_ID, resolvedDurationSeconds: 60 };

const text = (errors: ResolutionError[]): string =>
  errors.map((e) => `${formatErrorTarget(e.target)} ${e.message}`).join("\n");

function validate(partial: Partial<RawTickResolution>): string {
  return text(
    validateRawResolution({ starting: [start], ...partial }, makeContext())
  );
}

const sourced = { sourceActionId: ACTION_ID };

describe("node scenes and roads are first-class item holders", () => {
  it("accepts moving an item off a node scene and off a road", () => {
    expect(
      validate({
        itemChanges: [
          {
            ...sourced,
            itemId: "item_lamppost",
            operation: { kind: "move", from: "scene:J_A", to: "npc_1" },
          },
          {
            ...sourced,
            itemId: "item_glove",
            operation: {
              kind: "move",
              from: "scene:R_MAIN",
              to: "scene:SCN_1",
              placement: "on the floor",
            },
          },
        ],
      })
    ).toBe("");
  });

  it("accepts creating an item on a road", () => {
    expect(
      validate({
        itemChanges: [
          {
            ...sourced,
            operation: {
              kind: "create",
              name: "a milestone",
              location: "scene:R_MAIN",
              placement: "on the floor",
            },
          },
        ],
      })
    ).toBe("");
  });
});

describe("scene operations reach node scenes and roads", () => {
  it("accepts addCondition on a node scene and removeCondition {id} on a road", () => {
    expect(
      validate({
        sceneChanges: [
          {
            ...sourced,
            sceneId: "J_A",
            operation: {
              kind: "addCondition",
              condition: { description: "sleet" },
            },
          },
          {
            ...sourced,
            sceneId: "R_MAIN",
            operation: {
              kind: "removeCondition",
              predicate: { id: "cond.road.fog" },
            },
          },
        ],
      })
    ).toBe("");
  });

  it("still rejects a place nobody has", () => {
    expect(
      validate({
        sceneChanges: [
          {
            ...sourced,
            sceneId: "J_NOWHERE",
            operation: {
              kind: "addCondition",
              condition: { description: "x" },
            },
          },
        ],
      })
    ).toContain('sceneId "J_NOWHERE" does not exist');
  });
});

describe("removeCondition predicate shapes", () => {
  const remove = (predicate: object) =>
    validate({
      sceneChanges: [
        {
          ...sourced,
          sceneId: "SCN_1",
          operation: { kind: "removeCondition", predicate } as never,
        },
      ],
    });

  it("rejects an empty predicate", () => {
    expect(remove({})).toContain(
      "requires predicate.id and/or predicate.featureId"
    );
  });

  it("accepts {id}, {featureId} and both", () => {
    expect(remove({ id: "cond.home.dust" })).toBe("");
    expect(remove({ featureId: "fire" })).toBe("");
    expect(remove({ id: "cond.home.dust", featureId: "fire" })).toBe("");
  });
});

describe("connectionBlock / connectionConcealed take registry ids", () => {
  it("rejects a connection id that names nothing real", () => {
    const errors = validate({
      sceneChanges: [
        {
          ...sourced,
          sceneId: "J_A",
          operation: {
            kind: "connectionBlock",
            connectionId: "connection.nowhere.door",
            blocked: true,
            reason: "rubble",
          },
        },
      ],
    });
    expect(errors).toContain("names nothing real");
    expect(errors).toContain("exit id");
  });

  it("accepts a registry id for both operations", () => {
    expect(
      validate({
        sceneChanges: [
          {
            ...sourced,
            sceneId: "J_A",
            operation: {
              kind: "connectionBlock",
              connectionId: "connection.junc.home",
              blocked: true,
              reason: "rubble",
            },
          },
          {
            ...sourced,
            sceneId: "SCN_1",
            operation: {
              kind: "connectionConcealed",
              connectionId: "connection.home.junc",
              concealed: false,
            },
          },
        ],
      })
    ).toBe("");
  });

  it("rejects connectionConcealed without its boolean or with a fake id", () => {
    expect(
      validate({
        sceneChanges: [
          {
            ...sourced,
            sceneId: "SCN_1",
            operation: {
              kind: "connectionConcealed",
              connectionId: "connection.home.junc",
            },
          },
        ],
      })
    ).toContain("requires concealed boolean");
    expect(
      validate({
        sceneChanges: [
          {
            ...sourced,
            sceneId: "SCN_1",
            operation: {
              kind: "connectionConcealed",
              connectionId: "connection.ghost",
              concealed: true,
            },
          },
        ],
      })
    ).toContain("names nothing real");
  });

  it("rejects the retired connectionHidden / connectionDiscovered operations", () => {
    for (const operation of [
      {
        kind: "connectionHidden",
        connectionId: "connection.home.junc",
        hidden: false,
      },
      {
        kind: "connectionDiscovered",
        connectionId: "connection.home.junc",
        characterIds: ["npc_1"],
      },
    ]) {
      expect(
        validate({
          sceneChanges: [{ ...sourced, sceneId: "SCN_1", operation }],
        })
      ).not.toBe("");
    }
  });
});

describe("movement.viaConcealedConnectionId — the one-use grant through a concealed passage", () => {
  const via = (viaConcealedConnectionId: string): string =>
    text(
      validateRawResolution(
        {
          starting: [
            {
              actionId: ACTION_ID,
              movement: { route: ["J_A"], viaConcealedConnectionId },
            },
          ],
        },
        makeContext()
      )
    );

  it("accepts a grant naming a concealed connection", () => {
    expect(via("connection.junc.cellar")).not.toContain(
      "viaConcealedConnectionId"
    );
  });

  it("rejects a grant naming an open connection — it needs none", () => {
    expect(via("connection.junc.home")).toContain("is not concealed");
  });

  it("rejects a grant naming no connection at all", () => {
    expect(via("connection.ghost")).toContain(
      'viaConcealedConnectionId "connection.ghost" names no connection'
    );
  });
});

describe("a move that changes no holder is not a move", () => {
  // There is no item-level position within a holder, so `from === to` applies
  // cleanly and changes the world not at all: the actor perceives nothing and
  // tries it again.
  it("rejects a no-op move and points at place { placement } instead", () => {
    const out = validate({
      itemChanges: [
        {
          ...sourced,
          itemId: "item_lamppost",
          operation: { kind: "move", from: "scene:J_A", to: "scene:J_A" },
        },
      ],
    });
    expect(out).toContain(
      "moving a thing within its place is item place { placement, container }"
    );
  });

  it("still accepts a move that actually changes holder", () => {
    expect(
      validate({
        itemChanges: [
          {
            ...sourced,
            itemId: "item_lamppost",
            operation: { kind: "move", from: "scene:J_A", to: "npc_1" },
          },
        ],
      })
    ).toBe("");
  });
});

describe("a name code cannot derive an id from must bring its own", () => {
  // The derivation keeps `[a-z0-9]`; a name with none of either yields "",
  // and the minting falls back to `item_`, `item__2`, `item__3`. This world
  // runs in Chinese, so that is the common case.
  const created = (name: string, id?: string) =>
    validate({
      itemChanges: [
        {
          ...sourced,
          operation: {
            kind: "create",
            name,
            location: "scene:SCN_1",
            placement: "on the floor",
            ...(id !== undefined ? { id } : {}),
          },
        },
      ],
    });

  it("requires an id for a name with no Latin letters or digits", () => {
    const out = created("青铜钥匙");
    expect(out).toContain("needs an explicit id");
    expect(created("青铜钥匙", "item_bronze_key")).toBe("");
  });

  it("leaves a name code CAN derive from alone", () => {
    expect(created("a milestone")).toBe("");
    // One Latin character is enough to derive something that tells items
    // apart, so the requirement does not reach a mixed name.
    expect(created("钥匙 A")).toBe("");
  });
});

describe("item.create with an explicit id", () => {
  const create = (id: string) =>
    validate({
      itemChanges: [
        {
          ...sourced,
          operation: {
            kind: "create",
            name: "账本",
            location: "scene:SCN_1",
            placement: "on the floor",
            id,
          },
        },
      ],
    });

  it("rejects an id an existing item already wears", () => {
    expect(create("item_lamppost")).toContain("already taken");
  });

  it("rejects brackets, whitespace and over-long ids", () => {
    expect(create("item[ledger]")).toContain(
      "must not contain brackets or whitespace"
    );
    expect(create("item ledger")).toContain(
      "must not contain brackets or whitespace"
    );
    expect(create(`item_${"x".repeat(70)}`)).toContain("at most 64 characters");
  });

  it("rejects the same id created twice in one submission", () => {
    expect(
      validate({
        itemChanges: [
          {
            ...sourced,
            operation: {
              kind: "create",
              name: "Ledger",
              location: "scene:SCN_1",
              placement: "on the floor",
              id: "item.home.ledger",
            },
          },
          {
            ...sourced,
            operation: {
              kind: "create",
              name: "Ledger copy",
              location: "scene:J_A",
              placement: "on the floor",
              id: "item.home.ledger",
            },
          },
        ],
      })
    ).toContain("created more than once this tick");
  });

  it("lets an occurrence cite the id the same tick creates", () => {
    expect(
      validate({
        itemChanges: [
          {
            ...sourced,
            operation: {
              kind: "create",
              name: "Repair Ledger",
              location: "scene:SCN_1",
              placement: "on the floor",
              id: "item.home.ledger",
            },
          },
        ],
        occurrences: [
          {
            actionIds: [ACTION_ID],
            perceivers: [
              { characterId: "npc_1", sight: "clear", hearing: "clear" },
            ],
            content: "a ledger tumbles from the shelf",
          },
        ],
      })
    ).toBe("");
  });
});

describe("item.set and scene setSetting", () => {
  it("accepts a set that carries only a lighting change", () => {
    expect(
      validate({
        itemChanges: [
          {
            ...sourced,
            itemId: "item_glove",
            operation: { kind: "set", lightLevel: 0 },
          },
        ],
      })
    ).toBe("");
  });

  it("still rejects a set that changes nothing", () => {
    expect(
      validate({
        itemChanges: [
          { ...sourced, itemId: "item_glove", operation: { kind: "set" } },
        ],
      })
    ).toContain(
      "set needs at least one of description, appendDescription, isLightSource, lightLevel"
    );
  });

  it("does not take the retired hidden flag as a change — a reveal is a setSetting now", () => {
    expect(
      validate({
        itemChanges: [
          {
            ...sourced,
            itemId: "item_glove",
            operation: { kind: "set", hidden: false },
          },
        ],
      })
    ).toContain("set needs at least one of");
  });

  it("accepts setSetting with prose and rejects an empty one", () => {
    expect(
      validate({
        sceneChanges: [
          {
            ...sourced,
            sceneId: "R_MAIN",
            operation: {
              kind: "setSetting",
              setting: "The avenue lies bare where the stall once stood.",
            },
          },
        ],
      })
    ).toBe("");
    expect(
      validate({
        sceneChanges: [
          {
            ...sourced,
            sceneId: "R_MAIN",
            operation: { kind: "setSetting", setting: "  " },
          },
        ],
      })
    ).toContain("non-empty setting");
  });
});

describe("where an item lands: placement and container (schema v3)", () => {
  const move = (to: string, extra: Record<string, unknown> = {}) =>
    validate({
      itemChanges: [
        {
          ...sourced,
          itemId: "item_coin",
          operation: { kind: "move", from: "npc_1", to, ...extra },
        },
      ],
    });

  it("rejects a move to a place without a placement", () => {
    expect(move("scene:SCN_1")).toContain("needs a placement");
  });

  it("rejects a move to a character carrying a placement", () => {
    expect(
      validate({
        itemChanges: [
          {
            ...sourced,
            itemId: "item_lamppost",
            operation: {
              kind: "move",
              from: "scene:J_A",
              to: "npc_1",
              placement: "in a pocket",
            },
          },
        ],
      })
    ).toContain('carries no placement or container — write both as ""');
  });

  it("accepts a container that is an item of the destination place", () => {
    expect(
      move("scene:SCN_1", {
        placement: "under the chair",
        container: "item_chair",
      })
    ).toBe("");
  });

  it("rejects a container that is not at the destination place", () => {
    expect(
      move("scene:SCN_1", {
        placement: "in the post",
        container: "item_lamppost",
      })
    ).toContain('container "item_lamppost" is not an item at "scene:SCN_1"');
  });

  it("place moves a thing within its place; on a held thing it is refused", () => {
    expect(
      validate({
        itemChanges: [
          {
            ...sourced,
            itemId: "item_glove",
            operation: {
              kind: "place",
              placement: "on the kerb",
              container: "",
            },
          },
        ],
      })
    ).toBe("");
    expect(
      validate({
        itemChanges: [
          {
            ...sourced,
            itemId: "item_coin",
            operation: {
              kind: "place",
              placement: "on the table",
              container: "",
            },
          },
        ],
      })
    ).toContain("held by a character");
  });

  it("place without a usable placement is refused", () => {
    expect(
      validate({
        itemChanges: [
          {
            ...sourced,
            itemId: "item_glove",
            operation: { kind: "place", placement: "[ ]", container: "" },
          },
        ],
      })
    ).toContain("place.placement must say where");
  });
});

describe("quantity on a stack", () => {
  it("accepts counting a stack down and rejects zero or a fraction", () => {
    const setQty = (quantity: unknown) =>
      validate({
        itemChanges: [
          {
            ...sourced,
            itemId: "item_glove",
            operation: { kind: "set", quantity },
          },
        ],
      });
    expect(setQty(3)).toBe("");
    expect(setQty(0)).toContain("destroy the item instead");
    expect(setQty(1.5)).toContain("must be a whole number");
  });
});
