import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { NEEDS_INPUT } from "./outcome.ts";

/** Explicitly loaded in the native CLI, not a replacement runtime or provider. */
export default function childGuard(pi: ExtensionAPI) {
  if (process.env.PI_SUB_CHILD !== "1") return;
  let blocked: string | undefined;
  const check = (ctx: ExtensionContext) => {
    const expected = `${process.env.PI_SUB_EXPECTED_PROVIDER}/${process.env.PI_SUB_EXPECTED_MODEL} thinking=${process.env.PI_SUB_EXPECTED_THINKING}`;
    const actual = `${ctx.model?.provider}/${ctx.model?.id} thinking=${ctx.thinkingLevel}`;
    if (expected !== actual)
      blocked ??= `Worker model mismatch: expected ${expected}, got ${actual}`;
    if (blocked) {
      console.error(blocked);
      // Never await abort from an active hook: abort waits for this run to finish.
      void ctx.abort();
    }
    return !!blocked;
  };
  pi.on("session_start", (_event, ctx) => {
    check(ctx);
  });
  pi.on("before_agent_start", (event, ctx) => {
    if (check(ctx)) return;
    event.systemPromptOptions.sections.pi_sub = `Work on the assigned task in the shared working directory. If you cannot proceed without a decision from the parent, begin your final reply with exactly \`${NEEDS_INPUT}\` followed by the concrete question. Otherwise reply normally. Return the smallest sufficient handoff for the parent's next decision or action: result or blocking question, relevant paths, verification, decisive reasons and material risks or uncertainty. Prefer references to copied content, but include evidence needed to judge correctness. Omit acknowledgements and routine progress narration. Follow-ups add new information with enough context to interpret it.`;
  });
  pi.on("before_provider_request", (_event, ctx) => {
    check(ctx);
  });
  // Restored sessions can compact before before_agent_start.
  pi.on("session_before_compact", (_event, ctx) => {
    if (check(ctx)) return { cancel: true };
  });
}
