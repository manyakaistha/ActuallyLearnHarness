"use client";

import { useEffect, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { HostDialog } from "@/components/host-dialog";
import { useCourses } from "@/components/courses";
import { HANDOUT_TEMPLATES, type HandoutTemplate, type SessionNotesSource } from "@/src/core";

export interface HandoutSession {
	id: string; title: string; createdAt: string; kind: string; courseId?: string | null; coverage: string; notesSource?: SessionNotesSource;
}
type Scope = "session" | "selected" | "course";
type Seed = { chatId?: string; courseId?: string };
const fieldClass = "rounded-md border border-border bg-background p-2 text-sm";
const buttonClass = "rounded-md px-3 py-2 text-sm hover:bg-accent disabled:opacity-40";

/** Controlled inputs inside a standalone body for DOM verification. */
export function HandoutForm({ seed, sessions, courses, busy, failure, onGenerate, onClose }: {
	seed: Seed; sessions: HandoutSession[]; courses: { id: string; name: string }[]; busy: boolean; failure: string;
	onGenerate: (input: { chatIds?: string[]; courseId?: string; template: HandoutTemplate; density: string }) => void; onClose: () => void;
}) {
	const [scope, setScope] = useState<Scope>(seed.chatId ? "session" : seed.courseId ? "course" : "selected");
	const [courseId, setCourseId] = useState(seed.courseId ?? "");
	const [selected, setSelected] = useState<string[]>(seed.chatId ? [seed.chatId] : []);
	const [template, setTemplate] = useState<HandoutTemplate>("revision");
	const [density, setDensity] = useState("Structured Summary");
	const candidates = sessions.filter(s => !s.notesSource && (!courseId || s.courseId === courseId));
	const allowedIds = new Set(candidates.map(s => s.id));
	const selectedIds = selected.filter(id => allowedIds.has(id));
	const enabled = !busy && (scope === "session" ? !!seed.chatId : scope === "course" ? !!courseId && candidates.length > 0 : selectedIds.length > 0);
	return <div className="flex flex-col gap-4" data-testid="handout-form">
		<h2 className="text-lg font-semibold">Make handout</h2>
		<label className="flex flex-col gap-1 text-sm">Scope<select aria-label="Handout scope" value={scope} onChange={e => setScope(e.target.value as Scope)} disabled={busy} className={fieldClass}>
			<option value="session" disabled={!seed.chatId}>This session</option><option value="selected">Choose sessions</option><option value="course" disabled={!courses.length}>Entire subject (course)</option>
		</select></label>
		{scope !== "session" && <label className="flex flex-col gap-1 text-sm">Subject<select aria-label="Handout subject" value={courseId} disabled={busy} onChange={e => { setCourseId(e.target.value); setSelected([]); }} className={fieldClass}>
			<option value="">{scope === "course" ? "Choose a subject" : "All subjects"}</option>{courses.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
		</select></label>}
		{scope === "session" && <p className="text-sm text-muted-foreground">{sessions.find(s => s.id === seed.chatId)?.title ?? "Current session"}</p>}
		{scope === "selected" && <fieldset className="max-h-64 overflow-y-auto rounded-md border p-2" disabled={busy}><legend className="px-1 text-sm">Sessions ({selectedIds.length} selected)</legend>
			{candidates.map(s => <label key={s.id} className="flex cursor-pointer gap-2 rounded p-2 hover:bg-accent"><input type="checkbox" aria-label={s.title} checked={selectedIds.includes(s.id)} onChange={e => setSelected(prev => e.target.checked ? [...prev, s.id] : prev.filter(id => id !== s.id))} /><span className="min-w-0 text-sm"><span className="block">{s.title}</span><span className="block text-xs text-muted-foreground">{s.createdAt.slice(0, 10)} · {s.kind} · {s.coverage}</span></span></label>)}
			{!candidates.length && <p className="p-2 text-sm text-muted-foreground">No sessions in this scope.</p>}
		</fieldset>}
		{scope === "course" && <p className="text-sm text-muted-foreground">{candidates.length} original sessions. Generated handouts are excluded.</p>}
		<label className="flex flex-col gap-1 text-sm">Template<select aria-label="Handout template" value={template} disabled={busy} onChange={e => setTemplate(e.target.value as HandoutTemplate)} className={fieldClass}>{Object.entries(HANDOUT_TEMPLATES).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label>
		<label className="flex flex-col gap-1 text-sm">Density<select aria-label="Handout density" value={density} disabled={busy} onChange={e => setDensity(e.target.value)} className={fieldClass}>{["Cheat Sheet", "Structured Summary", "Exam Cram"].map(d => <option key={d}>{d}</option>)}</select></label>
		{failure && <p role="alert" className="text-sm text-destructive">{failure}</p>}
		<div className="flex justify-end gap-2"><button type="button" disabled={busy} className={buttonClass} onClick={onClose}>Cancel</button><button type="button" disabled={!enabled} className={`${buttonClass} bg-primary text-primary-foreground`} onClick={() => onGenerate({ template, density,
			...(scope === "course" ? { courseId } : { chatIds: scope === "session" ? [seed.chatId!] : selectedIds, ...((scope === "session" ? seed.courseId : courseId) ? { courseId: scope === "session" ? seed.courseId : courseId } : {}) }) })}>{busy ? "Generating…" : "Generate"}</button></div>
	</div>;
}

/** One listener in AppShell handles U5, U8, header, row-menu and library entry points. */
export function Handouts() {
	const courses = useCourses();
	const pathname = usePathname();
	const router = useRouter();
	const [seed, setSeed] = useState<Seed | null>(null);
	const [library, setLibrary] = useState(false);
	const [sessions, setSessions] = useState<HandoutSession[]>([]);
	const [loading, setLoading] = useState(false);
	const [busy, setBusy] = useState(false);
	const [failure, setFailure] = useState("");
	useEffect(() => {
		const open = (event: Event) => {
			const detail = (event as CustomEvent<Seed>).detail ?? {};
			const chatId = detail.chatId ?? (!detail.courseId && pathname?.startsWith("/chat/") && pathname !== "/chat/new" ? pathname.split("/")[2] : undefined);
			setLibrary(false); setFailure(""); setSeed({ chatId, courseId: detail.courseId ?? (chatId ? courses.membership[chatId] : courses.activeCourseId) ?? undefined });
		};
		const openLibrary = () => { setSeed(null); setFailure(""); setLibrary(true); };
		window.addEventListener("lh:handout-open", open);
		window.addEventListener("lh:handout-library", openLibrary);
		return () => { window.removeEventListener("lh:handout-open", open); window.removeEventListener("lh:handout-library", openLibrary); };
	}, [pathname, courses.membership, courses.activeCourseId]);
	useEffect(() => {
		if (!seed && !library) return;
		const controller = new AbortController();
		setLoading(true);
		void fetch("/api/handouts", { signal: controller.signal }).then(async res => {
			if (!res.ok) throw new Error("Could not load sessions.");
			const body = await res.json();
			if (!controller.signal.aborted) setSessions(body.sessions);
		}).catch(error => { if (!controller.signal.aborted) setFailure(error instanceof Error ? error.message : "Could not load sessions."); }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
		return () => controller.abort();
	}, [seed, library]);
	const close = () => { if (!busy) { setSeed(null); setLibrary(false); } };
	async function generate(input: Parameters<Parameters<typeof HandoutForm>[0]["onGenerate"]>[0]) {
		setBusy(true); setFailure("");
		try {
			const res = await fetch("/api/handouts", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) });
			const body = await res.json();
			if (!res.ok) throw new Error(body.error ?? "Could not generate handout.");
			setSeed(null); setLibrary(false); router.push(`/chat/${body.id}`);
		} catch (error) { setFailure(error instanceof Error ? error.message : "Could not generate handout."); } finally { setBusy(false); }
	}
	return <HostDialog open={seed !== null || library} onClose={() => { if (busy) return "blocked"; close(); return "closed"; }} aria-label={library ? "Notes & handouts" : "Make handout"}
		backdropProps={{ className: "fixed inset-0 z-50 flex items-center justify-center bg-background/75 p-4 backdrop-blur-md", "data-testid": "handout-backdrop" }}
		frame={<div className="max-h-[85dvh] w-[34rem] max-w-[calc(100vw-2rem)] overflow-y-auto rounded-xl border border-border bg-card p-6 shadow-2xl" />}>
		{library ? <div className="flex flex-col gap-3"><h2 className="text-lg font-semibold">Notes & handouts</h2><p className="text-sm text-muted-foreground">{courses.activeCourse?.name ?? "All subjects"}</p><button className={`${buttonClass} border`} onClick={() => { setLibrary(false); setSeed({ courseId: courses.activeCourseId ?? undefined }); }}>Make handout</button>
			{loading && <p>Loading…</p>}{failure && <p role="alert">{failure}</p>}
			{sessions.filter(s => s.kind === "notes" && (!courses.activeCourseId || s.courseId === courses.activeCourseId)).map(s => <a className="rounded border p-3 text-sm hover:bg-accent" key={s.id} href={`/chat/${s.id}`}>{s.title}<span className="mt-1 block text-xs text-muted-foreground">{s.createdAt.slice(0, 10)} · {s.notesSource ? HANDOUT_TEMPLATES[s.notesSource.template] : "Notes"}</span></a>)}
			{!loading && !sessions.some(s => s.kind === "notes" && (!courses.activeCourseId || s.courseId === courses.activeCourseId)) && <p className="text-sm text-muted-foreground">No notes or handouts yet.</p>}
			<button className={buttonClass} onClick={close}>Close</button></div>
		: seed && (loading ? <p>Loading sessions…</p> : <HandoutForm seed={seed} sessions={sessions} courses={courses.courses} busy={busy} failure={failure} onGenerate={input => void generate(input)} onClose={close} />)}
	</HostDialog>;
}
