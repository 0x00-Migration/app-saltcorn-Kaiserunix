/**
 * Accessible keyboard & button-driven Layout Composer for Saltcorn Builder.
 * Keeps drag-and-drop 100% intact while allowing pure semantic-tree operation
 * (no pixel coordinates required) across Page, Edit, Show, and List builders.
 */
import React, { useContext, useState, useEffect } from "react";
import { Element, useEditor } from "@craftjs/core";
import optionsCtx from "./context";
import { View } from "./elements/View";
import { Text } from "./elements/Text";
import { Field } from "./elements/Field";
import { Action } from "./elements/Action";
import { ListColumn } from "./elements/ListColumn";
import { Column } from "./elements/Column";
import { rand_ident } from "./elements/utils";

const stripHtml = (s) =>
  String(s || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const describeNode = (nodeId, allNodes) => {
  const node = allNodes[nodeId];
  if (!node || !node.data) return "Block";
  const dn = node.data.displayName || node.data.name || "Block";
  const props = node.data.props || {};
  if (dn === "View") {
    return `View: ${props.view || "(unassigned)"}`;
  }
  if (dn === "Text") {
    const snippet = stripHtml(props.text).slice(0, 42);
    return `Text: ${snippet || "(empty)"}`;
  }
  if (dn === "Field") {
    return `Field: ${props.name || "(none)"}${props.fieldview ? ` (${props.fieldview})` : ""}`;
  }
  if (dn === "Action") {
    return `Action: ${props.action_label || props.name || "Action"}`;
  }
  if (dn === "ListColumn") {
    const linkedColId = node.data.linkedNodes?.listcol;
    const colNode = linkedColId ? allNodes[linkedColId] : null;
    const innerIds = colNode?.data?.nodes || [];
    const innerSummary = innerIds
      .map((cid) => describeNode(cid, allNodes))
      .join(", ");
    const hdr = props.header_label ? `${props.header_label} — ` : "";
    return `Column: ${hdr}${innerSummary || "(empty)"}`;
  }
  if (dn === "Columns") {
    return `Columns (${props.ncols || 2})`;
  }
  if (dn === "Card") {
    return `Card${props.title ? `: ${props.title}` : ""}`;
  }
  return dn;
};

export const AccessibleComposer = ({ savingState }) => {
  const options = useContext(optionsCtx) || {};
  const mode = options.mode || "page";
  const views = Array.isArray(options.views) ? options.views : [];
  const fields = Array.isArray(options.fields) ? options.fields : [];
  const fieldViewOptions = options.field_view_options || {};

  const [selectedView, setSelectedView] = useState(
    views.length > 0 ? views[0].name : ""
  );
  const [selectedField, setSelectedField] = useState(
    fields.length > 0 ? fields[0].name : ""
  );
  const [textContent, setTextContent] = useState("");
  const [textStyle, setTextStyle] = useState("h2");
  const [statusMsg, setStatusMsg] = useState("");
  const [expanded, setExpanded] = useState(true);

  useEffect(() => {
    if (!selectedView && views.length > 0) {
      setSelectedView(views[0].name);
    }
  }, [views, selectedView]);

  useEffect(() => {
    if (!selectedField && fields.length > 0) {
      setSelectedField(fields[0].name);
    }
  }, [fields, selectedField]);

  const { actions, query, blocks, selectedId } = useEditor((state) => {
    const rootNode = state.nodes?.ROOT;
    const childIds = rootNode?.data?.nodes || [];
    const selectedSet = state.events?.selected;
    let currentSelected = null;
    if (selectedSet) {
      if (typeof selectedSet.values === "function") {
        currentSelected = Array.from(selectedSet.values())[0] || null;
      } else if (Array.isArray(selectedSet)) {
        currentSelected = selectedSet[0] || null;
      } else if (typeof selectedSet === "string") {
        currentSelected = selectedSet;
      }
    }
    return {
      selectedId: currentSelected,
      blocks: childIds.map((id) => ({
        id,
        label: describeNode(id, state.nodes),
      })),
    };
  });

  const handleInsertView = () => {
    const viewName = selectedView || (views[0] && views[0].name);
    if (!viewName) {
      setStatusMsg("No views available to insert. Create a view first.");
      return;
    }
    const nodeTree = query
      .parseReactElement(
        <View name={rand_ident()} state="shared" view={viewName} />
      )
      .toNodeTree();
    actions.addNodeTree(nodeTree, "ROOT");
    actions.selectNode(nodeTree.rootNodeId);
    setStatusMsg(
      `Inserted view "${viewName}" into ${mode}. Total blocks: ${blocks.length + 1}`
    );
  };

  const handleInsertText = () => {
    const val = (textContent || "").trim() || "Heading";
    const nodeTree = query
      .parseReactElement(
        <Text text={val} block={true} textStyle={textStyle} />
      )
      .toNodeTree();
    actions.addNodeTree(nodeTree, "ROOT");
    actions.selectNode(nodeTree.rootNodeId);
    setTextContent("");
    setStatusMsg(
      `Inserted text "${val}" into ${mode}. Total blocks: ${blocks.length + 1}`
    );
  };

  const handleInsertField = () => {
    const fieldName = selectedField || (fields[0] && fields[0].name);
    if (!fieldName) {
      setStatusMsg("No fields available to insert.");
      return;
    }
    const fObj = fields.find((f) => f.name === fieldName) || fields[0];
    const fv = fObj?.is_fkey
      ? ""
      : (fieldViewOptions[fieldName] && fieldViewOptions[fieldName][0]) || "";

    if (mode === "list") {
      const colTree = query
        .parseReactElement(
          <ListColumn header_label={fObj?.label || fieldName}>
            <Field
              name={fieldName}
              block={false}
              textStyle=""
              configuration={{}}
              fieldview={fv}
            />
          </ListColumn>
        )
        .toNodeTree();
      actions.addNodeTree(colTree, "ROOT");
      // Also attach field directly into the linked listcol if needed
      setStatusMsg(
        `Added column for field "${fieldName}". Total columns: ${blocks.length + 1}`
      );
      return;
    }

    const nodeTree = query
      .parseReactElement(
        <Field
          name={fieldName}
          block={true}
          textStyle=""
          configuration={{}}
          fieldview={fv}
        />
      )
      .toNodeTree();
    actions.addNodeTree(nodeTree, "ROOT");
    actions.selectNode(nodeTree.rootNodeId);
    setStatusMsg(
      `Inserted field "${fieldName}". Total blocks: ${blocks.length + 1}`
    );
  };

  const handleInsertSaveAction = () => {
    const nodeTree = query
      .parseReactElement(
        <Action
          name="Save"
          action_row_variable=""
          block={false}
          minRole={100}
          confirm={false}
          spinner={true}
          action_label="Save"
          isFormula={{}}
          rndid={rand_ident()}
          configuration={{}}
        />
      )
      .toNodeTree();
    actions.addNodeTree(nodeTree, "ROOT");
    actions.selectNode(nodeTree.rootNodeId);
    setStatusMsg(
      `Inserted Save button. Total blocks: ${blocks.length + 1}`
    );
  };

  const handleMoveUp = (nodeId, index, label) => {
    if (index <= 0) return;
    actions.move(nodeId, "ROOT", index - 1);
    setStatusMsg(`Moved "${label}" up to position ${index}`);
  };

  const handleMoveDown = (nodeId, index, label) => {
    if (index >= blocks.length - 1) return;
    actions.move(nodeId, "ROOT", index + 2);
    setStatusMsg(`Moved "${label}" down to position ${index + 2}`);
  };

  const handleRemove = (nodeId, label) => {
    actions.delete(nodeId);
    setStatusMsg(`Removed "${label}". Total blocks: ${Math.max(0, blocks.length - 1)}`);
  };

  const handleSaveClick = () => {
    setStatusMsg(mode === "page" ? "Saving page..." : "Saving layout...");
    const saveBtn = document.querySelector("button.builder-save");
    if (saveBtn) {
      saveBtn.click();
    }
  };

  const showViewInserter = mode === "page" || mode === "show" || mode === "edit";
  const showFieldInserter =
    (mode === "edit" || mode === "show") && fields.length > 0;
  const showSaveAction = mode === "edit";

  return (
    <section
      className="card mb-2 border-primary-subtle sc-accessible-composer"
      aria-label="Accessible Layout Composer"
    >
      <div className="card-header py-1 px-2 d-flex justify-content-between align-items-center bg-light">
        <div className="d-flex align-items-center gap-2">
          <strong className="small">
            {mode === "page"
              ? "Accessible Page Composer"
              : mode === "list"
                ? "Accessible List Columns"
                : "Accessible Layout Composer"}
          </strong>
          <span className="badge bg-secondary" aria-live="polite">
            {blocks.length} {blocks.length === 1 ? "block" : "blocks"}
          </span>
          {savingState?.isSaving && (
            <span className="badge bg-info text-dark" role="status">
              Saving...
            </span>
          )}
          {savingState?.error && (
            <span className="badge bg-danger" role="alert">
              Save error: {savingState.error}
            </span>
          )}
        </div>
        <div className="d-flex align-items-center gap-1">
          <button
            type="button"
            className="btn btn-sm btn-primary"
            aria-label={mode === "page" ? "Save Page" : "Save Layout"}
            onClick={handleSaveClick}
          >
            {mode === "page"
              ? "Save Page"
              : options.next_button_label || "Save & Next"}
          </button>
          <button
            type="button"
            className="btn btn-sm btn-outline-secondary"
            aria-expanded={expanded}
            aria-label={
              expanded ? "Collapse Accessible Composer" : "Expand Accessible Composer"
            }
            onClick={() => setExpanded(!expanded)}
          >
            {expanded ? "Hide" : "Show"}
          </button>
        </div>
      </div>

      {expanded && (
        <div className="card-body p-2">
          {statusMsg && (
            <div
              role="status"
              aria-live="polite"
              className="alert alert-success py-1 px-2 mb-2 small"
            >
              {statusMsg}
            </div>
          )}

          <div className="d-flex flex-wrap gap-2 align-items-end mb-2">
            {showViewInserter && (
              <div className="d-flex align-items-end gap-1 flex-wrap">
                <div>
                  <label
                    htmlFor="sc-composer-view-select"
                    className="form-label mb-0 small fw-semibold"
                  >
                    Select View
                  </label>
                  <select
                    id="sc-composer-view-select"
                    aria-label="Select View"
                    className="form-select form-select-sm"
                    value={selectedView}
                    onChange={(e) => setSelectedView(e.target.value)}
                    disabled={views.length === 0}
                  >
                    {views.length === 0 ? (
                      <option value="">(No views available)</option>
                    ) : (
                      views.map((v, idx) => (
                        <option key={`${v.name}-${idx}`} value={v.name}>
                          {v.label || v.name}
                          {v.viewtemplate ? ` (${v.viewtemplate})` : ""}
                        </option>
                      ))
                    )}
                  </select>
                </div>
                <button
                  type="button"
                  className="btn btn-sm btn-success"
                  aria-label="Insert View into Page"
                  disabled={views.length === 0}
                  onClick={handleInsertView}
                >
                  Insert View into Page
                </button>
              </div>
            )}

            {mode === "page" && (
              <div className="d-flex align-items-end gap-1 flex-wrap">
                <div>
                  <label
                    htmlFor="sc-composer-text-input"
                    className="form-label mb-0 small fw-semibold"
                  >
                    Heading or Text
                  </label>
                  <input
                    id="sc-composer-text-input"
                    type="text"
                    className="form-control form-control-sm"
                    aria-label="Heading or Text"
                    placeholder="Section heading..."
                    value={textContent}
                    onChange={(e) => setTextContent(e.target.value)}
                  />
                </div>
                <div>
                  <label
                    htmlFor="sc-composer-text-style"
                    className="form-label mb-0 small fw-semibold"
                  >
                    Text Style
                  </label>
                  <select
                    id="sc-composer-text-style"
                    aria-label="Text Style"
                    className="form-select form-select-sm"
                    value={textStyle}
                    onChange={(e) => setTextStyle(e.target.value)}
                  >
                    <option value="">Normal</option>
                    <option value="h2">Heading 2</option>
                    <option value="h3">Heading 3</option>
                    <option value="h4">Heading 4</option>
                  </select>
                </div>
                <button
                  type="button"
                  className="btn btn-sm btn-outline-primary"
                  aria-label="Insert Text into Page"
                  onClick={handleInsertText}
                >
                  Insert Text
                </button>
              </div>
            )}

            {showFieldInserter && (
              <div className="d-flex align-items-end gap-1 flex-wrap">
                <div>
                  <label
                    htmlFor="sc-composer-field-select"
                    className="form-label mb-0 small fw-semibold"
                  >
                    Select Field
                  </label>
                  <select
                    id="sc-composer-field-select"
                    aria-label="Select Field"
                    className="form-select form-select-sm"
                    value={selectedField}
                    onChange={(e) => setSelectedField(e.target.value)}
                  >
                    {fields.map((f, idx) => (
                      <option key={`${f.name}-${idx}`} value={f.name}>
                        {f.label || f.name}
                      </option>
                    ))}
                  </select>
                </div>
                <button
                  type="button"
                  className="btn btn-sm btn-outline-success"
                  aria-label="Insert Field"
                  onClick={handleInsertField}
                >
                  Insert Field
                </button>
              </div>
            )}

            {showSaveAction && (
              <button
                type="button"
                className="btn btn-sm btn-outline-primary"
                aria-label="Insert Save Button"
                onClick={handleInsertSaveAction}
              >
                Insert Save Button
              </button>
            )}
          </div>

          <div>
            <div className="small fw-semibold mb-1">
              {mode === "list" ? "Current Columns" : "Page / Layout Blocks"}
            </div>
            {blocks.length === 0 ? (
              <div className="text-muted small" role="status">
                No blocks yet. Select a view above and click "Insert View into Page".
              </div>
            ) : (
              <ol
                className="list-group list-group-flush border rounded"
                aria-label={mode === "list" ? "List columns" : "Page blocks"}
              >
                {blocks.map((block, idx) => (
                  <li
                    key={block.id}
                    className={`list-group-item py-1 px-2 d-flex justify-content-between align-items-center gap-2 ${
                      selectedId === block.id ? "list-group-item-primary" : ""
                    }`}
                  >
                    <span className="small">
                      <strong>{idx + 1}.</strong> {block.label}
                    </span>
                    <div className="btn-group btn-group-sm" role="group" aria-label={`Actions for block ${idx + 1}`}>
                      <button
                        type="button"
                        className="btn btn-outline-secondary"
                        aria-label={`Select block ${idx + 1}: ${block.label}`}
                        onClick={() => actions.selectNode(block.id)}
                      >
                        Select
                      </button>
                      <button
                        type="button"
                        className="btn btn-outline-secondary"
                        aria-label={`Move up block ${idx + 1}: ${block.label}`}
                        disabled={idx === 0}
                        onClick={() => handleMoveUp(block.id, idx, block.label)}
                      >
                        Move Up
                      </button>
                      <button
                        type="button"
                        className="btn btn-outline-secondary"
                        aria-label={`Move down block ${idx + 1}: ${block.label}`}
                        disabled={idx === blocks.length - 1}
                        onClick={() => handleMoveDown(block.id, idx, block.label)}
                      >
                        Move Down
                      </button>
                      <button
                        type="button"
                        className="btn btn-outline-danger"
                        aria-label={`Remove block ${idx + 1}: ${block.label}`}
                        onClick={() => handleRemove(block.id, block.label)}
                      >
                        Remove
                      </button>
                    </div>
                  </li>
                ))}
              </ol>
            )}
          </div>
        </div>
      )}
    </section>
  );
};

export default AccessibleComposer;
