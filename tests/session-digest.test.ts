import assert from "node:assert/strict";
import { test } from "node:test";
import { DigestBudgetError, sessionDigest } from "../src/core/session-digest.ts";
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
	assert.ok(first.truncated); assert.ok(new TextEncoder().encode(first.text).length <= 10000);
	assert.doesNotMatch(first.text, /c2VjcmV0|PRIVATE_IMAGE_BYTES/);
	const evidence = JSON.parse(first.text).sessions[0].evidence;
	assert.equal(evidence.filter((e: { outcome: string }) => ["wrong", "didn't know"].includes(e.outcome)).length, 2);
	assert.throws(() => sessionDigest(records, { maxTokens: 100 }), DigestBudgetError);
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
