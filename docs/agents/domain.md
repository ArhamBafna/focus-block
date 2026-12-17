# Domain Docs

How the engineering skills consume this repo's domain documentation when exploring the codebase, and which skills write it.

## Layout: single-context

This repo has one context. Domain language and decisions live at the root:

```
/
├── GLOSSARY.md              ← the project's vocabulary
├── docs/adr/                ← decisions, numbered 0001, 0002, …
│   ├── 0001-two-way-blocklist-sync.md
│   └── 0002-session-authority.md
├── apps/                    ← desktop app + Chrome extension
└── crates/                  ← Rust core, store, service
```

A `GLOSSARY-MAP.md` at the root would mean multiple contexts (one `GLOSSARY.md` + `docs/adr/` per context). There isn't one; don't create one unless the repo genuinely splits into separate contexts.

## Before exploring, read these

- **`GLOSSARY.md`** at the repo root: the canonical terms for this project.
- **`docs/adr/`**: ADRs touching the area you're about to work in. List the filenames and read the relevant ones.

If a file doesn't exist, **proceed silently**. Don't flag its absence and don't suggest creating it upfront.

## Who writes these files

- **`/domain-modeling`** is the active discipline: it challenges terms, updates `GLOSSARY.md` inline the moment a term is resolved, and offers an ADR only when a decision is hard to reverse, surprising without context, and the result of a real trade-off.
- **`/grill-with-docs`** runs `/grilling` + `/domain-modeling` together, so a design interview leaves the glossary and ADRs updated as it goes.
- Formats: the `domain-modeling` skill's `GLOSSARY-FORMAT.md` and `ADR-FORMAT.md`.

## Use the glossary's vocabulary

When output names a domain concept (an issue title, a refactor proposal, a hypothesis, a test name), use the term as defined in `GLOSSARY.md`. Don't drift to synonyms.

If the concept you need isn't in the glossary yet, that's a signal: either you're inventing language the project doesn't use (reconsider) or it's a real gap (note it for `/domain-modeling`).

## Flag ADR conflicts

If output contradicts an existing ADR, surface it explicitly rather than silently overriding:

> _Contradicts ADR-0001 (two-way blocklist sync), but worth reopening because…_
