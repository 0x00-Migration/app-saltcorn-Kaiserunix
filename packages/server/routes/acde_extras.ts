/**
 * Dopame OS Studio Tools (+20 bonus features) & Supervisor Callable Actions (+15)
 *
 * New Features (all non-overlapping with upstream Saltcorn):
 * 1. Field-Deletion Impact Analyzer (/acde-tools/field-impact & /acde-api/tools/field-impact*)
 * 2. Orphaned & Broken Entities Health Audit (/acde-tools/health-audit & /acde-api/tools/health-audit)
 * 3. Constraint-Aware Sample Data Generator (/acde-tools/sample-data & /acde-api/tools/generate-sample-data)
 * 4. Table Data Quality & Schema Profiler (/acde-tools/data-profiler & /acde-api/tools/table-profile/:tableId)
 *
 * Supervisor Callable Actions API (/acde-api/actions/*):
 * - create_table_with_fields
 * - create_table_views
 * - compose_page_with_views
 * - insert_table_record
 * - query_table_records
 */

import Router from "express-promise-router";
import Table from "@saltcorn/data/models/table";
import Field from "@saltcorn/data/models/field";
import View from "@saltcorn/data/models/view";
import Page from "@saltcorn/data/models/page";
import Trigger from "@saltcorn/data/models/trigger";
import { getState } from "@saltcorn/data/db/state";
import { initial_config_all_fields } from "@saltcorn/data/plugin-helper";
import { freeVariables } from "@saltcorn/data/models/expression";
import { isAdmin, error_catcher } from "./utils.js";
import type { Req, Res } from "@saltcorn/types/base_types";

const router = Router();
export default router;

const escHtml = (s: unknown): string =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

const safeJsonForScript = (obj: unknown): string =>
  JSON.stringify(obj)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");

const isAdminJson = (req: Req, res: Res, next: any) => {
  if (!req.user) {
    res.status(401).json({ code: "unauthorized", error: "Authentication required" });
    return;
  }
  if (req.user.role_id !== 1) {
    res.status(403).json({ code: "forbidden", error: "Admin privileges required" });
    return;
  }
  next();
};

type SampleBatchRecord = {
  tableId: number;
  fieldNames: string[];
  entries: Array<{ id: any; fingerprint: string }>;
};
const sampleBatches = new Map<string, SampleBatchRecord>();
const MAX_SAMPLE_BATCHES = 50;

function rowFingerprint(row: Record<string, any> | null | undefined, fieldNames: string[]): string {
  if (!row) return "";
  const norm: Record<string, any> = {};
  for (const fn of fieldNames) {
    const v = row[fn];
    norm[fn] = v instanceof Date ? v.toISOString() : v ?? null;
  }
  return JSON.stringify(norm);
}

function collectLayoutViewRefs(node: any, out: Set<string>) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) collectLayoutViewRefs(item, out);
    return;
  }
  if (node.type === "view" && typeof node.view === "string" && node.view) {
    const clean = node.view.includes(":")
      ? node.view.split(":")[1]?.replace(/^\./, "") || node.view.split(":")[0]
      : node.view.split(".")[0];
    if (clean) out.add(clean);
  }
  if (node.type === "view_link" && typeof node.view === "string" && node.view) {
    const clean = node.view.includes(":")
      ? node.view.split(":")[1] || node.view.split(":")[0]
      : node.view;
    if (clean) out.add(clean);
  }
  if (node.type === "link" && typeof node.url === "string") {
    const vm = node.url.match(/^\/view\/([^/?#]+)/);
    if (vm) out.add(decodeURIComponent(vm[1]));
  }
  for (const k of ["above", "besides", "contents", "tabs"]) {
    if (node[k]) collectLayoutViewRefs(node[k], out);
  }
}

function collectLayoutPageRefs(node: any, out: Set<string>) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) collectLayoutPageRefs(item, out);
    return;
  }
  if (node.type === "page" && typeof node.page === "string" && node.page) {
    out.add(node.page);
  }
  if (node.type === "link" && typeof node.url === "string") {
    const pm = node.url.match(/^\/page\/([^/?#]+)/);
    if (pm) out.add(decodeURIComponent(pm[1]));
  }
  for (const k of ["above", "besides", "contents", "tabs"]) {
    if (node[k]) collectLayoutPageRefs(node[k], out);
  }
}

function collectLayoutFieldRefs(node: any, out: Set<string>) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) collectLayoutFieldRefs(item, out);
    return;
  }
  if (node.type === "field" && typeof node.field_name === "string" && node.field_name) {
    out.add(node.field_name);
  }
  if (typeof node.join_field === "string" && node.join_field) {
    out.add(node.join_field.split(".")[0]);
  }
  if (typeof node.labelFor === "string" && node.labelFor) {
    out.add(node.labelFor);
  }
  for (const k of ["above", "besides", "contents", "tabs"]) {
    if (node[k]) collectLayoutFieldRefs(node[k], out);
  }
}

function viewReferencesField(view: any, fieldName: string): string[] {
  const reasons: string[] = [];
  const cfg = view.configuration || {};
  const cols = Array.isArray(cfg.columns) ? cfg.columns : [];
  for (const col of cols) {
    if (col?.field_name === fieldName) {
      reasons.push(`column (${col.type || "Field"})`);
    } else if (
      typeof col?.join_field === "string" &&
      col.join_field.split(".")[0] === fieldName
    ) {
      reasons.push(`join column (${col.join_field})`);
    } else if (
      typeof col?.formula === "string" &&
      col.formula.includes(fieldName)
    ) {
      reasons.push("column formula");
    }
  }
  if (cfg.layout) {
    const layoutFields = new Set<string>();
    collectLayoutFieldRefs(cfg.layout, layoutFields);
    if (layoutFields.has(fieldName)) {
      reasons.push("layout block");
    }
  }
  if (cfg.default_order_field === fieldName) {
    reasons.push("default sort order");
  }
  return Array.from(new Set(reasons));
}

async function computeFieldImpact(table: any, field: any) {
  const allViews = (await View.find({})) || [];
  const allPages = (await Page.find({})) || [];
  const allTables = (await Table.find({})) || [];
  const allTriggers = (await Trigger.find({})) || [];

  const affectedViews: { id: number; name: string; template: string; reasons: string[] }[] = [];
  const affectedViewNames = new Set<string>();

  for (const v of allViews) {
    if (v.table_id === table.id) {
      const reasons = viewReferencesField(v, field.name);
      if (reasons.length > 0) {
        affectedViews.push({
          id: v.id!,
          name: v.name,
          template: v.viewtemplate,
          reasons,
        });
        affectedViewNames.add(v.name);
      }
    }
  }

  const affectedPages: { id: number; name: string; viaViews: string[] }[] = [];
  for (const p of allPages) {
    const refs = new Set<string>();
    collectLayoutViewRefs(p.layout, refs);
    const viaViews = Array.from(refs).filter((vn) => affectedViewNames.has(vn));
    if (viaViews.length > 0) {
      affectedPages.push({ id: p.id!, name: p.name, viaViews });
    }
  }

  const affectedForeignKeys: { tableName: string; fieldName: string; reason: string }[] = [];
  const affectedFormulas: { tableName: string; fieldName: string; expression: string }[] = [];

  for (const t of allTables) {
    const tFields = t.getFields ? t.getFields() : t.fields || [];
    for (const f of tFields) {
      if (
        f.reftable_name === table.name &&
        f.attributes?.summary_field === field.name
      ) {
        affectedForeignKeys.push({
          tableName: t.name,
          fieldName: f.name,
          reason: `Summary field for Key to ${table.name}`,
        });
      }
      if (t.id === table.id && f.calculated && f.expression && f.id !== field.id) {
        try {
          const vars = freeVariables(f.expression);
          if (vars.has(field.name)) {
            affectedFormulas.push({
              tableName: t.name,
              fieldName: f.name,
              expression: f.expression,
            });
          }
        } catch (_e) {
          if (String(f.expression).includes(field.name)) {
            affectedFormulas.push({
              tableName: t.name,
              fieldName: f.name,
              expression: f.expression,
            });
          }
        }
      }
    }
  }

  const affectedTriggers: { id: number; name: string; when: string }[] = [];
  for (const tr of allTriggers) {
    if (tr.table_id === table.id) {
      const cfgStr = JSON.stringify(tr.configuration || {});
      if (cfgStr.includes(field.name)) {
        affectedTriggers.push({
          id: tr.id!,
          name: tr.name || `Trigger #${tr.id}`,
          when: tr.when_trigger,
        });
      }
    }
  }

  let totalRows = 0;
  let nonNullRows = 0;
  try {
    const rows = await table.getRows({}, { limit: 5000 });
    totalRows = rows.length;
    for (const r of rows) {
      const val = r[field.name];
      if (val !== null && val !== undefined && val !== "") {
        nonNullRows++;
      }
    }
  } catch (_e) {
    // ignore if table has no backing rows yet
  }

  const structuralDeps =
    affectedViews.length +
    affectedPages.length +
    affectedForeignKeys.length +
    affectedFormulas.length +
    affectedTriggers.length;

  const riskLevel =
    structuralDeps > 0
      ? "high"
      : nonNullRows > 0
        ? "medium"
        : "safe";

  return {
    ok: true,
    tableId: table.id,
    tableName: table.name,
    fieldId: field.id,
    fieldName: field.name,
    fieldLabel: field.label || field.name,
    fieldType: typeof field.type === "string" ? field.type : field.type?.name || "Unknown",
    totalRows,
    nonNullRows,
    riskLevel,
    affectedViews,
    affectedPages,
    affectedForeignKeys,
    affectedFormulas,
    affectedTriggers,
  };
}

