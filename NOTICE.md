# Notice

This project is a dsh-go port of [agent-purge](https://github.com/ZiChuanLan/agent-purge)
(MIT License, Copyright (c) 2026 ZiChuanLan).

Parts ported or adapted from agent-purge:

- persona injection via `system-prompt/assemble` and the fallback hook
- `strict` / `replace` / `append` rewrite semantics and identity stripping
- provenance tracking to avoid stacking rewritten prompts
- state schema (`state.json`, `dshRuntime[profile].enabled`, `armed.dsh`)
- online persona import behavior, including the default source
  `ZiChuanLan/some-magic` and GitHub mirror rewriting
- DSH 0.3 `complete:true` persona preset shadow compatibility logic

The default persona source is [ZiChuanLan/some-magic](https://github.com/ZiChuanLan/some-magic).
Persona texts are not redistributed in this package; they are fetched at runtime
into `~/.agent-purge/personas/`.

Thanks to the agent-purge author and community.
