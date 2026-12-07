import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_DIGEST_TOKENS, digestBudgetForContext, sessionDigest } from "../src/core/session-digest.ts";
import { fixtureCourses, handoutFixtures, prose, call, result } from "./fixtures/handouts.ts";

test("digest joins answers, authored options, commitments, practice, probe, asks, sides and notes", () => {
	const digest = sessionDigest(handoutFixtures(), { courses: fixtureCourses });
	const sessions = JSON.parse(digest.text).sessions;
	const teach = sessions[0];
	assert.equal(teach.course.name, "Calculus revision");
	assert.equal(teach.evidence.length, 5);
	const wrong = teach.evidence.find((e: { outcome: string }) => e.outcome === "wrong");
	assert.equal(wrong.question, "What is the derivative of x^2?");
	assert.equal(wrong.chosen[0].label, "x"); assert.equal(wrong.correctOptions[0].label, "2x");
	assert.equal(wrong.confidence, 90); assert.equal(wrong.misconception, true); assert.equal(wrong.severity, 1.9);
	assert.match(wrong.thinking, /forgot the coefficient/); assert.match(wrong.explanation, /exponent/);
	const unknown = teach.evidence.find((e: { outcome: string }) => e.outcome === "didn't know");
	assert.equal(unknown.correctOptions[0].label, "6(3x+1)");
	assert.equal(teach.evidence.find((e: { outcome: string }) => e.outcome === "correct").misconception, false);
	assert.equal(teach.focusAreas[0].messageId, "r_wrong");
	assert.match(teach.sideQuestions[0].messages[0].text, /slope/);
	assert.match(teach.evidence[0].assessment.strands[0].assessment, /confuses/);
	assert.equal(teach.evidence.at(-1).chosen[0].label, "Chain rule");
	assert.equal(sessions[1].evidence[0].modelSolution, "The power rule gives 3x^2.");
	assert.deepEqual(sessions[1].focusAreas.map((e: { reason: string }) => e.reason), ["surrendered", "solvedWithHints"]);
	assert.equal(sessions[2].kind, "notes"); assert.match(sessions[2].teacherProse[0].text, /Power rule/);
});

test("conclusion marks covered and skipped explicitly without inventing mastery", () => {
	const record = { ...handoutFixtures()[0]!, conclusion: { at: "2026-12-04", by: "learner" as const, summary: "Wrap up before chain rule", skippedNodeIds: ["chain"] } };
	const session = JSON.parse(sessionDigest([record]).text).sessions[0];
	assert.deepEqual(session.plan.nodes.map((n: { state: string }) => n.state), ["covered", "skipped"]);
	assert.equal(session.conclusion.summary, "Wrap up before chain rule");
	assert.equal(session.focusAreas.at(-1).reason, "Skipped topic (not covered)");
});

test("deterministic truncation keeps all mistakes and strips image bytes", () => {
	const records = handoutFixtures();
	records[0]!.messages.push(prose("huge", "Long teacher prose 🦉 ".repeat(5000) + "data:image/png;base64,c2VjcmV0"));
	records[0]!.imageSnapshots = { image: { data: "PRIVATE_IMAGE_BYTES", mimeType: "image/png", width: 1, height: 1 } };
	const first = sessionDigest(records, { maxTokens: 10000 });
	assert.deepEqual(first, sessionDigest(records, { maxTokens: 10000 }));
	assert.ok(first.truncated); assert.ok(first.tokenUpperBound <= 10000);
	assert.doesNotMatch(first.text, /c2VjcmV0|PRIVATE_IMAGE_BYTES/);
	const evidence = JSON.parse(first.text).sessions[0].evidence;
	assert.equal(evidence.filter((e: { outcome: string }) => ["wrong", "didn't know"].includes(e.outcome)).length, 2);
	// Never refuses: even a budget the mistakes cannot meet returns every wrong answer and says so.
	const tiny = sessionDigest(records, { maxTokens: 100 });
	assert.equal(tiny.overBudget, true); assert.ok(tiny.trimmed.length > 0);
	assert.equal(JSON.parse(tiny.text).sessions[0].evidence.filter((e: { outcome: string }) => ["wrong", "didn't know"].includes(e.outcome)).length, 2);
});

test("failed and refused tools stay out; dismissed and free-text checks are honest", () => {
	const record = handoutFixtures()[0]!;
	record.messages.push(call("refused", "conclude", { outcome: "movedOn" }), result("refused", "conclude", { ok: false }),
		call("dismiss", "quiz", { question: "Skip?" }), result("dismiss", "quiz", { dismissed: true }),
		call("explain", "explain", { question: "Explain rates", correctAnswer: "Change per unit input" }), result("explain", "explain", { text: "a slope", thinking: "ratio" }),
		{ ...result("failed", "quiz", { correct: false, questionText: "Hidden failure" }), isError: true });
	const evidence = JSON.parse(sessionDigest([record]).text).sessions[0].evidence;
	assert.equal(evidence.at(-2).outcome, "dismissed"); assert.equal(evidence.at(-1).outcome, "ungraded");
	assert.equal(evidence.at(-1).correctAnswer, "Change per unit input");
	assert.doesNotMatch(JSON.stringify(evidence), /Hidden failure|movedOn/);
});

/** Synthetic session shaped like a long real teach session: many 4-option quizzes with explanations
 *  and thinking, a few of them wrong. No learner content. */
