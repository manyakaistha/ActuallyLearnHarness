import type { ChatRecord, CourseState } from "../../src/core/contracts.ts";
import type { LhMessage } from "../../src/core/native-messages.ts";
const at = "2026-12-01T10:00:00.000Z";
export const call = (id: string, name: string, args: Record<string, unknown>): LhMessage => ({ id: `m_${id}`, role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }], timestamp: 1 } as LhMessage);
export const result = (id: string, toolName: string, details: unknown): Extract<LhMessage, { role: "toolResult" }> => ({ id: `r_${id}`, role: "toolResult", toolCallId: id, toolName, details, content: [{ type: "text", text: "ok" }], isError: false, timestamp: 2 } as Extract<LhMessage, { role: "toolResult" }>);
export const prose = (id: string, text: string): LhMessage => ({ id, role: "assistant", content: [{ type: "text", text }], timestamp: 3 } as LhMessage);
export const fixtureCourses: CourseState = { version: 1, courses: [{ id: "crs_math", name: "Calculus revision", createdAt: at, includes: [], folders: [] }], membership: { chat_derivatives: "crs_math", chat_practice: "crs_math", chat_notes: "crs_math" }, folderFiles: {}, sessionFiles: {} };
export function handoutFixtures(): ChatRecord[] {
	return [{ id: "chat_derivatives", title: "Derivatives and the chain rule", createdAt: at, updatedAt: at, tree: { version: 1, nodes: [{ id: "power", title: "Power rule" }, { id: "chain", title: "Chain rule" }], edges: [{ from: "power", to: "chain" }] }, messages: [
		{ id: "u1", role: "user", content: "Teach derivatives of powers and compositions.", timestamp: 0 },
		call("probe_done", "probe_done", { assessment: { strands: [{ strand: "Derivative", assessment: "Recognizes slope but confuses a function value with its rate of change. Chain rule remains untested." }] } }), result("probe_done", "probe_done", { ok: true }),
		prose("lesson", "The derivative measures instantaneous rate of change. Power rule: d(x^n)/dx = n*x^(n-1). For x^2 the derivative is 2x. At x=3 the slope is 6. For a composition f(g(x)), the chain rule is f'(g(x))*g'(x). For (3x+1)^2, differentiate the outer square and multiply by inner derivative 3: 2(3x+1)*3 = 6(3x+1)."),
		call("wrong", "quiz", { nodeId: "power", question: "What is the derivative of x^2?", options: [{ label: "x", value: "x" }, { label: "2x", value: "2x" }], correctAnswer: "2x", explanation: "Multiply by the exponent 2 and reduce the power by 1: 2x." }),
		result("wrong", "quiz", { kind: "quiz", questionText: "What is the derivative of x^2?", options: [{ index: 1, label: "x" }, { index: 2, label: "2x" }], answers: [{ index: 1, label: "x", value: "x" }], correctIndices: [2], correct: false, dontKnow: false, confidence: 90, thinking: "I reduced the power by one but forgot the coefficient.", explanation: "Multiply by the exponent 2 and reduce the power by 1: 2x." }),
		call("unknown", "quiz", { nodeId: "chain", question: "Differentiate (3x+1)^2.", options: [{ label: "2(3x+1)", value: "missing-inner" }, { label: "6(3x+1)", value: "chain" }], correctAnswer: "chain", explanation: "The inner derivative is 3, so multiply 2(3x+1) by 3." }),
		result("unknown", "quiz", { kind: "quiz", questionText: "Differentiate (3x+1)^2.", answers: [], dontKnow: true, correct: false, thinking: "I do not know where the factor 3 goes." }),
		call("correct", "quiz", { question: "At x=3, what is the slope of x^2?", options: [{ label: "6", value: "6" }, { label: "9", value: "9" }], correctAnswer: "6", explanation: "Use derivative 2x at x=3: 6." }),
		result("correct", "quiz", { questionText: "At x=3, what is the slope of x^2?", answers: [{ index: 1, label: "6", value: "6" }], correct: true, dontKnow: false, confidence: 70 }),
		call("ask", "ask_user_question", { question: "What do you want to revise?" }), result("ask", "ask_user_question", { questionText: "What do you want to revise?", answers: [{ index: 1, label: "Chain rule", value: "chain" }], other: "Power-rule coefficients" }),
	], sideChats: [{ id: "side", open: false, createdAt: at, anchor: { messageId: "lesson", partId: "lesson-t0", blockIndex: 0, blockText: "The derivative measures instantaneous rate of change." }, messages: [{ id: "sideq", role: "user", text: "Is the slope the same as the function value?", at }, { id: "sidea", role: "assistant", text: "No. For x^2 at x=3 the value is 9 but the slope is 6.", at }] }] },
	{ id: "chat_practice", title: "Practising power-rule coefficients", kind: "practice", practiceTarget: 2, createdAt: "2026-12-02T10:00:00.000Z", updatedAt: at, messages: [
		call("p1", "problem", { statement: "Differentiate x^3.", modelSolution: "The power rule gives 3x^2." }), result("p1", "problem", { ok: true }),
		{ id: "thinking", role: "custom", customType: "practice-thinking", content: "Your thinking: x^2", display: true, details: { problemCallId: "p1", text: "x^2; I forgot to multiply by three." }, timestamp: 1 },
		call("c1", "conclude", { outcome: "solvedWithHints", verdict: "Initially wrote x^2, omitting the coefficient 3; corrected to 3x^2 after a hint about the exponent." }), result("c1", "conclude", { ok: true }),
		call("p2", "problem", { statement: "Differentiate (2x+1)^3.", modelSolution: "The chain rule gives 3(2x+1)^2 * 2 = 6(2x+1)^2." }), result("p2", "problem", { ok: true }),
		call("c2", "conclude", { outcome: "surrendered", verdict: "Could not apply the inner derivative 2; practise identifying the outer and inner functions." }), result("c2", "conclude", { ok: true }),
	] },
	{ id: "chat_notes", title: "Derivative reference notes", kind: "notes", createdAt: "2026-12-03T10:00:00.000Z", updatedAt: at, messages: [prose("notes", "## Rules\nPower rule: d(x^n)/dx = n*x^(n-1).\n## Reminder\nMultiply by the inner derivative when using the chain rule.")] }];
}
