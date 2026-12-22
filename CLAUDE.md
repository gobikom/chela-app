# CLAUDE.md

The rules for coding agents in this repo live in `AGENTS.md`, so every agent reads the same copy:

@AGENTS.md

Short version: build UI only from the primitives in `ui/src/ui/` and the tokens in `DESIGN.md`; a missing
primitive is added to `ui/src/ui/` + the gallery + `DESIGN.md`, never hand-rolled in a component.
