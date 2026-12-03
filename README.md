# Saltcorn for Dopame OS

Local-first port of [Saltcorn](https://github.com/saltcorn/saltcorn) (`v1.7.0-beta.5`, commit `f083c44b37`, by Tom Nielsen, MIT License) — the open-source no-code database application builder — packaged for **Dopame OS** (`acdev 1.2.3`, Bun `1.4.5` + `bun:sqlite`, zero external DB/CDN dependencies, zero `.node`/`.so` native addons).

## Architecture & Dopame OS Adaptations

- **Zero-dependency embedded SQLite (`bun:sqlite`)**: Replaces native `better-sqlite3` and PostgreSQL with Bun's built-in SQLite driver, storing database and session state under `ACDE_APP_DATA` (`saltcorndb.sqlite`, `sessions.sqlite`) so all data persists cleanly across cold restarts.
- **Offline bundled runtime**: All 83 SQLite schema migrations, 36 i18n locale catalogs, built-in `base` & `sbadmin2` themes/plugins, FontAwesome, Nunito fonts, Bootstrap, CKEditor, Monaco Editor, and `saltcorn-builder` bundle are served locally with zero external CDN requests.
- **Non-Chromium (`libacde`) compatibility (`acde-shims.js`)**:
  - `Node.prototype.nodeType`/`nodeName` (DOMPurify), `Performance.prototype.measure`, and `MonacoEnvironment` main-thread worker guards.
  - Accessible in-page modal dialogs (`role="dialog"`, keyboard Escape, focus restoration) replacing every native `window.confirm()` and `window.prompt()` across Saltcorn.
  - Universal same-origin MPA soft-navigation & form-submission bridge (`scAcdeNavigate`) preserving HTTP session cookies and CSRF tokens across navigation, plus an in-app navigation bar (Back, Forward, Home, Tables, Views, Pages, Dopame Tools, and internal path opener) since Dopame windows have no browser address bar.

---

## Core Features Verification

All 4 core flows run cleanly out-of-the-box on a fresh Dopame OS instance (`http://acde.local`):

1. **First-run admin signup & login**: Launch Saltcorn -> enter email and password on **Create first user** -> **Create user** -> signed into Saltcorn admin studio (`HttpOnly`, `SameSite=Lax`, non-`Secure` HTTP session cookies).
2. **Create table & fields (persisted)**: Open **Tables** -> **Create table** (e.g. `Projects`) -> **Add field** (`Title` as `String`, `Score` as `Integer`) -> persists in `ACDE_APP_DATA/saltcorndb.sqlite` across cold restarts.
3. **Create List & Edit views**: Open **Views** -> **Create view** -> create a `List` view (`ProjectsList`) and an `Edit` form view (`ProjectsEdit`, destination `Back to referer`) for `Projects`.
4. **Combine views on a Page, enter & view data**: Open **Pages** -> **Create page** (`ProjectHub`) -> add `ProjectsList` and `ProjectsEdit` via the Page Builder (drag-and-drop OR **Accessible Page Composer**) -> **Save Page** -> open `/page/ProjectHub`, submit a record in the Edit form, and see it immediately rendered in the List view (and persisted across cold restarts).

---

## Dopame OS Bonus Capabilities

### 1. Pure Semantic-Tree Operation (`+10` — 总管能操作)
Saltcorn's upstream Craft.js Page Builder relies heavily on drag-and-drop coordinates. This port adds an **Accessible Page Composer** (`packages/saltcorn-builder/src/components/AccessibleComposer.js`) directly inside the builder alongside drag-and-drop:
- **Select View** dropdown + **Insert View into Page** button
- **Insert Text**, **Insert Field**, and **Insert Save Button** controls (context-aware for Page / Edit / Show modes)
- **Canvas Blocks Outline** with per-block **Select**, **Move up**, **Move down**, and **Remove** buttons (explicit `aria-label`s)
- Explicit **Save Page** / **Next** controls and `role="status"` live regions for every mutation
- Full ARIA labeling across builder toolbars, table headers, delete buttons, and in-page modals

### 2. Supervisor Callable Actions (`+15` — 总管能调用)
Declared in `acde.config.jsonc` (`actions[]` with `inputSchema`, `outputSchema`, `annotations`) and registered via runtime-computed dynamic `import("acde:actions")` in `packages/server/public/acde-actions.js` (also exposed at `window.__saltcornAcdeActions`):

| Action | Risk | Summary |
| --- | --- | --- |
| `create_table_with_fields` | `risky` | Create a table (or reuse existing) and add validated typed fields |
| `create_table_views` | `risky` | Generate configured `List` and/or `Edit` views for a table |
| `compose_page_with_views` | `risky` | Create or update a page embedding an ordered list of views + heading |
| `insert_table_record` | `risky` | Validate and insert a row via `tryInsertRow`, returning the saved record |
| `query_table_records` | `readOnly` | Read rows & schema of a table, or list all tables, views, and pages |

### 3. Four New Local-First Studio Tools (`+20` — `/acde-tools`)
Accessible from the sidebar (**Dopame Tools**) and in-app navigation bar (all non-overlapping with upstream Saltcorn):

1. **Orphaned & Broken Entities Health Audit**: Scans all tables, views, pages, and navigation to detect orphaned views, orphaned pages, unviewed tables, and broken view/field references, producing a live `0–100` health score.
2. **Field-Deletion Impact Analyzer**: Inspects non-null data rows, affected views, affected pages, foreign keys, calculated formulas, and triggers before dropping a field — available both in `/acde-tools` and **inline inside the field-delete confirmation modal**.
3. **Constraint-Aware Sample Data Generator**: Previews and inserts realistic test rows honoring field types, required/unique flags, dropdown options, numeric ranges, and foreign keys — with fingerprint-verified **Undo Last Batch** so real user rows can never be accidentally removed.
4. **Table Data Quality & Schema Profiler**: Computes column completeness %, distinct/duplicate counts, numeric/date/string ranges, top-5 value frequencies, and automated schema advisories.

---

## Development, Build & Verification

```bash
# 1. Install workspace dependencies
bun install

# 2. Build TypeScript references, bundled migrations/locales, and sync static assets
bun scripts/prepare.mjs

# 3. Validate Dopame OS Linux target & build .acde bundle
acdev check --platform linux
acdev build

# 4. Run end-to-end automated tests (Core Features 1-4 + Accessible Composer + 5 Actions + 4 Tools)
acdev test
```

---

## AI Tools Disclosure

- **Tools used**: Antigravity (Google Gemini) + Codex CLI (`gpt-6.2-astra`) + official `acdev` skill.
- **Scope**: Upstream repository audit, `bun:sqlite` & offline plugin/migration bundling, `libacde` compatibility shims (including pure-JS `jimp` image resizing and same-origin Monaco worker guards), Accessible Page Composer (`+10`), supervisor actions (`+15`), 4 Dopame Studio tools (`+20`), and E2E test authoring; verified locally, on real Ubuntu 24.04 Linux, and via `ubuntu-24.04` GitHub Actions CI.

## License

Upstream MIT License by Tom Nielsen preserved intact in [LICENSE](./LICENSE). All Dopame OS port modifications are released under the MIT License.
