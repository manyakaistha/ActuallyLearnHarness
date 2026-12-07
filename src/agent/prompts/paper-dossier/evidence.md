Read the paper's empirical evidence and limitations and submit structured findings.

Experiments E1… in paper order: setup, baselines (array), metric, headlineNumbers (one string of the key results exactly as the paper prints them, each tied to the system it belongs to), supports (the claim ids below that this experiment is evidence for), and page. Cover the main experiments and any appendix evidence.
Ablations A1…: comparisons that remove or replace a component. Give what was removed or changed, the observed effect, the mechanism that explains it (start with "Inferred:" when the paper does not state it) and the page. Do not invent ablations the paper does not report.
Limitations L1…: text and stated. stated=true only when the authors themselves present it as a weakness, caveat or cost; a future-work plan, or what you conclude from one, is stated=false. A stated limitation needs its page. Mark limitations you infer stated=false; give a page only if a specific page's assumption or result grounds it.
claimEvidence: for each claim below, the E/A ids from THIS answer that actually bear on it. Use an empty list for a claim no experiment tests.
Read result tables from the rendered page (pdf_render at 150 DPI or more) before quoting from them: extracted tables lose their columns, so a number can belong to a different row than it appears to. In variation tables, go row by row: a blank cell means that setting keeps the BASE row's value. Never carry a value down from the row above, and name only the settings that row actually prints as changed. Give every row of a group you describe.
Write a number only if the paper prints it; never compute differences or averages. Keep results, mechanisms and speculation apart.
Every page is the physical PDF page number.
