import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { it } from "node:test";

// Next only honours "use client" as the first statement. A misplaced directive
// typechecks and passes unit tests but fails `next build` (merged imports land above it).
it("every \"use client\" directive is the file's first statement", () => {
	const misplaced: string[] = [];
	const walk = (dir: string) => {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) walk(full);
			else if (/\.(tsx?|jsx?)$/.test(entry.name)) {
				const source = fs.readFileSync(full, "utf8");
				if (!/^\s*["']use client["'];?\s*$/m.test(source)) continue;
				const body = source.replace(/^\s*(\/\/[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*/, "");
				if (!/^["']use client["']/.test(body)) misplaced.push(path.relative(process.cwd(), full));
			}
		}
	};
	for (const root of ["app", "components"]) walk(path.resolve(root));
	assert.deepEqual(misplaced, []);
});
