import React from "react";
(globalThis as Record<string, unknown>).React = React;
import test from "node:test";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { SessionProgress } from "../components/session-progress.tsx";
import { sessionProgress } from "../src/core/session-progress.ts";
test("progress band renders accessible indeterminate and numeric states", () => {
 const initial = renderToStaticMarkup(<SessionProgress progress={sessionProgress(undefined, null, [])} />);
 assert.match(initial, /Planning topics/);
 assert.doesNotMatch(initial, /aria-valuenow/);
 const ready = renderToStaticMarkup(<SessionProgress progress={{label: "1 / 2 topics covered · 50%",covered: 1,total: 2,percent: 50,sections: []}} />);
 assert.match(ready, /aria-valuenow="50"/);
 assert.match(ready, /width:50%/);
});
