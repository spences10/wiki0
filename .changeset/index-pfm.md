---
'@wiki0/core': minor
'@wiki0/cli': patch
'@wiki0/mcp': patch
---

Index included `.svx` and `.pfm` files as Penguin-Flavoured Markdown.
Use `pfm` globs in `wiki0.toml` to select Markdown files that use the
same syntax. Ordinary Markdown keeps its existing parser by default.
