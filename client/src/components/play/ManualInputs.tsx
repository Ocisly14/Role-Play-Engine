import type { PlayerInput, PlayerView } from "../../services/playerApi";
import { ActInput } from "./ActInput";
import type { LabelLookup } from "./playConstants";

const btn =
  "px-3 py-1 rounded text-sm disabled:opacity-50 disabled:cursor-not-allowed";

/** Manual mode: 行动, exits, 睡觉, and the world's last refusal. */
export function ManualInputs({
  playerId,
  options,
  skillValues,
  busy,
  canSubmit,
  labelOf,
  refusal,
  onCommand,
}: {
  playerId: string;
  options: PlayerView["options"];
  skillValues: Record<string, number>;
  busy: boolean;
  canSubmit: boolean;
  labelOf: LabelLookup;
  refusal: string | null;
  onCommand: (input: PlayerInput) => Promise<boolean>;
}) {
  return (
    <div className="space-y-4">
      <ActInput
        mentions={[{ handle: playerId, label: "自己", kind: "character" }, ...options.mentions]}
        skillValues={skillValues}
        busy={busy}
        canSubmit={canSubmit}
        labelOf={labelOf}
        onCommand={onCommand}
      />

      <div className="space-y-1">
        <div className="text-sm font-medium text-gray-700">出口</div>
        {options.exits.length === 0 ? (
          <div className="text-xs text-gray-400">没有可走的出口</div>
        ) : (
          <div className="flex flex-wrap gap-2">
            {options.exits.map((exit) => (
              <button
                key={exit.handle}
                type="button"
                disabled={busy || !canSubmit}
                onClick={() => void onCommand({ kind: "move", to: exit.handle })}
                className={`${btn} bg-emerald-600 text-white hover:bg-emerald-700`}
              >
                → {exit.label}
              </button>
            ))}
          </div>
        )}
      </div>

      <div>
        <button
          type="button"
          disabled={busy || !canSubmit}
          onClick={() => void onCommand({ kind: "sleep" })}
          className={`${btn} bg-indigo-700 text-white hover:bg-indigo-800`}
        >
          睡觉
        </button>
      </div>

      {refusal && (
        <div className="rounded border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-700 whitespace-pre-wrap">
          世界拒绝了：{refusal}
        </div>
      )}
    </div>
  );
}
