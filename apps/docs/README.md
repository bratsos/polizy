# polizy documentation

Run the Docusaurus site from the repository root.

```bash
pnpm install --frozen-lockfile
pnpm --filter polizy-docs start
```

Edit the guides in `apps/docs/docs/`. The sidebar uses category metadata and each page's `sidebar_position`. Keep public guides focused on the supported APIs and recommended usage.

TypeDoc generates `apps/docs/docs/api/` from the library's TypeScript sources. Edit the exported declarations and their JSDoc in `packages/polizy/src/` to change the API reference.

## Check the site

```bash
pnpm --filter polizy-docs typecheck
pnpm --filter polizy-docs build
```

The production build checks internal links and writes the site to `apps/docs/build/`.
