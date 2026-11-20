import type React from "react";
import { useMemo, useRef, useState } from "react";
import type { MentionLabel, PlayerInput } from "../../services/playerApi";
import { MentionPreview } from "./TaggedText";
import { type LabelLookup, SKILL_DOMAINS } from "./playConstants";

interface PickerState {
  /** Index of the `@` in the text. */
  start: number;
  /** What was typed after the `@`, up to the caret. */
  query: string;
}

/** An open `@` directly before the caret, if the caret sits in one. */
function detectPicker(value: string, caret: number): PickerState | null {
  const before = value.slice(0, caret);
  const at = before.lastIndexOf("@");
  if (at < 0) return null;
  const query = before.slice(at + 1);
  if (/[\s[\]@]/.test(query) || query.length > 20) return null;
  return { start: at, query };
}

const KIND_TEXT: Record<MentionLabel["kind"], string> = {
  character: "人",
  item: "物",
  scene: "地",
};

const field =
  "h-9 min-h-0 w-full min-w-0 rounded border border-solid border-gray-300 bg-white px-2 py-1.5 text-sm text-gray-900 focus:ring-2 focus:ring-blue-500";
const caption = "mb-1 block text-xs font-medium text-gray-600";

export function ActInput({
  mentions,
  skillValues,
  busy,
  canSubmit,
  labelOf,
  onCommand,
}: {
  mentions: MentionLabel[];
  skillValues: Record<string, number>;
  busy: boolean;
  canSubmit: boolean;
  labelOf: LabelLookup;
  onCommand: (input: PlayerInput) => Promise<boolean>;
}) {
  const [target, setTarget] = useState("");
  const [utterance, setUtterance] = useState("");
  const [minutes, setMinutes] = useState("");
  const staleTarget = !!target && !mentions.some((m) => m.handle === target);
  const [text, setText] = useState("");
  const [skillId, setSkillId] = useState("");
  const selectedSkill = Object.hasOwn(skillValues, skillId) ? skillId : "";
  const [picker, setPicker] = useState<PickerState | null>(null);
  const [highlight, setHighlight] = useState(0);
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);

  const matches = useMemo(() => {
    if (!picker) return [];
    const q = picker.query.toLowerCase();
    return mentions.filter(
      (m) =>
        q === "" ||
        m.label.toLowerCase().includes(q) ||
        m.handle.toLowerCase().includes(q)
    );
  }, [picker, mentions]);

  const pickerOpen =
    picker !== null && picker.start !== dismissedAt && matches.length > 0;

  function syncPicker(value: string, caret: number) {
    const next = detectPicker(value, caret);
    setPicker(next);
    setHighlight(0);
    if (!next || next.start !== dismissedAt) setDismissedAt(null);
  }

  function choose(m: MentionLabel) {
    if (!picker) return;
    const end = picker.start + 1 + picker.query.length;
    const token = `@[${m.handle}] `;
    const next = text.slice(0, picker.start) + token + text.slice(end);
    const caret = picker.start + token.length;
    setText(next);
    setPicker(null);
    requestAnimationFrame(() => {
      const ta = taRef.current;
      if (!ta) return;
      ta.focus();
      ta.setSelectionRange(caret, caret);
    });
  }

  async function submit() {
    const trimmed = text.trim();
    if (!canSubmit || (!trimmed && !utterance.trim()) || busy || staleTarget) return;
    const ok = await onCommand({
      kind: "act",
      text: trimmed,
      ...(target ? { target } : {}),
      ...(utterance.trim() ? { utterance: utterance.trim() } : {}),
      ...(minutes ? { durationMinutes: Number(minutes) } : {}),
      ...(selectedSkill ? { skillId: selectedSkill } : {}),
    });
    if (ok) {
      setText("");
      setUtterance("");
      setMinutes("");
      setSkillId("");
      setTarget("");
      setPicker(null);
    }
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    // Chinese IME: Enter confirms the composition, not the action.
    if (e.nativeEvent.isComposing) return;
    if (pickerOpen) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setHighlight((h) => (h + 1) % matches.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setHighlight((h) => (h - 1 + matches.length) % matches.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        const m = matches[Math.min(highlight, matches.length - 1)];
        if (m) choose(m);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        if (picker) setDismissedAt(picker.start);
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      e.currentTarget.form?.requestSubmit();
    }
  }

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <fieldset disabled={busy} className="min-w-0">
        <legend className="mb-2 text-sm font-semibold text-gray-800">
          行动
        </legend>
        <div className="grid grid-cols-2 items-end gap-2 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.6fr)_minmax(0,1.4fr)_minmax(0,1fr)_6rem_auto]">
          <label>
            <span className={caption}>目标</span>
            <select
              className={field}
              value={target}
              onChange={(e) => setTarget(e.target.value)}
            >
              <option value="">无特定目标</option>
              {staleTarget && (
                <option value={target} disabled>
                  请重新选择目标
                </option>
              )}
              {mentions.map((m) => (
                <option key={m.handle} value={m.handle}>
                  {m.label}
                </option>
              ))}
            </select>
          </label>
          <div className="relative">
            <label>
              <span className={caption}>做什么</span>
              <textarea
                ref={taRef}
                rows={1}
                required={!utterance.trim()}
                className={`${field} block resize-none`}
                placeholder="描述动作，@ 提及"
                value={text}
                onChange={(e) => {
                  setText(e.target.value);
                  syncPicker(
                    e.target.value,
                    e.target.selectionStart ?? e.target.value.length
                  );
                }}
                onKeyDown={onKeyDown}
                onClick={(e) =>
                  syncPicker(
                    e.currentTarget.value,
                    e.currentTarget.selectionStart ??
                      e.currentTarget.value.length
                  )
                }
                onBlur={() => setTimeout(() => setPicker(null), 150)}
              />
            </label>
            {pickerOpen && (
              <ul className="absolute z-20 left-0 bottom-full mb-1 w-64 max-h-56 overflow-auto bg-white border border-gray-300 rounded shadow text-sm">
                {matches.map((m, i) => (
                  <li key={m.handle}>
                    <button
                      type="button"
                      onMouseDown={(e) => {
                        e.preventDefault();
                        choose(m);
                      }}
                      className={`w-full text-left px-2 py-1 ${
                        i === highlight ? "bg-blue-100" : "hover:bg-gray-100"
                      }`}
                    >
                      <span className="text-xs text-gray-400 mr-1">
                        [{KIND_TEXT[m.kind]}]
                      </span>
                      {m.label}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <label>
            <span className={caption}>说什么（可选）</span>
            <input
              className={field}
              value={utterance}
              placeholder="角色的原话"
              onChange={(e) => setUtterance(e.target.value)}
            />
          </label>
          <label>
            <span className={caption}>技能（可选）</span>
            <select
              className={field}
              value={selectedSkill}
              onChange={(e) => setSkillId(e.target.value)}
            >
              <option value="">不使用</option>
              {SKILL_DOMAINS.filter((s) =>
                Object.hasOwn(skillValues, s.id)
              ).map((s) => (
                <option key={s.id} value={s.id}>
                  {s.label} · {skillValues[s.id]}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span className={caption}>耗时（可选）</span>
            <input
              type="number"
              min={1}
              max={10080}
              step={1}
              className={field}
              value={minutes}
              placeholder="分钟"
              aria-label="预计耗时（分钟）"
              onChange={(e) => setMinutes(e.target.value)}
            />
          </label>
          <button
            type="submit"
            disabled={!canSubmit || busy || (!text.trim() && !utterance.trim()) || staleTarget}
            className="rounded bg-blue-600 px-3 py-1.5 text-sm text-white hover:bg-blue-700 disabled:opacity-50"
          >
            {canSubmit ? "提交并继续" : "结算中…"}
          </button>
        </div>
        {text.includes("@[") && (
          <div className="text-xs text-gray-600 bg-gray-50 rounded px-2 py-1">
            预览：
            <MentionPreview text={text} labelOf={labelOf} />
          </div>
        )}
      </fieldset>
    </form>
  );
}
