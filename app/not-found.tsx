import Link from "next/link";

export default function NotFound() {
	return (
		<main className="mx-auto flex max-w-xl flex-col gap-4 px-6 py-16">
			<h1 className="text-2xl font-semibold">Page not found</h1>
			<p className="text-muted-foreground">This page or session may have been removed.</p>
			<Link href="/" className="text-primary underline">Return home</Link>
		</main>
	);
}
