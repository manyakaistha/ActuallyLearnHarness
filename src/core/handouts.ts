import { z } from "zod";
import type { ChatRecord, CourseState } from "./contracts.ts";

export const HANDOUT_TEMPLATES = {
	revision: "Revision handout",
	mistakes: "Mistakes & focus areas",
	session: "Session notes",
	cheatsheet: "Cheat sheet",
} as const;
const id = z.string().regex(/^[A-Za-z0-9_-]+$/).max(200);
export const handoutRequest = z.object({
	chatIds: z.array(id).min(1).max(200).optional(),
	courseId: id.optional(),
	template: z.enum(["revision", "mistakes", "session", "cheatsheet"]),
	density: z.enum(["Cheat Sheet", "Structured Summary", "Exam Cram"]).optional(),
}).strict().refine(body => body.chatIds !== undefined || body.courseId !== undefined, "Choose sessions or a course.");

/** Whole-course scope is the course's own original sessions, matching the sidebar.
 * Generated handouts stay out so repeated exports cannot recursively amplify notes. */
export function selectHandoutSessions(input: z.infer<typeof handoutRequest>, records: readonly ChatRecord[], courses: CourseState): ChatRecord[] {
	if (input.courseId && !courses.courses.some(c => c.id === input.courseId)) throw new Error("Unknown course.");
	const ids = input.chatIds ? [...new Set(input.chatIds)] : records.filter(c => courses.membership[c.id] === input.courseId && !c.notesSource).map(c => c.id);
	if (!ids.length) throw new Error("No sessions in this scope.");
	return ids.map(id => {
		const record = records.find(c => c.id === id);
		if (!record) throw new Error("Unknown session.");
		if (input.courseId && courses.membership[id] !== input.courseId) throw new Error("Selected session is outside this course.");
		return record;
	}).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}
