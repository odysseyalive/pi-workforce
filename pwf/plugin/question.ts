/** Pi-native question tool: RPC/TUI dialogs, explicit headless UNAVAILABLE. */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { screenLines, screenText } from "./short-text.ts";

export interface QuestionActivity {
  phase: "start" | "end";
  question: string;
}

export function registerQuestionTool(
  pi: ExtensionAPI,
  onQuestion: (sessionId: string, activity?: QuestionActivity) => void,
): void {
  pi.registerTool({
    name: "question",
    label: "Question",
    description: "Ask the user a question with options when human input is required to proceed",
    parameters: Type.Object({
      question: Type.String({ description: "The question to ask" }),
      options: Type.Array(Type.String(), { description: "Choices to present" }),
      allowInput: Type.Optional(Type.Boolean({ description: "Allow a free-form answer" })),
    }),
    executionMode: "sequential",
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const sessionId = ctx.sessionManager.getSessionId();
      onQuestion(sessionId, { phase: "start", question: params.question });
      try {
        if (!ctx.hasUI) {
          return {
            content: [{ type: "text", text: `QUESTION_UNAVAILABLE mode=${ctx.mode}` }],
            details: { status: "UNAVAILABLE", mode: ctx.mode, question: params.question },
            isError: true,
          };
        }
        if (!params.options.length) {
          return {
            content: [{ type: "text", text: "QUESTION_UNAVAILABLE: no options supplied" }],
            details: { status: "UNAVAILABLE", question: params.question }, isError: true,
          };
        }
        const other = "Type something...";
        const question = screenLines(params.question);
        const options = params.options.map(screenText);
        const choices = params.allowInput === false ? options : [...options, other];
        let answer = await ctx.ui.select(question, choices);
        let custom = false;
        if (answer === other) {
          answer = await ctx.ui.input(question, "Your answer");
          custom = true;
        }
        const details = {
          status: answer === undefined ? "CANCELLED" : "OK",
          question: params.question,
          answer: answer ?? null,
          custom,
        };
        return {
          content: [{ type: "text", text: answer === undefined ? "Question cancelled" : `User answered: ${answer}` }],
          details,
          isError: answer === undefined,
        };
      } finally {
        onQuestion(sessionId, { phase: "end", question: params.question });
      }
    },
  });
}
