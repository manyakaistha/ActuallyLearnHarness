import assert from "node:assert/strict";
import * as fs from "node:fs";
import { builtinModules } from "node:module";
import * as path from "node:path";
import { describe, it } from "node:test";
import ts from "typescript";

const NODE_BUILTINS = new Set(builtinModules.flatMap((name) => [name, `node:${name}`]));

function resolveRelativeTs(fromFile: string, specifier: string): string | null {
	if (!specifier.startsWith(".")) return null;
	const base = path.resolve(path.dirname(fromFile), specifier);
	for (const candidate of [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")]) {
		if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
	}
	return null;
}

function runtimeSpecifiers(filePath: string): string[] {
	const text = fs.readFileSync(filePath, "utf8");
	const source = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true);
	const specifiers: string[] = [];
	for (const stmt of source.statements) {
		if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
			const clause = stmt.importClause;
			if (clause?.isTypeOnly) continue;
			if (
				clause &&
				!clause.name &&
				clause.namedBindings &&
				ts.isNamedImports(clause.namedBindings) &&
				clause.namedBindings.elements.every((el) => el.isTypeOnly)
			) {
				continue;
			}
			specifiers.push(stmt.moduleSpecifier.text);
		} else if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
			if (stmt.isTypeOnly) continue;
			if (
				stmt.exportClause &&
				ts.isNamedExports(stmt.exportClause) &&
				stmt.exportClause.elements.every((el) => el.isTypeOnly)
			) {
				continue;
			}
			specifiers.push(stmt.moduleSpecifier.text);
		}
	}
	return specifiers;
}

describe("src/core/index.ts browser-safe barrel boundary", () => {
	it("never transitively imports Node built-in modules or coverage.ts at runtime", () => {
		const root = path.resolve("src/core/index.ts");
		const visited = new Set<string>();
		const queue = [root];
		const nodeImports: Array<{ file: string; specifier: string }> = [];

		while (queue.length > 0) {
			const current = queue.shift()!;
			if (visited.has(current)) continue;
			visited.add(current);
			for (const specifier of runtimeSpecifiers(current)) {
				if (specifier.startsWith("node:") || NODE_BUILTINS.has(specifier)) {
					nodeImports.push({ file: path.relative(process.cwd(), current), specifier });
					continue;
				}
				const target = resolveRelativeTs(current, specifier);
				if (target && !visited.has(target)) queue.push(target);
			}
		}

		assert.deepEqual(nodeImports, [], "browser-safe core barrel must not pull in Node built-ins");
		assert.equal(
			visited.has(path.resolve("src/core/coverage.ts")),
			false,
			"src/core/coverage.ts (uses node:crypto) must stay out of src/core/index.ts",
		);
	});
});
