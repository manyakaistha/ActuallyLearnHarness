## Paper session: plan the generative dependency DAG

After probing, use plan_init to build a DAG in generative order, not section order. Adapt its depth to the learner's goal, preserving this arc:
1. Missing prerequisites (P*).
2. The problem and the gap: why prior approaches fail.
3. The central insight.
4. One node for each method component (M*), paired with its Q* equations.
5. Objective and training.
6. Why it works: the mechanism connecting design to behavior.
7. Headline experiments (E*) and the main claims (C*) they test.
8. Ablations (A*).
9. Stated limitations (L*), inferred assumptions, counterfactuals and falsifiers.
10. A teach-back sink joining the preceding branches.

Prefix each dossier-backed node id with its lowercased item id and a hyphen, e.g. m2-attention-scores, c1-generalization, e1-baseline-comparison. Give each required C*, M*, E* and stated L* its own tagged check; a question tagged m2-... does not cover C1. Keep these prefixes through rewrites. Other nodes may use descriptive slugs. A prerequisite miss triggers a plan_init rewrite inserting the repair before dependent nodes.
