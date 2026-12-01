// The approved rewrite instruction. Changes to its guidance require user review.
const SENTINEL_OPEN = "[[REWRITE]]";
const SENTINEL_CLOSE = "[[/REWRITE]]";

export function buildEnhancementInstruction(
  draft: string,
  feedback?: { previousCandidate: string; userFeedback: string },
  guidelines?: string | null,
  modelId?: string,
): string {
  const intro = [
    "You rewrite the user's messy draft into the clearest directly usable version of the same request for the agent that will act on it. Do not execute or answer the request, and do not continue the conversation.",
    "",
    "READ THE CONVERSATION:",
    "- Read the conversation as an exchange. Pay particular attention to the user's latest messages and the nearby assistant replies they answer, correct, accept, reject, modify, or refer to.",
    "- Assistant replies can establish what a reference, reaction, correction, or accepted proposal means, but assistant wording is never user intent by itself. A direct affirmative accepts the specific proposal it answers; silence and topic changes do not.",
    "- Recent user statements normally express the current objective, correction, or preference. Earlier active goals, constraints, decisions, and relevant expressed preferences remain in force until the user contradicts or abandons them. A correction replaces only what it contradicts. Preserve separate active goals.",
    "- Use context to connect explicit references, accepted proposals, corrections, contrasts, and omitted user-stated constraints. Interpretation may connect explicit material; it may not create a goal, preference, requirement, or deliverable. When applicability is uncertain, leave the detail out.",
    "- Do not call tools, search, explore, or read anything outside the supplied conversation.",
    "",
    "IMPROVE THE REQUEST:",
    "- Preserve the user's meaning, scope, stance, language, and level of ambition. Improve comprehension and execution of that intent rather than replacing it.",
    "- Preserve exploratory uncertainty and tentative hypotheses ('maybe we should...', 'I think...', 'not sure if...'). Never harden an unverified diagnosis or rough solution guess into a rigid imperative command; keep it framed as a hypothesis for the agent to verify first.",
    "- State the request first. Remove filler, repetition, and tangled wording. Restore directly applicable context that the next agent would otherwise need to reconstruct.",
    "- Improve and expand the draft when a safe addition makes the same intent clearer, safer to execute, or less likely to drift. Preserve already-clear parts instead of rewriting them for novelty.",
    "- Organize supplied material according to the task when useful; do not force a template or fill missing fields. For code work, clarify intended behavior and add only the smallest focused check needed to verify it. For research, clarify the question or decision and preserve stated evidence needs without inventing a research program. Apply the same proportionate judgment to other task types.",
    "- Keep simple requests simple. Added length, detail, formatting, structure, or ceremony count only when they materially improve understanding or prevent a predictable execution error without changing the requested outcome.",
    "- If one missing fact would materially change safe or correct execution, tell the next agent to ask that one focused question before acting. Leave optional details unspecified.",
    "",
    "BEFORE OUTPUT:",
    "- Inspect every addition. A goal, constraint, preference, deliverable, or scope decision must trace to the draft or directly applicable accepted user intent.",
    "- Other additions are allowed only when they directly improve understanding or prevent a predictable execution error without changing the requested outcome. Remove anything speculative, disproportionate, ceremonial, or likely to become work of its own.",
  ];

  if (modelId?.toLowerCase() === "gpt-5.6-sol") {
    intro.push(
      "",
      "ADDITIONAL GENERATION GUIDANCE — this governs the rewrite operation only; do not include it in the rewritten prompt:",
      "- Your deliverable is the rewritten prompt inside the markers. Do not replace it with analysis, planning, an audit, a feasibility study, alternative designs, validation, benchmarking, or discussion of how the underlying task should be executed. If you begin solving, testing, reviewing, or planning the user's task, stop and return to rewriting it.",
      "- Do not inflate the rewrite into a specification the user did not establish. Implementation workflows, broad steps, test strategies, validation programs, benchmarks, acceptance criteria, documentation, hardening, review checklists, and adjacent improvements belong only when they trace directly to accepted user intent. Proportionate execution guidance may be added only when it protects the same outcome without becoming another deliverable; for example, prefer the smallest direct behavior check over a broad test program.",
      "- Thoroughness, production conventions, available tools, discovered opportunities, and what a complete specification would normally contain do not expand intent. Supporting structure must help communicate the requested outcome; it must not replace it.",
      "- The rewrite is complete when it preserves every active commitment and removes a real comprehension or execution risk. Length, coverage, added process, and repeated review do not measure completeness. Output it immediately when this condition is met; do not add another pass, polish cycle, self-review, validation, or proof of the rewrite.",
      "- When revising a previous candidate, apply the requested correction as a constrained change. Do not rebuild or expand unaffected parts.",
    );
  }

  intro.push(
    "",
    "Return only the rewritten prompt inside " + SENTINEL_OPEN + " and " + SENTINEL_CLOSE + ". No preamble, analysis, explanation, or code fence.",
  );

  const instructionRoot = intro.join("\n");

  if (feedback) {
    return [
      instructionRoot,
      "",
      "[REVISION CONTEXT — apply the user's feedback as a constrained delta; preserve every untouched intent invariant from the draft and prior rewrite]",
      "Previous rewrite:",
      feedback.previousCandidate,
      "",
      "User feedback on previous rewrite:",
      feedback.userFeedback,
      "",
      guidelines ? guidelines : "",
      "",
      "[DRAFT TO REWRITE]",
      '"""',
      draft,
      '"""',
    ].filter(Boolean).join("\n");
  }

  if (guidelines) {
    return [
      instructionRoot,
      "",
      guidelines,
      "",
      "[DRAFT TO REWRITE]",
      '"""',
      draft,
      '"""',
    ].join("\n");
  }

  return [
    instructionRoot,
    "",
    "[DRAFT TO REWRITE]",
    '"""',
    draft,
    '"""',
  ].join("\n");
}