function largeSession(quizzes: number, wrongEvery = 7) {
	const record = handoutFixtures()[0]!;
	record.id = "chat_large"; record.messages = [];
	for (let i = 0; i < quizzes; i++) {
		const wrong = i % wrongEvery === 3;
		const options = ["alpha", "beta", "gamma", "delta"].map(label => ({ label: `${label} option for question ${i} with some descriptive wording`, value: label }));
		const explanation = `Why the answer to question ${i} holds: ${"a careful worked explanation sentence. ".repeat(12)}`;
		record.messages.push(call(`q${i}`, "quiz", { nodeId: "power", question: `Question ${i}: which statement about item ${i} is true?`, options, correctAnswer: "gamma", explanation }),
			result(`q${i}`, "quiz", { questionText: `Question ${i}: which statement about item ${i} is true?`, options: options.map((o, k) => ({ index: k + 1, label: o.label })), answers: [{ index: wrong ? 1 : 3, label: wrong ? options[0]!.label : options[2]!.label }],
				correctIndices: [3], correct: !wrong, dontKnow: false, confidence: wrong ? 85 : 60, thinking: `My reasoning for ${i}: ${"I considered every option in turn. ".repeat(6)}`, explanation }));
		record.messages.push(prose(`t${i}`, `Teacher commentary ${i}. ${"Context sentence. ".repeat(40)}`));
	}
	return record;
}

test("a single realistic large session degrades gracefully instead of being refused (review-1 #12)", () => {
	const record = largeSession(60);
	const full = sessionDigest([record], { maxTokens: 10_000_000 });
	assert.ok(new TextEncoder().encode(full.text).length > 24000, "the old 24000-byte budget would have rejected this session");
	const wrongIds = JSON.parse(full.text).sessions[0].evidence.filter((e: { outcome: string }) => e.outcome === "wrong").map((e: { messageId: string }) => e.messageId);
	assert.ok(wrongIds.length >= 8);
	// Default budget keeps a session this size whole.
	const byDefault = sessionDigest([record]);
	assert.ok(byDefault.tokenUpperBound <= DEFAULT_DIGEST_TOKENS); assert.equal(byDefault.overBudget, false);
	// A budget well below the full size trims, in order, but keeps every mistake and never throws.
	for (const maxTokens of [20_000, 8_000, 3_000]) {
		const digest = sessionDigest([record], { maxTokens });
		const parsed = JSON.parse(digest.text);
		assert.ok(digest.tokenUpperBound <= maxTokens || digest.overBudget, `${maxTokens}: ${digest.tokenUpperBound}`);
		const kept = parsed.sessions[0].evidence.filter((e: { outcome: string }) => e.outcome === "wrong");
		assert.deepEqual(kept.map((e: { messageId: string }) => e.messageId), wrongIds, "every wrong answer survives");
		for (const e of kept) { assert.ok(e.question); assert.ok(e.chosen.length); assert.ok(e.correctOptions.length); }
		assert.ok(digest.trimmed.length > 0); assert.deepEqual(parsed.trimmed, digest.trimmed);
	}
	// Correct items go last-first: the earliest correct answers outlive the latest ones.
	const mid = JSON.parse(sessionDigest([record], { maxTokens: 6_000 }).text).sessions[0].evidence.filter((e: { outcome: string }) => e.outcome === "correct").map((e: { messageId: string }) => e.messageId);
	const all = JSON.parse(full.text).sessions[0].evidence.filter((e: { outcome: string }) => e.outcome === "correct").map((e: { messageId: string }) => e.messageId);
	assert.ok(mid.length < all.length); assert.deepEqual(mid, all.slice(0, mid.length));
});

test("the digest budget follows the model context window", () => {
	assert.equal(digestBudgetForContext(undefined), DEFAULT_DIGEST_TOKENS);
	assert.equal(digestBudgetForContext(128_000), 57_600);
	assert.equal(digestBudgetForContext(1_000), 8_000);
	assert.equal(digestBudgetForContext(10_000_000), 150_000);
});

test("a whole-course scope degrades quickly and reports every trim, including teacher prose (review-1 #12)", () => {
	const records = Array.from({ length: 30 }, (_, i) => { const r = largeSession(60); r.id = `chat_course_${i}`; r.createdAt = `2026-12-01T10:${String(i).padStart(2, "0")}:00.000Z`; return r; });
	const started = Date.now();
	const digest = sessionDigest(records, { maxTokens: 57_600 });
	assert.ok(Date.now() - started < 3000, `reducer must not be quadratic (took ${Date.now() - started} ms)`);
	const parsed = JSON.parse(digest.text);
	const wrong = parsed.sessions.flatMap((s: { evidence: { outcome: string }[] }) => s.evidence).filter((e: { outcome: string }) => e.outcome === "wrong").length;
	assert.equal(wrong, 30 * Math.floor((60 + 3) / 7), "every wrong answer in every session survives");
	assert.ok(digest.trimmed.some(t => /teacher prose entries omitted/.test(t)), JSON.stringify(digest.trimmed));
	assert.ok(digest.trimmed.some(t => /correct or ungraded items dropped/.test(t)));
	assert.deepEqual(parsed.trimmed, digest.trimmed);
	if (digest.overBudget) assert.ok(digest.trimmed.some(t => t.includes("wrong and don't-know items alone exceed the budget")), "an unavoidable overrun is stated, never silent");
});