async function computeHealthAudit() {
  const allTables = (await Table.find({})) || [];
  const allViews = (await View.find({})) || [];
  const allPages = (await Page.find({})) || [];
  const state = getState();
  const menuItems = (state?.getConfig("menu_items", []) as any[]) || [];
  const homePageByRole = (state?.getConfig("home_page_by_role", {}) as Record<string, string>) || {};

  const tableById = new Map<number, any>();
  const tableFieldSets = new Map<number, Set<string>>();
  for (const t of allTables) {
    if (t.id) {
      tableById.set(t.id, t);
      const flds = t.getFields ? t.getFields() : t.fields || [];
      tableFieldSets.set(
        t.id,
        new Set(flds.map((f: any) => f.name))
      );
    }
  }

  const viewByName = new Map<string, any>();
  for (const v of allViews) viewByName.set(v.name, v);

  const referencedViews = new Set<string>();
  const referencedPages = new Set<string>();
  const tablesWithViews = new Set<number>();

  // Menu references
  const walkMenu = (items: any[]) => {
    for (const item of items || []) {
      if (item.type === "View" && item.viewname) referencedViews.add(item.viewname);
      if (item.type === "Page" && item.pagename) referencedPages.add(item.pagename);
      if (item.type === "Link" && typeof item.url === "string") {
        const vm = item.url.match(/^\/view\/([^/?#]+)/);
        if (vm) referencedViews.add(decodeURIComponent(vm[1]));
        const pm = item.url.match(/^\/page\/([^/?#]+)/);
        if (pm) referencedPages.add(decodeURIComponent(pm[1]));
      }
      if (Array.isArray(item.subitems)) walkMenu(item.subitems);
    }
  };
  walkMenu(menuItems);

  // Home page references
  for (const pageName of Object.values(homePageByRole)) {
    if (pageName) referencedPages.add(pageName);
  }
  for (const roleKey of ["public_home", "user_home", "staff_home", "admin_home"]) {
    const val = state?.getConfig(roleKey, "");
    if (typeof val === "string" && val) referencedPages.add(val);
  }

  const brokenReferences: {
    entityType: string;
    entityName: string;
    issue: string;
    fixUrl: string;
  }[] = [];

  // Page layout references
  for (const p of allPages) {
    const vRefs = new Set<string>();
    const pRefs = new Set<string>();
    collectLayoutViewRefs(p.layout, vRefs);
    collectLayoutPageRefs(p.layout, pRefs);
    for (const vn of vRefs) {
      referencedViews.add(vn);
      if (!viewByName.has(vn)) {
        brokenReferences.push({
          entityType: "Page",
          entityName: p.name,
          issue: `Embeds missing view "${vn}"`,
          fixUrl: `/pageedit/edit/${encodeURIComponent(p.name)}`,
        });
      }
    }
    for (const pn of pRefs) {
      if (pn !== p.name) referencedPages.add(pn);
    }
  }

  // View cross-references & missing field checks
  for (const v of allViews) {
    if (v.table_id) tablesWithViews.add(v.table_id);
    const cfg = v.configuration || {};
    if (cfg.view_to_create && typeof cfg.view_to_create === "string") {
      referencedViews.add(cfg.view_to_create);
    }
    if (cfg.view_when_done && typeof cfg.view_when_done === "string") {
      if (viewByName.has(cfg.view_when_done)) referencedViews.add(cfg.view_when_done);
    }
    if (cfg.layout) {
      const vRefs = new Set<string>();
      const pRefs = new Set<string>();
      collectLayoutViewRefs(cfg.layout, vRefs);
      collectLayoutPageRefs(cfg.layout, pRefs);
      for (const vn of vRefs) if (vn !== v.name) referencedViews.add(vn);
      for (const pn of pRefs) referencedPages.add(pn);
    }
    const cols = Array.isArray(cfg.columns) ? cfg.columns : [];
    for (const col of cols) {
      if (col?.type === "ViewLink" && typeof col.view === "string") {
        const clean = col.view.includes(":")
          ? col.view.split(":")[1] || col.view.split(":")[0]
          : col.view;
        if (clean && clean !== v.name) referencedViews.add(clean);
      }
      if (
        v.table_id &&
        col?.type === "Field" &&
        col.field_name &&
        tableFieldSets.has(v.table_id) &&
        !tableFieldSets.get(v.table_id)!.has(col.field_name)
      ) {
        brokenReferences.push({
          entityType: "View",
          entityName: v.name,
          issue: `References missing field "${col.field_name}"`,
          fixUrl: `/viewedit/config/${encodeURIComponent(v.name)}`,
        });
      }
    }
  }

  const orphanedViews = allViews
    .filter((v: any) => !referencedViews.has(v.name))
    .map((v: any) => ({
      id: v.id,
      name: v.name,
      template: v.viewtemplate,
      tableName: v.table_id ? tableById.get(v.table_id)?.name || "" : "",
      url: `/view/${encodeURIComponent(v.name)}`,
      configUrl: `/viewedit/config/${encodeURIComponent(v.name)}`,
    }));

  const orphanedPages = allPages
    .filter((p: any) => !referencedPages.has(p.name))
    .map((p: any) => ({
      id: p.id,
      name: p.name,
      title: p.title || p.name,
      url: `/page/${encodeURIComponent(p.name)}`,
      editUrl: `/pageedit/edit/${encodeURIComponent(p.name)}`,
    }));

  const unviewedTables = [];
  for (const t of allTables) {
    if (t.name === "users") continue;
    if (!tablesWithViews.has(t.id!)) {
      let rowCount = 0;
      try {
        rowCount = await t.countRows({});
      } catch (_e) {}
      unviewedTables.push({
        id: t.id,
        name: t.name,
        fieldCount: (t.getFields ? t.getFields() : t.fields || []).length,
        rowCount,
        url: `/table/${t.id}`,
      });
    }
  }

  const totalEntities = Math.max(1, allTables.length + allViews.length + allPages.length);
  const issuePenalty =
    brokenReferences.length * 20 +
    orphanedViews.length * 8 +
    orphanedPages.length * 5 +
    unviewedTables.length * 5;
  const healthScore = Math.max(0, Math.min(100, 100 - issuePenalty));

  return {
    ok: true,
    summary: {
      tables: allTables.length,
      views: allViews.length,
      pages: allPages.length,
      totalEntities,
      orphanedViewsCount: orphanedViews.length,
      orphanedPagesCount: orphanedPages.length,
      unviewedTablesCount: unviewedTables.length,
      brokenReferencesCount: brokenReferences.length,
      healthScore,
    },
    orphanedViews,
    orphanedPages,
    unviewedTables,
    brokenReferences,
  };
}

function generateFieldSampleValue(
  field: any,
  index: number,
  seed: number,
  fkPool: Record<string, any[]>
): any {
  const typeName =
    typeof field.type === "string" ? field.type : field.type?.name || "String";
  const attrs = field.attributes || {};
  const fname = String(field.name || "").toLowerCase();
  const n = seed + index + 1;

  // Respect explicit enum options first
  if (typeof attrs.options === "string" && attrs.options.trim()) {
    const opts = attrs.options
      .split(",")
      .map((s: string) => s.trim())
      .filter(Boolean);
    if (opts.length > 0) {
      return opts[index % opts.length];
    }
  }

  if (field.is_fkey || typeName === "Key") {
    const pool = fkPool[field.reftable_name || ""] || [];
    if (pool.length > 0) return pool[index % pool.length];
    return null;
  }

  if (typeName === "Integer") {
    const min = typeof attrs.min === "number" ? attrs.min : 1;
    const max = typeof attrs.max === "number" ? attrs.max : Math.max(min + 100, 100);
    const span = Math.max(1, max - min + 1);
    return min + ((n * 7 + index * 3) % span);
  }

  if (typeName === "Float") {
    const min = typeof attrs.min === "number" ? attrs.min : 1;
    const max = typeof attrs.max === "number" ? attrs.max : Math.max(min + 100, 100);
    const ratio = ((n * 13 + index * 17) % 100) / 100;
    return Math.round((min + ratio * (max - min)) * 100) / 100;
  }

  if (typeName === "Bool") {
    return index % 2 === 0;
  }

  if (typeName === "Date") {
    const base = new Date(Date.UTC(2026, 0, 1 + (n % 300)));
    return base.toISOString();
  }

  if (typeName === "Color") {
    const palette = ["#2563eb", "#16a34a", "#d97706", "#dc2626", "#7c3aed", "#0891b2"];
    return palette[index % palette.length];
  }

  // String / HTML / JSON / default with realistic field-name heuristics
  let value: string;
  if (fname.includes("email")) {
    value = `sample.user${n}@example.com`;
  } else if (fname.includes("status") || fname.includes("state")) {
    const statuses = ["Open", "In Progress", "Review", "Done"];
    value = field.is_unique ? `${statuses[index % statuses.length]}-${n}` : statuses[index % statuses.length];
  } else if (fname.includes("priority") || fname.includes("level")) {
    const levels = ["Low", "Medium", "High", "Critical"];
    value = field.is_unique ? `${levels[index % levels.length]}-${n}` : levels[index % levels.length];
  } else if (fname.includes("category") || fname.includes("tag") || fname.includes("dept")) {
    const cats = ["Engineering", "Design", "Operations", "Support"];
    value = field.is_unique ? `${cats[index % cats.length]}-${n}` : cats[index % cats.length];
  } else if (fname.includes("name") || fname.includes("title")) {
    value = `Sample ${field.label || field.name} #${n}`;
  } else if (fname.includes("desc") || fname.includes("note") || fname.includes("body")) {
    value = `Constraint-validated test note #${n} generated for layout preview.`;
  } else {
    value = `${field.label || field.name} ${n}`;
  }

  if (typeof attrs.max_length === "number" && attrs.max_length > 0) {
    value = value.slice(0, attrs.max_length);
  }
  return value;
}

async function computeTableProfile(table: any) {
  const fields = (table.getFields ? table.getFields() : table.fields || []) as any[];
  const rows = await table.getRows({}, { limit: 5000 });
  const totalRows = rows.length;

  const columns = fields.map((f) => {
    const typeName =
      typeof f.type === "string" ? f.type : f.type?.name || "Unknown";
    let nonNullCount = 0;
    let nullCount = 0;
    const freq = new Map<string, number>();
    const numericVals: number[] = [];
    const stringLens: number[] = [];
    const dateVals: number[] = [];

    for (const r of rows) {
      const v = r[f.name];
      if (v === null || v === undefined || v === "") {
        nullCount++;
        continue;
      }
      nonNullCount++;
      const key = typeof v === "object" ? JSON.stringify(v) : String(v);
      freq.set(key, (freq.get(key) || 0) + 1);

      if (typeName === "Integer" || typeName === "Float") {
        const num = Number(v);
        if (!Number.isNaN(num)) numericVals.push(num);
      } else if (typeName === "Date") {
        const ts = new Date(v).getTime();
        if (!Number.isNaN(ts)) dateVals.push(ts);
      } else if (typeof v === "string") {
        stringLens.push(v.length);
      }
    }

    const distinctCount = freq.size;
    const duplicateCount = Math.max(0, nonNullCount - distinctCount);
    const completenessPct =
      totalRows === 0 ? 100 : Math.round((nonNullCount / totalRows) * 1000) / 10;

    const topValues = Array.from(freq.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([value, count]) => ({
        value: value.length > 48 ? value.slice(0, 48) + "…" : value,
        count,
        pct: nonNullCount > 0 ? Math.round((count / nonNullCount) * 1000) / 10 : 0,
      }));

    let statsSummary = "—";
    let minVal: any = null;
    let maxVal: any = null;
    let avgVal: any = null;

    if (numericVals.length > 0) {
      minVal = Math.min(...numericVals);
      maxVal = Math.max(...numericVals);
      avgVal =
        Math.round(
          (numericVals.reduce((a, b) => a + b, 0) / numericVals.length) * 100
        ) / 100;
      statsSummary = `min ${minVal}, avg ${avgVal}, max ${maxVal}`;
    } else if (dateVals.length > 0) {
      minVal = new Date(Math.min(...dateVals)).toISOString().slice(0, 10);
      maxVal = new Date(Math.max(...dateVals)).toISOString().slice(0, 10);
      statsSummary = `${minVal} → ${maxVal}`;
    } else if (stringLens.length > 0) {
      minVal = Math.min(...stringLens);
      maxVal = Math.max(...stringLens);
      statsSummary = `len ${minVal}–${maxVal} chars`;
    }

    const advisories: string[] = [];
    if (totalRows === 0) {
      advisories.push("Empty table");
    } else {
      if (completenessPct < 70) advisories.push("High null rate (>30%)");
      if (nonNullCount >= 3 && distinctCount === 1)
        advisories.push("Constant value");
      if (!f.primary_key && !f.is_unique && nonNullCount >= 3 && duplicateCount === 0)
        advisories.push("Unique candidate");
      if (duplicateCount > 0 && f.is_unique)
        advisories.push("Duplicate values detected");
    }

    return {
      id: f.id,
      name: f.name,
      label: f.label || f.name,
      type: typeName,
      required: !!f.required,
      isUnique: !!f.is_unique,
      nonNullCount,
      nullCount,
      completenessPct,
      distinctCount,
      duplicateCount,
      minVal,
      maxVal,
      avgVal,
      statsSummary,
      topValues,
      advisories,
    };
  });

  const avgCompleteness =
    columns.length > 0
      ? Math.round(
          (columns.reduce((acc, c) => acc + c.completenessPct, 0) / columns.length) * 10
        ) / 10
      : 100;

  return {
    ok: true,
    tableId: table.id,
    tableName: table.name,
    totalRows,
    columnCount: columns.length,
    avgCompleteness,
    columns,
  };
}

// ============================================================================
// JSON API: 4 New Features (/acde-api/tools/*)
// ============================================================================

router.get(
  "/acde-api/tools/field-impact-by-id/:fieldId",
  isAdminJson,
  error_catcher(async (req: Req, res: Res) => {
    const fieldId = Number(req.params.fieldId);
    if (!Number.isFinite(fieldId)) {
      res.status(400).json({ error: "Invalid fieldId" });
      return;
    }
    const field = await Field.findOne({ id: fieldId });
    if (!field) {
      res.status(404).json({ error: "Field not found" });
      return;
    }
    const table = Table.findOne({ id: field.table_id });
    if (!table) {
      res.status(404).json({ error: "Table not found" });
      return;
    }
    res.json(await computeFieldImpact(table, field));
  })
);

router.get(
  "/acde-api/tools/field-impact/:tableId/:fieldId",
  isAdminJson,
  error_catcher(async (req: Req, res: Res) => {
    const tableId = Number(req.params.tableId);
    const fieldId = Number(req.params.fieldId);
    const table = Table.findOne({ id: tableId });
    if (!table) {
      res.status(404).json({ error: "Table not found" });
      return;
    }
    const fields = table.getFields ? table.getFields() : [];
    const field = fields.find(
      (f: any) => f.id === fieldId || f.name === req.params.fieldId
    );
    if (!field) {
      res.status(404).json({ error: "Field not found" });
      return;
    }
    res.json(await computeFieldImpact(table, field));
  })
);

router.get(
  "/acde-api/tools/health-audit",
  isAdminJson,
  error_catcher(async (_req: Req, res: Res) => {
    res.json(await computeHealthAudit());
  })
);

router.post(
  "/acde-api/tools/generate-sample-data",
  isAdminJson,
  error_catcher(async (req: Req, res: Res) => {
    const { tableId, tableName, count: rawCount, dryRun, seed: rawSeed } =
      req.body || {};
    const table = tableId
      ? Table.findOne({ id: Number(tableId) })
      : tableName
        ? Table.findOne({ name: String(tableName) })
        : null;
    if (!table) {
      res.status(404).json({ error: "Table not found" });
      return;
    }
    if (table.name === "users") {
      res.status(400).json({ error: "Cannot generate synthetic rows for system users table" });
      return;
    }
    const count = Math.max(1, Math.min(50, Number(rawCount) || 5));
    const seed = Number.isFinite(Number(rawSeed))
      ? Number(rawSeed)
      : Math.floor(Date.now() / 1000) % 10000;

    const editableFields = (table.getFields ? table.getFields() : []).filter(
      (f: any) => !f.primary_key && !f.calculated && f.type !== "File"
    );

    // Preload FK pools
    const fkPool: Record<string, any[]> = {};
    for (const f of editableFields) {
      if (f.is_fkey && f.reftable_name && !fkPool[f.reftable_name]) {
        const refTable = Table.findOne({ name: f.reftable_name });
        if (refTable) {
          const refRows = await refTable.getRows({}, { limit: 50 });
          const pk = refTable.pk_name || "id";
          fkPool[f.reftable_name] = refRows.map((r: any) => r[pk]).filter((v: any) => v != null);
        } else {
          fkPool[f.reftable_name] = [];
        }
      }
    }

    const generatedRows: Record<string, any>[] = [];
    for (let i = 0; i < count; i++) {
      const row: Record<string, any> = {};
      for (const f of editableFields) {
        row[f.name] = generateFieldSampleValue(f, i, seed, fkPool);
      }
      generatedRows.push(row);
    }

    if (dryRun) {
      res.json({
        ok: true,
        dryRun: true,
        tableId: table.id,
        tableName: table.name,
        count: generatedRows.length,
        rows: generatedRows,
      });
      return;
    }

    const pk = table.pk_name || "id";
    // Include ALL stored non-calculated fields (including File references) in the undo fingerprint
    // so attaching a file or editing any column on a generated row prevents accidental deletion.
    const fieldNames = (table.getFields ? table.getFields() : [])
      .filter((f: any) => !f.primary_key && !f.calculated)
      .map((f: any) => f.name);
    const insertedIds: any[] = [];
    const batchEntries: Array<{ id: any; fingerprint: string }> = [];
    const errors: string[] = [];
    for (const row of generatedRows) {
      const insRes = await table.tryInsertRow(row, req.user);
      if ("error" in insRes) {
        errors.push(String(insRes.error));
      } else {
        const id = insRes.success;
        if (id !== undefined && id !== null) {
          insertedIds.push(id);
          const stored = await table.getRow({ [pk]: id });
          batchEntries.push({
            id,
            fingerprint: rowFingerprint(stored || row, fieldNames),
          });
        }
      }
    }

    let batchId: string | null = null;
    if (batchEntries.length > 0 && table.id != null) {
      batchId = `batch_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      if (sampleBatches.size >= MAX_SAMPLE_BATCHES) {
        const oldestKey = sampleBatches.keys().next().value;
        if (oldestKey) sampleBatches.delete(oldestKey);
      }
      sampleBatches.set(batchId, {
        tableId: table.id,
        fieldNames,
        entries: batchEntries,
      });
    }

    res.json({
      ok: true,
      dryRun: false,
      tableId: table.id,
      tableName: table.name,
      batchId,
      insertedCount: insertedIds.length,
      insertedIds,
      errors,
      rows: generatedRows,
    });
  })
);

router.post(
  "/acde-api/tools/delete-sample-batch",
  isAdminJson,
  error_catcher(async (req: Req, res: Res) => {
    const { tableId, tableName, batchId } = req.body || {};
    const table = tableId
      ? Table.findOne({ id: Number(tableId) })
      : tableName
        ? Table.findOne({ name: String(tableName) })
        : null;
    if (!table) {
      res.status(404).json({ error: "Table not found" });
      return;
    }
    const pk = table.pk_name || "id";

    if (typeof batchId !== "string" || !batchId.trim()) {
      res.status(400).json({
        code: "invalid_batch",
        error: "A server-issued batchId is required to undo generated sample rows",
      });
      return;
    }

    const batch = sampleBatches.get(batchId.trim());
    if (!batch || batch.tableId !== table.id) {
      res.status(404).json({
        code: "not_found",
        error: "Sample batch not found or already undone",
      });
      return;
    }

    // Refuse undo if table columns changed after sample generation (e.g. a new File or stored column was added)
    const currentFieldNames = (table.getFields ? table.getFields() : [])
      .filter((f: any) => !f.primary_key && !f.calculated)
      .map((f: any) => f.name);
    if (
      currentFieldNames.length !== batch.fieldNames.length ||
      currentFieldNames.some((name: string, idx: number) => name !== batch.fieldNames[idx])
    ) {
      sampleBatches.delete(batchId.trim());
      res.status(409).json({
        code: "schema_changed",
        error: "Table schema changed after sample generation; undo skipped to protect edited rows",
      });
      return;
    }

    let deletedCount = 0;
    let skippedCount = 0;
    for (const entry of batch.entries) {
      const current = await table.getRow({ [pk]: entry.id });
      if (!current) continue;
      if (rowFingerprint(current, batch.fieldNames) !== entry.fingerprint) {
        skippedCount++;
        continue;
      }
      await table.deleteRows({ [pk]: entry.id }, req.user);
      deletedCount++;
    }
    sampleBatches.delete(batchId.trim());
    res.json({ ok: true, tableName: table.name, deletedCount, skippedCount });
  })
);

router.get(
  "/acde-api/tools/table-profile/:tableId",
  isAdminJson,
  error_catcher(async (req: Req, res: Res) => {
    const raw = req.params.tableId;
    const table = /^\d+$/.test(raw)
      ? Table.findOne({ id: Number(raw) })
      : Table.findOne({ name: raw });
    if (!table) {
      res.status(404).json({ error: "Table not found" });
      return;
    }
    res.json(await computeTableProfile(table));
  })
);

// ============================================================================
// JSON API: 5 Dopame Supervisor Callable Actions (/acde-api/actions/*)
// ============================================================================

router.post(
  "/acde-api/actions/create_table_with_fields",
  isAdminJson,
  error_catcher(async (req: Req, res: Res) => {
    const {
      name,
      tableName,
      fields = [],
      min_role_read = 100,
      min_role_write = 1,
    } = req.body || {};
    const rawName = typeof tableName === "string" && tableName.trim() ? tableName : name;
    if (typeof rawName !== "string" || !rawName.trim()) {
      res.status(400).json({ code: "bad_args", error: "tableName is required" });
      return;
    }
    if (!Array.isArray(fields)) {
      res.status(400).json({ code: "bad_args", error: "fields must be an array" });
      return;
    }
    const cleanName = rawName.trim();
    const existingTable = Table.findOne({ name: cleanName });
    const existingRowCount = existingTable ? await existingTable.countRows({}) : 0;
    const validTypes = new Set(Object.keys(getState()?.types || {}));

    // Pre-validate field specs before mutating schema
    for (const fSpec of fields) {
      const rawLabel =
        (typeof fSpec?.label === "string" && fSpec.label.trim()) ||
        (typeof fSpec?.name === "string" && fSpec.name.trim()) ||
        "";
      if (!rawLabel) continue;
      const requestedType = String(fSpec?.type || "String").trim();
      const isKeyType = requestedType.startsWith("Key to ");
      if (requestedType !== "File" && !isKeyType && !validTypes.has(requestedType)) {
        res.status(400).json({
          code: "bad_args",
          error: `Unknown field type "${requestedType}" for field "${rawLabel}"`,
        });
        return;
      }
      if (isKeyType) {
        const refName = requestedType.slice("Key to ".length).trim();
        if (!Table.findOne({ name: refName })) {
          res.status(400).json({
            code: "bad_args",
            error: `Referenced table "${refName}" not found for field "${rawLabel}"`,
          });
          return;
        }
      }
      if (existingRowCount > 0 && fSpec?.required && fSpec?.is_unique) {
        res.status(400).json({
          code: "bad_args",
          error: `Cannot add field "${rawLabel}" with both required and unique on non-empty table "${cleanName}"`,
        });
        return;
      }
    }

    let table = existingTable;
    let created = false;
    if (!table) {
      table = await Table.create(cleanName, {
        min_role_read: Number(min_role_read) || 100,
        min_role_write: Number(min_role_write) || 1,
      });
      created = true;
    }
    const addedFields: any[] = [];
    const existingNames = new Set(
      (table.getFields ? table.getFields() : []).map((f: any) => f.name)
    );
    for (const fSpec of fields) {
      const rawLabel =
        (typeof fSpec?.label === "string" && fSpec.label.trim()) ||
        (typeof fSpec?.name === "string" && fSpec.name.trim()) ||
        "";
      if (!rawLabel) continue;
      const fldName = Field.labelToName(fSpec.name || rawLabel);
      if (existingNames.has(fldName)) continue;
      const fld = await Field.create({
        table_id: table.id,
        label: rawLabel,
        name: fldName,
        type: fSpec.type || "String",
        required: !!fSpec.required,
        is_unique: !!fSpec.is_unique,
        attributes: fSpec.attributes || {},
      });
      existingNames.add(fld.name);
      addedFields.push({
        id: fld.id,
        name: fld.name,
        label: fld.label,
        type: typeof fld.type === "string" ? fld.type : fld.type?.name || fSpec.type || "String",
      });
    }
    await getState()?.refresh_tables();
    res.json({
      ok: true,
      output: {
        created,
        tableId: table.id,
        tableName: table.name,
        tableUrl: `/table/${table.id}`,
        addedFields,
      },
    });
  })
);

router.post(
  "/acde-api/actions/create_table_views",
  isAdminJson,
  error_catcher(async (req: Req, res: Res) => {
    const {
      tableName,
      listViewName,
      editViewName,
      createList = true,
      createEdit = true,
      min_role = 100,
    } = req.body || {};
    if (typeof tableName !== "string" || !tableName.trim()) {
      res.status(400).json({ code: "bad_args", error: "tableName is required" });
      return;
    }
    const table = Table.findOne({ name: tableName.trim() });
    if (!table) {
      res.status(404).json({ code: "not_found", error: `Table "${tableName}" not found` });
      return;
    }

    const resolvedListName = createList
      ? (listViewName && String(listViewName).trim()) || `${table.name}List`
      : null;
    const resolvedEditName = createEdit
      ? (editViewName && String(editViewName).trim()) || `${table.name}Edit`
      : null;

    if (resolvedListName && resolvedEditName && resolvedListName === resolvedEditName) {
      res.status(409).json({
        code: "conflict",
        error: `listViewName and editViewName cannot both be "${resolvedListName}"`,
      });
      return;
    }

    // Check conflicts before creating either view
    if (resolvedListName) {
      const existingList = await View.findOne({ name: resolvedListName });
      if (
        existingList &&
        (existingList.table_id !== table.id || existingList.viewtemplate !== "List")
      ) {
        res.status(409).json({
          code: "conflict",
          error: `View "${resolvedListName}" already exists with a different table or template (${existingList.viewtemplate})`,
        });
        return;
      }
    }
    if (resolvedEditName) {
      const existingEdit = await View.findOne({ name: resolvedEditName });
      if (
        existingEdit &&
        (existingEdit.table_id !== table.id || existingEdit.viewtemplate !== "Edit")
      ) {
        res.status(409).json({
          code: "conflict",
          error: `View "${resolvedEditName}" already exists with a different table or template (${existingEdit.viewtemplate})`,
        });
        return;
      }
    }

    const viewsOut: any[] = [];

    if (resolvedListName) {
      let existing = await View.findOne({ name: resolvedListName });
      if (!existing) {
        const configuration = await initial_config_all_fields(false)({
          table_id: table.id,
        });
        existing = await View.create({
          name: resolvedListName,
          viewtemplate: "List",
          table_id: table.id,
          min_role: Number(min_role) || 100,
          configuration,
        });
      }
      viewsOut.push({
        id: existing.id,
        name: existing.name,
        template: "List",
        url: `/view/${encodeURIComponent(existing.name)}`,
      });
    }

    if (resolvedEditName) {
      let existing = await View.findOne({ name: resolvedEditName });
      if (!existing) {
        const configuration = await initial_config_all_fields(true)({
          table_id: table.id,
        });
        configuration.destination_type = "Back to referer";
        existing = await View.create({
          name: resolvedEditName,
          viewtemplate: "Edit",
          table_id: table.id,
          min_role: Number(min_role) || 100,
          configuration,
        });
      }
      viewsOut.push({
        id: existing.id,
        name: existing.name,
        template: "Edit",
        url: `/view/${encodeURIComponent(existing.name)}`,
      });
    }

    await getState()?.refresh_views();
    res.json({
      ok: true,
      output: {
        tableName: table.name,
        views: viewsOut,
      },
    });
  })
);

router.post(
  "/acde-api/actions/compose_page_with_views",
  isAdminJson,
  error_catcher(async (req: Req, res: Res) => {
    const {
      pageName,
      title,
      heading,
      views,
      min_role = 100,
    } = req.body || {};
    if (typeof pageName !== "string" || !pageName.trim()) {
      res.status(400).json({ code: "bad_args", error: "pageName is required" });
      return;
    }
    if (!Array.isArray(views) || views.length === 0) {
      res.status(400).json({ code: "bad_args", error: "views array is required" });
      return;
    }

    const cleanName = pageName.trim();
    const embeddedViews: string[] = [];
    const blocks: any[] = [];
    if (heading && typeof heading === "string") {
      blocks.push({
        type: "blank",
        contents: escHtml(heading),
        textStyle: "h2",
        block: true,
      });
    }
    for (let i = 0; i < views.length; i++) {
      const vn = String(views[i]).trim();
      const vObj = await View.findOne({ name: vn });
      if (!vObj) {
        res.status(404).json({ code: "not_found", error: `View "${vn}" not found` });
        return;
      }
      embeddedViews.push(vObj.name);
      blocks.push({
        type: "view",
        view: vObj.name,
        name: `acde_v_${i}_${Date.now().toString(36)}`,
        state: "shared",
      });
    }

    const layout = { above: blocks };
    let page = Page.findOne({ name: cleanName });
    if (page) {
      await Page.update(page.id!, {
        title: title || page.title || cleanName,
        layout,
      });
      page = Page.findOne({ name: cleanName }) || page;
    } else {
      page = await Page.create({
        name: cleanName,
        title: title || cleanName,
        description: `Page composed with views: ${embeddedViews.join(", ")}`,
        min_role: Number(min_role) || 100,
        layout,
      });
    }
    await getState()?.refresh_pages();

    res.json({
      ok: true,
      output: {
        pageId: page.id,
        pageName: page.name,
        url: `/page/${encodeURIComponent(page.name)}`,
        embeddedViews,
      },
    });
  })
);

router.post(
  "/acde-api/actions/insert_table_record",
  isAdminJson,
  error_catcher(async (req: Req, res: Res) => {
    const { tableName, record, row } = req.body || {};
    const payloadRow =
      row && typeof row === "object" && !Array.isArray(row)
        ? row
        : record && typeof record === "object" && !Array.isArray(record)
          ? record
          : null;
    if (typeof tableName !== "string" || !tableName.trim()) {
      res.status(400).json({ code: "bad_args", error: "tableName is required" });
      return;
    }
    if (!payloadRow) {
      res.status(400).json({ code: "bad_args", error: "row object is required" });
      return;
    }
    const table = Table.findOne({ name: tableName.trim() });
    if (!table) {
      res.status(404).json({ code: "not_found", error: `Table "${tableName}" not found` });
      return;
    }
    const insRes = await table.tryInsertRow(payloadRow, req.user);
    if ("error" in insRes) {
      res.status(400).json({ code: "validation_error", error: String(insRes.error) });
      return;
    }
    const id = insRes.success;
    const pk = table.pk_name || "id";
    const saved = id != null ? await table.getRow({ [pk]: id }) : payloadRow;
    res.json({
      ok: true,
      output: {
        tableName: table.name,
        id,
        row: saved || payloadRow,
      },
    });
  })
);

router.post(
  "/acde-api/actions/query_table_records",
  isAdminJson,
  error_catcher(async (req: Req, res: Res) => {
    const { tableName, limit = 50 } = req.body || {};
    if (!tableName) {
      const tables = (await Table.find({})) || [];
      const views = (await View.find({})) || [];
      const pages = (await Page.find({})) || [];
      res.json({
        ok: true,
        output: {
          tables: tables.map((t: any) => ({ id: t.id, name: t.name })),
          views: views.map((v: any) => ({
            id: v.id,
            name: v.name,
            template: v.viewtemplate,
          })),
          pages: pages.map((p: any) => ({ id: p.id, name: p.name, title: p.title })),
        },
      });
      return;
    }
    const table = Table.findOne({ name: String(tableName).trim() });
    if (!table) {
      res.status(404).json({ code: "not_found", error: `Table "${tableName}" not found` });
      return;
    }
    const lim = Math.max(1, Math.min(200, Number(limit) || 50));
    const rows = await table.getRows({}, { limit: lim });
    const fields = (table.getFields ? table.getFields() : []).map((f: any) => ({
      name: f.name,
      label: f.label,
      type: typeof f.type === "string" ? f.type : f.type?.name || "Unknown",
    }));
    res.json({
      ok: true,
      output: {
        tableName: table.name,
        rowCount: rows.length,
        fields,
        rows,
      },
    });
  })
);

// ============================================================================
// Interactive Accessible UI for Dopame Tools (/acde-tools)
// ============================================================================

router.get(
  "/acde-tools",
  isAdmin,
  error_catcher(async (req: Req, res: Res) => {
    const allTables = ((await Table.find({})) || []).filter(
      (t: any) => t.name !== "users"
    );
    const tablesJson = allTables.map((t: any) => ({
      id: t.id,
      name: t.name,
      fields: (t.getFields ? t.getFields() : []).map((f: any) => ({
        id: f.id,
        name: f.name,
        label: f.label || f.name,
        type: typeof f.type === "string" ? f.type : f.type?.name || "Unknown",
        primary_key: !!f.primary_key,
      })),
    }));

    const audit = await computeHealthAudit();
    const initialTab = String(req.query.tab || "health-audit");
    const preselectTableId = req.query.tableId ? String(req.query.tableId) : "";

    const html = `
<div class="acde-tools-hub" data-initial-tab="${escHtml(initialTab)}">
  <div class="d-flex justify-content-between align-items-center flex-wrap gap-2 mb-3">
    <div>
      <h1 class="h4 mb-1">Dopame OS Studio Tools</h1>
      <p class="text-muted small mb-0">
        Four local-first governance, testing, and data-quality tools built for Saltcorn on Dopame OS.
      </p>
    </div>
    <span class="badge bg-primary-subtle text-primary border border-primary-subtle" role="status">
      Health Score: ${audit.summary.healthScore}/100
    </span>
  </div>

  <nav aria-label="Dopame Tools sections" class="mb-3">
    <div class="nav nav-tabs" role="tablist">
      <button type="button" class="nav-link ${initialTab === "health-audit" ? "active" : ""}" role="tab" aria-selected="${initialTab === "health-audit"}" data-tool-tab="health-audit">
        1. Health &amp; Orphans Audit
      </button>
      <button type="button" class="nav-link ${initialTab === "field-impact" ? "active" : ""}" role="tab" aria-selected="${initialTab === "field-impact"}" data-tool-tab="field-impact">
        2. Field-Deletion Impact Analyzer
      </button>
      <button type="button" class="nav-link ${initialTab === "sample-data" ? "active" : ""}" role="tab" aria-selected="${initialTab === "sample-data"}" data-tool-tab="sample-data">
        3. Sample Data Generator
      </button>
      <button type="button" class="nav-link ${initialTab === "data-profiler" ? "active" : ""}" role="tab" aria-selected="${initialTab === "data-profiler"}" data-tool-tab="data-profiler">
        4. Data Quality Profiler
      </button>
    </div>
  </nav>

  <!-- TAB 1: Orphaned & Broken Entities Health Audit -->
  <section id="panel-health-audit" class="acde-tool-panel card mb-3 ${initialTab === "health-audit" ? "" : "d-none"}" aria-label="Orphaned and Broken Entities Health Audit">
    <div class="card-header d-flex justify-content-between align-items-center">
      <h2 class="h6 mb-0">Orphaned &amp; Broken Entities Health Audit</h2>
      <button type="button" class="btn btn-sm btn-primary" id="btn-run-health-audit">Refresh Audit</button>
    </div>
    <div class="card-body">
      <div id="health-audit-status" role="status" aria-live="polite" class="small text-muted mb-2">
        Scanned ${audit.summary.tables} tables, ${audit.summary.views} views, and ${audit.summary.pages} pages.
      </div>
      <div id="health-audit-results"></div>
    </div>
  </section>

  <!-- TAB 2: Field-Deletion Impact Analyzer -->
  <section id="panel-field-impact" class="acde-tool-panel card mb-3 ${initialTab === "field-impact" ? "" : "d-none"}" aria-label="Field-Deletion Impact Analyzer">
    <div class="card-header">
      <h2 class="h6 mb-0">Field-Deletion Impact Analyzer</h2>
    </div>
    <div class="card-body">
      <p class="small text-muted">
        Inspect every view, page, foreign key, formula, trigger, and data row affected before deleting a field.
      </p>
      <div class="row g-2 align-items-end mb-3">
        <div class="col-md-4">
          <label for="impact-table-select" class="form-label small fw-semibold">Table</label>
          <select id="impact-table-select" aria-label="Impact table" class="form-select form-select-sm"></select>
        </div>
        <div class="col-md-4">
          <label for="impact-field-select" class="form-label small fw-semibold">Field</label>
          <select id="impact-field-select" aria-label="Impact field" class="form-select form-select-sm"></select>
        </div>
        <div class="col-md-4">
          <button type="button" class="btn btn-sm btn-primary" id="btn-analyze-impact">Analyze Field Impact</button>
        </div>
      </div>
      <div id="field-impact-results" role="status" aria-live="polite"></div>
    </div>
  </section>

  <!-- TAB 3: Constraint-Aware Sample Data Generator -->
  <section id="panel-sample-data" class="acde-tool-panel card mb-3 ${initialTab === "sample-data" ? "" : "d-none"}" aria-label="Constraint-Aware Sample Data Generator">
    <div class="card-header">
      <h2 class="h6 mb-0">Constraint-Aware Sample Data Generator</h2>
    </div>
    <div class="card-body">
      <p class="small text-muted">
        Generate realistic, schema-compliant test rows honoring types, required flags, unique fields, options, ranges, and foreign keys.
      </p>
      <div class="row g-2 align-items-end mb-3">
        <div class="col-md-4">
          <label for="sample-table-select" class="form-label small fw-semibold">Target Table</label>
          <select id="sample-table-select" aria-label="Target table for sample data" class="form-select form-select-sm"></select>
        </div>
        <div class="col-md-2">
          <label for="sample-row-count" class="form-label small fw-semibold">Row Count</label>
          <input id="sample-row-count" type="number" min="1" max="50" value="5" aria-label="Sample row count" class="form-control form-control-sm" />
        </div>
        <div class="col-md-6 d-flex flex-wrap gap-2">
          <button type="button" class="btn btn-sm btn-outline-secondary" id="btn-preview-sample">Preview Sample Rows</button>
          <button type="button" class="btn btn-sm btn-success" id="btn-insert-sample">Generate &amp; Insert Rows</button>
          <button type="button" class="btn btn-sm btn-outline-danger d-none" id="btn-undo-sample">Undo Last Batch</button>
        </div>
      </div>
      <div id="sample-data-status" role="status" aria-live="polite" class="mb-2"></div>
      <div id="sample-data-results"></div>
    </div>
  </section>

  <!-- TAB 4: Table Data Quality & Schema Profiler -->
  <section id="panel-data-profiler" class="acde-tool-panel card mb-3 ${initialTab === "data-profiler" ? "" : "d-none"}" aria-label="Table Data Quality and Schema Profiler">
    <div class="card-header">
      <h2 class="h6 mb-0">Table Data Quality &amp; Schema Profiler</h2>
    </div>
    <div class="card-body">
      <p class="small text-muted">
        Analyze column completeness, distinct counts, duplicates, numeric/date ranges, and top value distributions.
      </p>
      <div class="row g-2 align-items-end mb-3">
        <div class="col-md-5">
          <label for="profiler-table-select" class="form-label small fw-semibold">Table to Profile</label>
          <select id="profiler-table-select" aria-label="Table to profile" class="form-select form-select-sm"></select>
        </div>
        <div class="col-md-4">
          <button type="button" class="btn btn-sm btn-primary" id="btn-run-profiler">Profile Table</button>
        </div>
      </div>
      <div id="profiler-status" role="status" aria-live="polite" class="mb-2"></div>
      <div id="profiler-results"></div>
    </div>
  </section>
</div>

<script>
(function() {
  var TABLES = ${safeJsonForScript(tablesJson)};
  var INITIAL_AUDIT = ${safeJsonForScript(audit)};
  var PRESELECT_TABLE = ${safeJsonForScript(preselectTableId)};
  var lastSampleBatch = null;

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // Tab switching
  var tabBtns = document.querySelectorAll("[data-tool-tab]");
  var panels = document.querySelectorAll(".acde-tool-panel");
  function activateTab(tabName) {
    tabBtns.forEach(function(b) {
      var active = b.getAttribute("data-tool-tab") === tabName;
      b.classList.toggle("active", active);
      b.setAttribute("aria-selected", active ? "true" : "false");
    });
    panels.forEach(function(p) {
      p.classList.toggle("d-none", p.id !== "panel-" + tabName);
    });
  }
  tabBtns.forEach(function(b) {
    b.addEventListener("click", function() {
      activateTab(b.getAttribute("data-tool-tab"));
    });
  });

  // Populate table selects
  function fillTableSelect(selId) {
    var sel = document.getElementById(selId);
    if (!sel) return;
    if (!TABLES.length) {
      sel.innerHTML = '<option value="">(Create a table first)</option>';
      return;
    }
    sel.innerHTML = TABLES.map(function(t) {
      var selected = PRESELECT_TABLE && String(t.id) === PRESELECT_TABLE ? " selected" : "";
      return '<option value="' + esc(t.id) + '"' + selected + ">" + esc(t.name) + "</option>";
    }).join("");
  }
  fillTableSelect("impact-table-select");
  fillTableSelect("sample-table-select");
  fillTableSelect("profiler-table-select");

  function syncImpactFields() {
    var tSel = document.getElementById("impact-table-select");
    var fSel = document.getElementById("impact-field-select");
    if (!tSel || !fSel) return;
    var tbl = TABLES.find(function(t) { return String(t.id) === tSel.value; });
    if (!tbl || !tbl.fields.length) {
      fSel.innerHTML = '<option value="">(No fields)</option>';
      return;
    }
    var nonPk = tbl.fields.filter(function(f) { return !f.primary_key; });
    var list = nonPk.length ? nonPk : tbl.fields;
    fSel.innerHTML = list.map(function(f) {
      return '<option value="' + esc(f.id) + '">' + esc(f.label + " (" + f.type + ")") + "</option>";
    }).join("");
  }
  var impactTableSel = document.getElementById("impact-table-select");
  if (impactTableSel) impactTableSel.addEventListener("change", syncImpactFields);
  syncImpactFields();

  // Render Feature 1: Health Audit
  function renderHealthAudit(data) {
    var s = data.summary || {};
    var statusEl = document.getElementById("health-audit-status");
    if (statusEl) {
      statusEl.textContent =
        "Health score: " + s.healthScore + "/100 — " +
        s.orphanedViewsCount + " orphaned views, " +
        s.orphanedPagesCount + " orphaned pages, " +
        s.unviewedTablesCount + " unviewed tables, " +
        s.brokenReferencesCount + " broken references.";
    }
    var html =
      '<div class="row g-2 mb-3">' +
      '<div class="col-sm-3"><div class="border rounded p-2 bg-light"><div class="small text-muted">Orphaned Views</div><div class="h5 mb-0">' + esc(s.orphanedViewsCount) + "</div></div></div>" +
      '<div class="col-sm-3"><div class="border rounded p-2 bg-light"><div class="small text-muted">Orphaned Pages</div><div class="h5 mb-0">' + esc(s.orphanedPagesCount) + "</div></div></div>" +
      '<div class="col-sm-3"><div class="border rounded p-2 bg-light"><div class="small text-muted">Unviewed Tables</div><div class="h5 mb-0">' + esc(s.unviewedTablesCount) + "</div></div></div>" +
      '<div class="col-sm-3"><div class="border rounded p-2 bg-light"><div class="small text-muted">Broken Refs</div><div class="h5 mb-0 ' + (s.brokenReferencesCount ? "text-danger" : "text-success") + '">' + esc(s.brokenReferencesCount) + "</div></div></div>" +
      "</div>";

    html += '<h3 class="h6">Orphaned Views (not embedded in any page or menu)</h3>';
    if (!data.orphanedViews || !data.orphanedViews.length) {
      html += '<p class="small text-success">No orphaned views detected.</p>';
    } else {
      html += '<table class="table table-sm table-bordered"><thead><tr><th>View</th><th>Pattern</th><th>Table</th><th>Action</th></tr></thead><tbody>' +
        data.orphanedViews.map(function(v) {
          return "<tr><td>" + esc(v.name) + "</td><td>" + esc(v.template) + "</td><td>" + esc(v.tableName) + '</td><td><a class="btn btn-sm btn-outline-primary" href="' + esc(v.url) + '">Open</a> <a class="btn btn-sm btn-outline-secondary" href="/pageedit/new">Create Page</a></td></tr>';
        }).join("") + "</tbody></table>";
    }

    html += '<h3 class="h6 mt-3">Orphaned Pages (not linked from menu or home)</h3>';
    if (!data.orphanedPages || !data.orphanedPages.length) {
      html += '<p class="small text-success">No orphaned pages detected.</p>';
    } else {
      html += '<table class="table table-sm table-bordered"><thead><tr><th>Page</th><th>Title</th><th>Action</th></tr></thead><tbody>' +
        data.orphanedPages.map(function(p) {
          return "<tr><td>" + esc(p.name) + "</td><td>" + esc(p.title) + '</td><td><a class="btn btn-sm btn-outline-primary" href="' + esc(p.url) + '">Open Page</a> <a class="btn btn-sm btn-outline-secondary" href="' + esc(p.editUrl) + '">Edit</a></td></tr>';
        }).join("") + "</tbody></table>";
    }

    html += '<h3 class="h6 mt-3">Unviewed Tables</h3>';
    if (!data.unviewedTables || !data.unviewedTables.length) {
      html += '<p class="small text-success">All user tables have at least one view.</p>';
    } else {
      html += '<table class="table table-sm table-bordered"><thead><tr><th>Table</th><th>Fields</th><th>Rows</th><th>Action</th></tr></thead><tbody>' +
        data.unviewedTables.map(function(t) {
          return "<tr><td>" + esc(t.name) + "</td><td>" + esc(t.fieldCount) + "</td><td>" + esc(t.rowCount) + '</td><td><a class="btn btn-sm btn-outline-primary" href="' + esc(t.url) + '">Inspect Table</a> <a class="btn btn-sm btn-outline-success" href="/viewedit/new">Create View</a></td></tr>';
        }).join("") + "</tbody></table>";
    }

    html += '<h3 class="h6 mt-3">Broken References</h3>';
    if (!data.brokenReferences || !data.brokenReferences.length) {
      html += '<p class="small text-success mb-0">Zero broken view or field references found.</p>';
    } else {
      html += '<table class="table table-sm table-bordered"><thead><tr><th>Entity</th><th>Issue</th><th>Fix</th></tr></thead><tbody>' +
        data.brokenReferences.map(function(b) {
          return "<tr><td>" + esc(b.entityType + ": " + b.entityName) + "</td><td class=\\"text-danger\\">" + esc(b.issue) + '</td><td><a class="btn btn-sm btn-outline-danger" href="' + esc(b.fixUrl) + '">Repair</a></td></tr>';
        }).join("") + "</tbody></table>";
    }

    document.getElementById("health-audit-results").innerHTML = html;
  }
  renderHealthAudit(INITIAL_AUDIT);

  document.getElementById("btn-run-health-audit").addEventListener("click", async function() {
    var statusEl = document.getElementById("health-audit-status");
    statusEl.textContent = "Running health audit...";
    var r = await fetch("/acde-api/tools/health-audit", { credentials: "same-origin" });
    var data = await r.json();
    renderHealthAudit(data);
  });

  // Feature 2: Field-Deletion Impact Analyzer
  document.getElementById("btn-analyze-impact").addEventListener("click", async function() {
    var tableId = document.getElementById("impact-table-select").value;
    var fieldId = document.getElementById("impact-field-select").value;
    var out = document.getElementById("field-impact-results");
    if (!tableId || !fieldId) {
      out.innerHTML = '<div class="alert alert-warning py-2">Select a table and field first.</div>';
      return;
    }
    out.innerHTML = '<div class="alert alert-info py-2">Analyzing field dependencies...</div>';
    var r = await fetch("/acde-api/tools/field-impact/" + encodeURIComponent(tableId) + "/" + encodeURIComponent(fieldId), { credentials: "same-origin" });
    var data = await r.json();
    if (!r.ok || !data.ok) {
      out.innerHTML = '<div class="alert alert-danger py-2">' + esc(data.error || "Analysis failed") + "</div>";
      return;
    }
    var badgeCls = data.riskLevel === "high" ? "bg-danger" : data.riskLevel === "medium" ? "bg-warning text-dark" : "bg-success";
    var html =
      '<div class="card border"><div class="card-body">' +
      '<div class="d-flex justify-content-between align-items-center mb-2">' +
      "<strong>Impact Report: " + esc(data.tableName + "." + data.fieldName) + " (" + esc(data.fieldType) + ")</strong>" +
      '<span class="badge ' + badgeCls + '">Risk: ' + esc(data.riskLevel.toUpperCase()) + "</span>" +
      "</div>" +
      '<ul class="mb-2">' +
      "<li>Data rows with non-null values: <strong>" + esc(data.nonNullRows) + "</strong> / " + esc(data.totalRows) + "</li>" +
      "<li>Affected views: <strong>" + esc(data.affectedViews.length) + "</strong></li>" +
      "<li>Affected pages: <strong>" + esc(data.affectedPages.length) + "</strong></li>" +
      "<li>Affected foreign keys / formulas / triggers: <strong>" + esc(data.affectedForeignKeys.length + data.affectedFormulas.length + data.affectedTriggers.length) + "</strong></li>" +
      "</ul>";
    if (data.affectedViews.length) {
      html += '<div class="small fw-semibold">Affected Views:</div><ul class="small">' +
        data.affectedViews.map(function(v) {
          return '<li><a href="/viewedit/config/' + encodeURIComponent(v.name) + '">' + esc(v.name) + "</a> (" + esc(v.template) + "): " + esc(v.reasons.join(", ")) + "</li>";
        }).join("") + "</ul>";
    }
    if (data.affectedPages.length) {
      html += '<div class="small fw-semibold">Affected Pages:</div><ul class="small">' +
        data.affectedPages.map(function(p) {
          return '<li><a href="/pageedit/edit/' + encodeURIComponent(p.name) + '">' + esc(p.name) + "</a> (via views: " + esc(p.viaViews.join(", ")) + ")</li>";
        }).join("") + "</ul>";
    }
    html += "</div></div>";
    out.innerHTML = html;
  });

  // Feature 3: Constraint-Aware Sample Data Generator
  async function runSampleGen(dryRun) {
    var tableId = document.getElementById("sample-table-select").value;
    var count = Number(document.getElementById("sample-row-count").value) || 5;
    var statusEl = document.getElementById("sample-data-status");
    var resEl = document.getElementById("sample-data-results");
    var undoBtn = document.getElementById("btn-undo-sample");
    if (!tableId) {
      statusEl.innerHTML = '<div class="alert alert-warning py-1 small">Create a table first.</div>';
      return;
    }
    statusEl.innerHTML = '<div class="alert alert-info py-1 small">' + (dryRun ? "Generating preview..." : "Inserting sample rows...") + "</div>";
    var r = await fetch("/acde-api/tools/generate-sample-data", {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        "CSRF-Token": window._sc_globalCsrf || "",
      },
      body: JSON.stringify({ tableId: Number(tableId), count: count, dryRun: dryRun }),
    });
    var data = await r.json();
    if (!r.ok || !data.ok) {
      statusEl.innerHTML = '<div class="alert alert-danger py-1 small">' + esc(data.error || "Generation failed") + "</div>";
      return;
    }
    if (dryRun) {
      statusEl.innerHTML = '<div class="alert alert-secondary py-1 small">Preview ready: ' + esc(data.count) + " constraint-compliant rows for " + esc(data.tableName) + " (not inserted yet).</div>";
    } else {
      lastSampleBatch = { tableId: data.tableId, tableName: data.tableName, batchId: data.batchId, ids: data.insertedIds };
      undoBtn.classList.toggle("d-none", !data.insertedIds || !data.insertedIds.length);
      statusEl.innerHTML = '<div class="alert alert-success py-1 small">Inserted ' + esc(data.insertedCount) + ' sample rows into ' + esc(data.tableName) + '. <a href="/table/' + esc(data.tableId) + '">Inspect table</a></div>';
    }
    if (data.rows && data.rows.length) {
      var cols = Object.keys(data.rows[0]);
      resEl.innerHTML =
        '<table class="table table-sm table-bordered"><thead><tr>' +
        cols.map(function(c) { return "<th>" + esc(c) + "</th>"; }).join("") +
        "</tr></thead><tbody>" +
        data.rows.map(function(row) {
          return "<tr>" + cols.map(function(c) { return "<td>" + esc(row[c]) + "</td>"; }).join("") + "</tr>";
        }).join("") +
        "</tbody></table>";
    }
  }
  document.getElementById("btn-preview-sample").addEventListener("click", function() { runSampleGen(true); });
  document.getElementById("btn-insert-sample").addEventListener("click", function() { runSampleGen(false); });
  document.getElementById("btn-undo-sample").addEventListener("click", async function() {
    if (!lastSampleBatch || !lastSampleBatch.ids.length) return;
    var statusEl = document.getElementById("sample-data-status");
    var r = await fetch("/acde-api/tools/delete-sample-batch", {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        "CSRF-Token": window._sc_globalCsrf || "",
      },
      body: JSON.stringify(lastSampleBatch),
    });
    var data = await r.json();
    if (r.ok && data.ok) {
      statusEl.innerHTML = '<div class="alert alert-warning py-1 small">Removed ' + esc(data.deletedCount) + " sample rows from " + esc(data.tableName) + ".</div>";
      lastSampleBatch = null;
      document.getElementById("btn-undo-sample").classList.add("d-none");
    }
  });

  // Feature 4: Table Data Quality & Schema Profiler
  document.getElementById("btn-run-profiler").addEventListener("click", async function() {
    var tableId = document.getElementById("profiler-table-select").value;
    var statusEl = document.getElementById("profiler-status");
    var resEl = document.getElementById("profiler-results");
    if (!tableId) {
      statusEl.innerHTML = '<div class="alert alert-warning py-1 small">Create a table first.</div>';
      return;
    }
    statusEl.innerHTML = '<div class="alert alert-info py-1 small">Profiling table data quality...</div>';
    var r = await fetch("/acde-api/tools/table-profile/" + encodeURIComponent(tableId), { credentials: "same-origin" });
    var data = await r.json();
    if (!r.ok || !data.ok) {
      statusEl.innerHTML = '<div class="alert alert-danger py-1 small">' + esc(data.error || "Profiling failed") + "</div>";
      return;
    }
    statusEl.innerHTML =
      '<div class="alert alert-success py-1 small">Profiled ' + esc(data.tableName) +
      ": " + esc(data.totalRows) + " rows, " + esc(data.columnCount) +
      " columns, average completeness " + esc(data.avgCompleteness) + "%.</div>";
    resEl.innerHTML =
      '<table class="table table-sm table-bordered"><thead><tr><th>Column</th><th>Type</th><th>Completeness</th><th>Distinct / Dupes</th><th>Range / Stats</th><th>Top Values</th><th>Advisories</th></tr></thead><tbody>' +
      data.columns.map(function(c) {
        var topStr = (c.topValues || []).map(function(tv) { return esc(tv.value) + " (" + tv.count + ")"; }).join(", ") || "—";
        var advStr = (c.advisories || []).length ? c.advisories.map(function(a) { return '<span class="badge bg-secondary me-1">' + esc(a) + "</span>"; }).join("") : '<span class="text-success small">OK</span>';
        return "<tr><td><strong>" + esc(c.label) + "</strong><div class=\\"small text-muted\\">" + esc(c.name) + "</div></td>" +
          "<td>" + esc(c.type) + "</td>" +
          "<td>" + esc(c.completenessPct) + "% (" + esc(c.nonNullCount) + "/" + esc(data.totalRows) + ")</td>" +
          "<td>" + esc(c.distinctCount) + " / " + esc(c.duplicateCount) + "</td>" +
          "<td class=\\"small\\">" + esc(c.statsSummary) + "</td>" +
          "<td class=\\"small\\">" + topStr + "</td>" +
          "<td>" + advStr + "</td></tr>";
      }).join("") +
      "</tbody></table>";
  });
})();
</script>`;

    res.sendWrap(req.__("Dopame OS Studio Tools"), {
      above: [
        {
          type: "breadcrumbs",
          crumbs: [{ text: "Dopame Tools" }],
        },
        {
          type: "card",
          contents: html,
        },
      ],
    });
  })
);
