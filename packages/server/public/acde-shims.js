/* Dopame OS (libacde) compatibility shims, accessible in-page confirm/prompt modals,
 * field-deletion impact preview hook, and in-app navigation bar (no URL bar).
 */
(function () {
  "use strict";

  // 1. DOMPurify Node.prototype.nodeType / nodeName shim (for libacde)
  try {
    var KINDS = [
      [Element, 1, null],
      [Text, 3, "#text"],
      [Comment, 8, "#comment"],
      [Document, 9, "#document"],
      [DocumentFragment, 11, "#document-fragment"],
    ];
    var elementName = Object.getOwnPropertyDescriptor(
      Element.prototype,
      "nodeName"
    );
    var elementNameGet = elementName && elementName.get;
    function patchNodeProp(prop, empty, fallback) {
      var desc = Object.getOwnPropertyDescriptor(Node.prototype, prop);
      if (!desc || !desc.get) return;
      var orig = desc.get;
      Object.defineProperty(Node.prototype, prop, {
        configurable: desc.configurable,
        enumerable: desc.enumerable,
        get: function () {
          var own = orig.call(this);
          if (own !== empty) return own;
          for (var i = 0; i < KINDS.length; i++) {
            if (this instanceof KINDS[i][0]) return fallback(this, KINDS[i]);
          }
          return own;
        },
      });
    }
    patchNodeProp("nodeType", 0, function (_n, k) {
      return k[1];
    });
    patchNodeProp("nodeName", "", function (n, k) {
      return k[0] === Element && elementNameGet ? elementNameGet.call(n) : k[2];
    });
  } catch (_e) {
    // ignore if non-configurable
  }

  // 2. Performance.prototype.measure guard (throws on missing marks in libacde)
  try {
    if (
      typeof Performance !== "undefined" &&
      Performance.prototype &&
      typeof Performance.prototype.measure === "function"
    ) {
      var origMeasure = Performance.prototype.measure;
      Performance.prototype.measure = function () {
        try {
          return origMeasure.apply(this, arguments);
        } catch (_err) {
          return undefined;
        }
      };
    }
  } catch (_e) {
    // ignore
  }

  // 2b. Monaco Web Worker guard. The vendored monaco/editor/editor.main.js overwrites
  // MonacoEnvironment with blob: workers that importScripts("http://acde.local/..."), which
  // libacde on Linux cannot resolve inside a blob worker (NetworkError + "Canceled" spam).
  // Pin MonacoEnvironment and start the classic worker bundles from their same-origin URL;
  // if that throws, Monaco falls back to running worker code on the main thread.
  try {
    var MONACO_WORKERS = {
      json: "json.worker-DKiEKt88.js",
      css: "css.worker-HnVq6Ewq.js",
      scss: "css.worker-HnVq6Ewq.js",
      less: "css.worker-HnVq6Ewq.js",
      html: "html.worker-B51mlPHg.js",
      handlebars: "html.worker-B51mlPHg.js",
      razor: "html.worker-B51mlPHg.js",
      typescript: "ts.worker-CMbG-7ft.js",
      javascript: "ts.worker-CMbG-7ft.js",
    };
    var monacoEnv = {
      getWorker: function (_moduleId, label) {
        var file = MONACO_WORKERS[label] || "editor.worker-Be8ye1pW.js";
        return new Worker("/monaco/assets/" + file, { name: label });
      },
    };
    Object.defineProperty(window, "MonacoEnvironment", {
      configurable: true,
      get: function () {
        return monacoEnv;
      },
      set: function (next) {
        // Keep extra settings (e.g. globalAPI) but never the blob-based worker factory.
        if (next && typeof next === "object") {
          Object.keys(next).forEach(function (key) {
            if (key !== "getWorker" && key !== "getWorkerUrl") monacoEnv[key] = next[key];
          });
        }
      },
    });
  } catch (_e) {
    // ignore
  }

  // 2c. Monaco sees the libacde UA (AppleWebKit, no Chrome) as Safari and pre-arms a
  // clipboard.write() on every click, cancelling the previous one. Safari rejects that write
  // with NotAllowedError, which Monaco ignores; libacde rejects with "Canceled", which Monaco
  // logs as a console error. Report only that cancellation the way Safari does.
  try {
    if (typeof Clipboard !== "undefined" && typeof Clipboard.prototype.write === "function") {
      var origClipboardWrite = Clipboard.prototype.write;
      Clipboard.prototype.write = function () {
        return origClipboardWrite.apply(this, arguments).catch(function (err) {
          if (err && err.name === "Canceled") {
            throw new DOMException("Clipboard write was cancelled", "NotAllowedError");
          }
          throw err;
        });
      };
    }
  } catch (_e) {
    // ignore
  }

  // 3. Accessible in-page modal infrastructure (no CSS top-layer reliance, portal to document.body)
  var activeDialogCleanup = null;

  function closeActiveDialog() {
    if (typeof activeDialogCleanup === "function") {
      var fn = activeDialogCleanup;
      activeDialogCleanup = null;
      fn();
    }
  }

  function escapeHtml(str) {
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function ensureModalStyles() {
    if (document.getElementById("sc-acde-modal-styles")) return;
    var style = document.createElement("style");
    style.id = "sc-acde-modal-styles";
    style.textContent =
      ".sc-acde-backdrop{position:fixed;inset:0;background:rgba(15,23,42,0.52);z-index:10080;display:flex;align-items:center;justify-content:center;padding:16px;}" +
      ".sc-acde-dialog{background:#fff;color:#1e293b;border-radius:10px;max-width:520px;width:100%;box-shadow:0 20px 50px rgba(0,0,0,0.3);border:1px solid #cbd5e1;overflow:hidden;font-family:inherit;}" +
      ".sc-acde-dialog-hdr{padding:14px 18px;border-bottom:1px solid #e2e8f0;display:flex;align-items:center;justify-content:space-between;background:#f8fafc;}" +
      ".sc-acde-dialog-hdr h2{margin:0;font-size:1rem;font-weight:600;color:#0f172a;}" +
      ".sc-acde-dialog-body{padding:16px 18px;font-size:0.95rem;line-height:1.5;max-height:65vh;overflow-y:auto;}" +
      ".sc-acde-dialog-ftr{padding:12px 18px;border-top:1px solid #e2e8f0;display:flex;justify-content:flex-end;gap:8px;background:#f8fafc;}" +
      ".sc-acde-impact-box{margin-top:12px;padding:10px 12px;border-radius:6px;border:1px solid #cbd5e1;background:#f8fafc;font-size:0.875rem;}" +
      ".sc-acde-impact-box.risk-high{border-color:#dc3545;background:#fff5f5;}" +
      ".sc-acde-impact-box.risk-medium{border-color:#f59e0b;background:#fffbeb;}" +
      ".sc-acde-impact-box.risk-safe{border-color:#198754;background:#f0fdf4;}" +
      ".sc-acde-nav{display:flex;align-items:center;gap:8px;padding:6px 12px;background:#f8fafc;border-bottom:1px solid #e2e8f0;font-size:0.875rem;flex-wrap:wrap;}" +
      ".sc-acde-nav form{display:flex;align-items:center;gap:6px;margin:0;flex:1;min-width:200px;max-width:460px;}" +
      ".sc-acde-nav input[type=text]{height:30px;padding:2px 8px;font-size:0.85rem;}" +
      ".sc-acde-nav .btn{padding:2px 8px;font-size:0.82rem;}" +
      "input[type=number].form-control{min-height:38px;}" +
      "input[type=number].form-control-sm{min-height:31px;}" +
      "select.form-select{background-image:none !important;padding-right:0.75rem;}";
    (document.head || document.documentElement).appendChild(style);
  }

  function renderFieldImpactHtml(data) {
    var risk = data.riskLevel || "safe";
    var cls =
      risk === "high"
        ? "risk-high"
        : risk === "medium"
        ? "risk-medium"
        : "risk-safe";
    var riskText =
      risk === "high"
        ? "High Risk: Deleting this field will break dependent entities or discard data."
        : risk === "medium"
        ? "Caution: This field has non-null data or references."
        : "Safe to delete: No dependent views, pages, formulas, or non-null data found.";
    var html =
      '<div class="sc-acde-impact-box ' +
      cls +
      '" role="status">' +
      "<strong>Field Deletion Impact Preview (" +
      escapeHtml(data.tableName + "." + data.fieldName) +
      ")</strong>" +
      '<div class="mt-1">' +
      escapeHtml(riskText) +
      "</div>" +
      '<ul class="mb-0 mt-2 ps-3">' +
      "<li>Non-null data rows: <strong>" +
      escapeHtml(data.nonNullRows) +
      "</strong> / " +
      escapeHtml(data.totalRows) +
      "</li>" +
      "<li>Affected views: <strong>" +
      escapeHtml((data.affectedViews || []).length) +
      "</strong>" +
      ((data.affectedViews || []).length
        ? " (" +
          data.affectedViews
            .map(function (v) {
              return escapeHtml(v.name);
            })
            .join(", ") +
          ")"
        : "") +
      "</li>" +
      "<li>Affected pages: <strong>" +
      escapeHtml((data.affectedPages || []).length) +
      "</strong>" +
      ((data.affectedPages || []).length
        ? " (" +
          data.affectedPages
            .map(function (p) {
              return escapeHtml(p.name);
            })
            .join(", ") +
          ")"
        : "") +
      "</li>" +
      "<li>Affected foreign keys / formulas / triggers: <strong>" +
      escapeHtml(
        (data.affectedForeignKeys || []).length +
          (data.affectedFormulas || []).length +
          (data.affectedTriggers || []).length
      ) +
      "</strong></li>" +
      "</ul></div>";
    return html;
  }

  /**
   * Show an accessible in-page confirmation dialog.
   * Supports BOTH Promise usage (`scAcdeConfirm(msg).then(ok => ...)`) and callback (`scAcdeConfirm(msg, onConfirm, opts)`).
   * @param {string} message
   * @param {function|object} [onConfirm]
   * @param {object} [opts] - { title, confirmLabel, cancelLabel, onCancel, fieldDeleteId }
   * @returns {Promise<boolean>}
   */
  window.scAcdeConfirm = function (message, onConfirm, opts) {
    if (onConfirm && typeof onConfirm === "object") {
      opts = onConfirm;
      onConfirm = null;
    }
    opts = opts || {};
    return new Promise(function (resolve) {
      closeActiveDialog();
      ensureModalStyles();

      var prevFocus = document.activeElement;
      var backdrop = document.createElement("div");
      backdrop.className = "sc-acde-backdrop";
      backdrop.setAttribute("data-acde-modal", "confirm");

      var title = opts.title || "Confirm Action";
      var confirmLabel = opts.confirmLabel || "Confirm";
      var cancelLabel = opts.cancelLabel || "Cancel";
      var settled = false;

      backdrop.innerHTML =
        '<div class="sc-acde-dialog" role="dialog" aria-modal="true" aria-labelledby="sc-acde-confirm-title" aria-describedby="sc-acde-confirm-msg">' +
        '<div class="sc-acde-dialog-hdr">' +
        '<h2 id="sc-acde-confirm-title">' +
        escapeHtml(title) +
        "</h2>" +
        '<button type="button" class="btn-close" aria-label="Close dialog"></button>' +
        "</div>" +
        '<div class="sc-acde-dialog-body">' +
        '<p id="sc-acde-confirm-msg" class="mb-0" style="white-space:pre-line">' +
        escapeHtml(message || "Are you sure?") +
        "</p>" +
        '<div id="sc-acde-confirm-impact" aria-live="polite"></div>' +
        "</div>" +
        '<div class="sc-acde-dialog-ftr">' +
        '<button type="button" class="btn btn-secondary sc-acde-cancel-btn">' +
        escapeHtml(cancelLabel) +
        "</button>" +
        '<button type="button" class="btn btn-danger sc-acde-confirm-btn">' +
        escapeHtml(confirmLabel) +
        "</button>" +
        "</div>" +
        "</div>";

      document.body.appendChild(backdrop);

      var confirmBtn = backdrop.querySelector(".sc-acde-confirm-btn");
      var cancelBtn = backdrop.querySelector(".sc-acde-cancel-btn");
      var closeBtn = backdrop.querySelector(".btn-close");
      var impactBox = backdrop.querySelector("#sc-acde-confirm-impact");

      function cleanup() {
        document.removeEventListener("keydown", onKeyDown, true);
        if (backdrop.parentNode) backdrop.parentNode.removeChild(backdrop);
        if (prevFocus && typeof prevFocus.focus === "function") {
          try {
            prevFocus.focus();
          } catch (_e) {}
        }
        if (!settled) {
          settled = true;
          resolve(false);
        }
      }
      activeDialogCleanup = cleanup;

      function doCancel() {
        settled = true;
        closeActiveDialog();
        if (typeof opts.onCancel === "function") opts.onCancel();
        resolve(false);
      }

      function doConfirm() {
        settled = true;
        closeActiveDialog();
        if (typeof onConfirm === "function") onConfirm();
        resolve(true);
      }

      function onKeyDown(e) {
        if (e.key === "Escape") {
          e.preventDefault();
          doCancel();
        }
      }

      document.addEventListener("keydown", onKeyDown, true);
      cancelBtn.addEventListener("click", doCancel);
      closeBtn.addEventListener("click", doCancel);
      confirmBtn.addEventListener("click", doConfirm);
      backdrop.addEventListener("click", function (e) {
        if (e.target === backdrop) doCancel();
      });

      if (opts.fieldDeleteId && impactBox) {
        impactBox.innerHTML =
          '<div class="sc-acde-impact-box" role="status">Checking field deletion impact...</div>';
        fetch(
          "/acde-api/tools/field-impact-by-id/" +
            encodeURIComponent(opts.fieldDeleteId),
          { credentials: "same-origin" }
        )
          .then(function (r) {
            return r.ok ? r.json() : null;
          })
          .then(function (data) {
            if (data && data.ok && impactBox.isConnected) {
              impactBox.innerHTML = renderFieldImpactHtml(data);
            } else if (impactBox.isConnected) {
              impactBox.innerHTML = "";
            }
          })
          .catch(function () {
            if (impactBox.isConnected) impactBox.innerHTML = "";
          });
      }

      setTimeout(function () {
        try {
          confirmBtn.focus();
        } catch (_e) {}
      }, 0);
    });
  };

  window.scAcdeConfirmAsync = function (message, opts) {
    return window.scAcdeConfirm(message, null, opts);
  };

  /**
   * Helper for <form><button type="submit" onclick="return scAcdeConfirmSubmit(this, event, 'msg', useSpinner)">
   */
  window.scAcdeConfirmSubmit = function (btn, event, message, useSpinner) {
    if (event && typeof event.preventDefault === "function") {
      event.preventDefault();
    }
    var formEl = btn && btn.closest ? btn.closest("form") : null;
    var actionUrl = formEl ? formEl.getAttribute("action") || "" : "";
    var fieldMatch = actionUrl.match(/\/field\/delete\/(\d+)/);
    var opts = {};
    if (fieldMatch) {
      opts.fieldDeleteId = fieldMatch[1];
      opts.title = "Confirm Field Deletion";
      opts.confirmLabel = "Delete Field";
    }
    window.scAcdeConfirm(
      message || "Are you sure?",
      function () {
        if (useSpinner && typeof window.spin_action_link === "function") {
          try {
            window.spin_action_link(btn);
          } catch (_e) {}
        }
        if (formEl) {
          if (typeof formEl.requestSubmit === "function") {
            // Avoid re-triggering onclick on btn
            HTMLFormElement.prototype.submit.call(formEl);
          } else {
            formEl.submit();
          }
        }
      },
      opts
    );
    return false;
  };

  /**
   * Show an accessible in-page prompt dialog.
   * Supports BOTH Promise usage (`scAcdePrompt(msg).then(val => ...)`) and callback (`scAcdePrompt(msg, def, cb, opts)`).
   * @param {string} message
   * @param {string|function} [defaultValue]
   * @param {function|object} [onSubmit]
   * @param {object} [opts]
   * @returns {Promise<string|null>}
   */
  window.scAcdePrompt = function (message, defaultValue, onSubmit, opts) {
    if (typeof defaultValue === "function") {
      opts = onSubmit;
      onSubmit = defaultValue;
      defaultValue = "";
    } else if (defaultValue && typeof defaultValue === "object") {
      opts = defaultValue;
      defaultValue = "";
      onSubmit = null;
    } else if (onSubmit && typeof onSubmit === "object") {
      opts = onSubmit;
      onSubmit = null;
    }
    opts = opts || {};
    return new Promise(function (resolve) {
      closeActiveDialog();
      ensureModalStyles();

      var prevFocus = document.activeElement;
      var backdrop = document.createElement("div");
      backdrop.className = "sc-acde-backdrop";
      backdrop.setAttribute("data-acde-modal", "prompt");

      var title = opts.title || "Input Required";
      var submitLabel = opts.submitLabel || "OK";
      var cancelLabel = opts.cancelLabel || "Cancel";
      var settled = false;

      backdrop.innerHTML =
        '<div class="sc-acde-dialog" role="dialog" aria-modal="true" aria-labelledby="sc-acde-prompt-title">' +
        '<div class="sc-acde-dialog-hdr">' +
        '<h2 id="sc-acde-prompt-title">' +
        escapeHtml(title) +
        "</h2>" +
        '<button type="button" class="btn-close" aria-label="Close dialog"></button>' +
        "</div>" +
        '<form class="sc-acde-prompt-form">' +
        '<div class="sc-acde-dialog-body">' +
        '<label for="sc-acde-prompt-input" class="form-label">' +
        escapeHtml(message || "Enter value") +
        "</label>" +
        '<input id="sc-acde-prompt-input" type="text" class="form-control" value="' +
        escapeHtml(defaultValue || "") +
        '" />' +
        "</div>" +
        '<div class="sc-acde-dialog-ftr">' +
        '<button type="button" class="btn btn-secondary sc-acde-cancel-btn">' +
        escapeHtml(cancelLabel) +
        "</button>" +
        '<button type="submit" class="btn btn-primary sc-acde-submit-btn">' +
        escapeHtml(submitLabel) +
        "</button>" +
        "</div>" +
        "</form>" +
        "</div>";

      document.body.appendChild(backdrop);

      var inputEl = backdrop.querySelector("#sc-acde-prompt-input");
      var formEl = backdrop.querySelector(".sc-acde-prompt-form");
      var cancelBtn = backdrop.querySelector(".sc-acde-cancel-btn");
      var closeBtn = backdrop.querySelector(".btn-close");

      function cleanup() {
        document.removeEventListener("keydown", onKeyDown, true);
        if (backdrop.parentNode) backdrop.parentNode.removeChild(backdrop);
        if (prevFocus && typeof prevFocus.focus === "function") {
          try {
            prevFocus.focus();
          } catch (_e) {}
        }
        if (!settled) {
          settled = true;
          resolve(null);
        }
      }
      activeDialogCleanup = cleanup;

      function doCancel() {
        settled = true;
        closeActiveDialog();
        if (typeof opts.onCancel === "function") opts.onCancel();
        resolve(null);
      }

      function onKeyDown(e) {
        if (e.key === "Escape") {
          e.preventDefault();
          doCancel();
        }
      }

      document.addEventListener("keydown", onKeyDown, true);
      cancelBtn.addEventListener("click", doCancel);
      closeBtn.addEventListener("click", doCancel);
      backdrop.addEventListener("click", function (e) {
        if (e.target === backdrop) doCancel();
      });
      formEl.addEventListener("submit", function (e) {
        e.preventDefault();
        var val = inputEl.value;
        settled = true;
        closeActiveDialog();
        if (typeof onSubmit === "function") onSubmit(val);
        resolve(val);
      });

      setTimeout(function () {
        try {
          inputEl.focus();
          inputEl.select();
        } catch (_e) {}
      }, 0);
    });
  };

  window.scAcdePromptAsync = function (message, defaultValue, opts) {
    return window.scAcdePrompt(message, defaultValue || "", null, opts);
  };

  // 4. Universal libacde HTML <form> & same-origin MPA soft-navigation engine
  // libacde 0.1.3 does not perform native HTML <form method="post"> navigation, and
  // full-document reloads tear down the page + restart the backend (and reset in-memory
  // cookie jars in `acdev test`). Bridging same-origin forms & links through fetch() +
  // DOM/script swap keeps cookies, CSRF tokens, WebSocket, and backend alive cleanly.
  var loadedScripts = new Set();
  var loadedStyles = new Set();

  function normalizeAssetUrl(u) {
    try {
      var href = new URL(u, window.location.href).href;
      // Ignore rotating Saltcorn version_tag hash in /static_assets/<tag>/ so core scripts never double-load
      return href.replace(/\/static_assets\/[^/]+\//, "/static_assets/*/");
    } catch (_e) {
      return String(u || "");
    }
  }

  function seedLoadedAssets() {
    try {
      var scripts = document.querySelectorAll("script[src]");
      for (var i = 0; i < scripts.length; i++) {
        loadedScripts.add(normalizeAssetUrl(scripts[i].getAttribute("src")));
      }
      var links = document.querySelectorAll('link[rel="stylesheet"][href]');
      for (var j = 0; j < links.length; j++) {
        loadedStyles.add(normalizeAssetUrl(links[j].getAttribute("href")));
      }
    } catch (_e) {}
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", seedLoadedAssets);
  } else {
    seedLoadedAssets();
  }

  function isSameOriginUrl(urlStr) {
    try {
      var u = new URL(urlStr, window.location.href);
      return u.origin === window.location.origin;
    } catch (_e) {
      return false;
    }
  }

  function loadScriptTagSequential(origScript, parentNode) {
    return new Promise(function (resolve) {
      var src = origScript.getAttribute("src");
      if (src) {
        var absSrc = normalizeAssetUrl(src);
        if (loadedScripts.has(absSrc)) {
          if (origScript.parentNode) origScript.parentNode.removeChild(origScript);
          resolve();
          return;
        }
        var s = document.createElement("script");
        s.src = src;
        if (origScript.type) s.type = origScript.type;
        s.async = false;
        s.onload = function () {
          loadedScripts.add(absSrc);
          resolve();
        };
        s.onerror = function () {
          resolve();
        };
        if (origScript.parentNode) {
          origScript.parentNode.replaceChild(s, origScript);
        } else {
          (parentNode || document.head).appendChild(s);
        }
        return;
      }

      var code = origScript.textContent || "";
      if (!code.trim()) {
        if (origScript.parentNode) origScript.parentNode.removeChild(origScript);
        resolve();
        return;
      }
      var inline = document.createElement("script");
      if (origScript.type) inline.type = origScript.type;
      inline.textContent = code;
      try {
        if (origScript.parentNode) {
          origScript.parentNode.replaceChild(inline, origScript);
        } else {
          (parentNode || document.body).appendChild(inline);
        }
      } catch (err) {
        console.error("[acde-shims] Inline script execution error:", err);
      }
      resolve();
    });
  }

  async function applyFetchedHtml(html, targetUrl, pushHistory) {
    closeActiveDialog();
    seedLoadedAssets();

    if (typeof window.__scAcdeBeforeSwap === "function") {
      try {
        window.__scAcdeBeforeSwap();
      } catch (_e) {}
      window.__scAcdeBeforeSwap = null;
    }

    try {
      if (pushHistory && targetUrl && isSameOriginUrl(targetUrl)) {
        var nextU = new URL(targetUrl, window.location.href);
        var rel = nextU.pathname + nextU.search + nextU.hash;
        var curRel =
          window.location.pathname +
          window.location.search +
          window.location.hash;
        if (rel !== curRel) {
          window.history.pushState({ acdeSoftNav: true, url: rel }, "", rel);
        }
      }
    } catch (_e) {}

    var parser = new DOMParser();
    var doc = parser.parseFromString(html, "text/html");

    if (doc.title) {
      document.title = doc.title;
    }

    // Sync new stylesheets from fetched <head>
    var newLinks = doc.head
      ? doc.head.querySelectorAll('link[rel="stylesheet"][href]')
      : [];
    for (var i = 0; i < newLinks.length; i++) {
      var href = newLinks[i].getAttribute("href");
      var absHref = normalizeAssetUrl(href);
      if (href && !loadedStyles.has(absHref)) {
        var lnk = document.createElement("link");
        lnk.rel = "stylesheet";
        lnk.href = href;
        document.head.appendChild(lnk);
        loadedStyles.add(absHref);
      }
    }

    // Execute inline <head> scripts first (updates _sc_globalCsrf, _sc_version_tag, etc.)
    var headScripts = doc.head ? Array.from(doc.head.querySelectorAll("script")) : [];
    for (var h = 0; h < headScripts.length; h++) {
      var hs = headScripts[h];
      var hSrc = hs.getAttribute("src");
      if (hSrc) {
        var absHSrc = normalizeAssetUrl(hSrc);
        if (!loadedScripts.has(absHSrc)) {
          await loadScriptTagSequential(hs.cloneNode(true), document.head);
        }
      } else if ((hs.textContent || "").trim()) {
        var hInline = document.createElement("script");
        hInline.textContent = hs.textContent;
        document.head.appendChild(hInline);
        document.head.removeChild(hInline);
      }
    }

    // Extract all <script> tags from detached doc.body BEFORE assigning innerHTML
    // so libacde never double-executes already-loaded external scripts during innerHTML parsing.
    var extractedScripts = [];
    if (doc.body) {
      var rawBodyScripts = Array.from(doc.body.querySelectorAll("script"));
      for (var r = 0; r < rawBodyScripts.length; r++) {
        var origS = rawBodyScripts[r];
        var srcAttr = origS.getAttribute("src");
        if (srcAttr && loadedScripts.has(normalizeAssetUrl(srcAttr))) {
          if (origS.parentNode) origS.parentNode.removeChild(origS);
          continue;
        }
        var marker = doc.createElement("span");
        marker.setAttribute("data-sc-acde-script-slot", String(extractedScripts.length));
        marker.style.display = "none";
        extractedScripts.push({
          src: srcAttr || null,
          type: origS.getAttribute("type") || "",
          code: origS.textContent || "",
        });
        if (origS.parentNode) origS.parentNode.replaceChild(marker, origS);
      }
      document.body.id = doc.body.id || "";
      document.body.className = doc.body.className || "";
      document.body.innerHTML = doc.body.innerHTML;
    }

    // Execute extracted body scripts sequentially in DOM order (preserves document.currentScript)
    for (var b = 0; b < extractedScripts.length; b++) {
      var info = extractedScripts[b];
      var slot = document.querySelector('[data-sc-acde-script-slot="' + b + '"]');
      if (info.src) {
        var absSrc = normalizeAssetUrl(info.src);
        if (loadedScripts.has(absSrc)) {
          if (slot && slot.parentNode) slot.parentNode.removeChild(slot);
          continue;
        }
        await new Promise(function (resolve) {
          var s = document.createElement("script");
          s.src = info.src;
          if (info.type) s.type = info.type;
          s.async = false;
          s.onload = function () {
            loadedScripts.add(absSrc);
            resolve();
          };
          s.onerror = function () {
            resolve();
          };
          if (slot && slot.parentNode) slot.parentNode.replaceChild(s, slot);
          else document.body.appendChild(s);
        });
      } else if (info.code.trim()) {
        var inline = document.createElement("script");
        if (info.type) inline.type = info.type;
        inline.textContent = info.code;
        try {
          if (slot && slot.parentNode) slot.parentNode.replaceChild(inline, slot);
          else document.body.appendChild(inline);
        } catch (err) {
          console.error("[acde-shims] Inline script execution error:", err);
        }
      } else if (slot && slot.parentNode) {
        slot.parentNode.removeChild(slot);
      }
    }

    injectInAppNavBar();
    if (typeof window.apply_showif === "function") {
      try {
        window.apply_showif();
      } catch (_e) {}
    }
    try {
      window.scrollTo(0, 0);
    } catch (_e) {}
  }

  window.scAcdeNavigate = function (url, opts) {
    opts = opts || {};
    var push = opts.push !== false;
    var target = new URL(url, window.location.href);
    if (target.origin !== window.location.origin) {
      window.location.href = target.href;
      return Promise.resolve();
    }
    return fetch(target.href, {
      method: "GET",
      credentials: "same-origin",
      redirect: "follow",
    })
      .then(function (res) {
        var ct = (res.headers.get("content-type") || "").toLowerCase();
        if (!ct.includes("text/html")) {
          window.location.href = res.url || target.href;
          return null;
        }
        return res.text().then(function (html) {
          return applyFetchedHtml(html, res.url || target.href, push);
        });
      })
      .catch(function (err) {
        console.error("[acde-shims] Soft navigation failed:", err);
        window.location.href = target.href;
      });
  };

  function submitFormViaFetch(formEl, submitter) {
    if (!formEl || formEl.tagName !== "FORM") return;
    if (formEl.__scAcdeSubmitting) return;
    var rawAction = formEl.getAttribute("action") || window.location.href;
    if (rawAction.trim().toLowerCase().startsWith("javascript:")) return;
    if (!isSameOriginUrl(rawAction)) return;

    var method = (formEl.getAttribute("method") || "get").trim().toLowerCase();
    var actionUrl = new URL(rawAction, window.location.href).href;

    if (method === "get") {
      var fdGet = new FormData(formEl);
      if (submitter && submitter.name) {
        fdGet.append(submitter.name, submitter.value || "");
      }
      var qs = new URLSearchParams();
      fdGet.forEach(function (val, key) {
        if (typeof val === "string") qs.append(key, val);
      });
      var destUrl = new URL(actionUrl);
      destUrl.search = qs.toString();
      window.scAcdeNavigate(destUrl.pathname + destUrl.search + destUrl.hash, {
        push: true,
      });
      return;
    }

    formEl.__scAcdeSubmitting = true;
    var fd = new FormData(formEl);
    if (submitter && submitter.name) {
      fd.append(submitter.name, submitter.value || "");
    }
    // Fix "Back to referer" forms on libacde soft navigation (avoid missing/"undefined" _referer
    // and ensure embedded Edit views on a Page redirect back to that Page after submit).
    if (formEl.querySelector('input[name="_referer"]')) {
      var curRef = String(fd.get("_referer") || "").trim();
      var currentRel = window.location.pathname + window.location.search;
      if (
        !curRef ||
        curRef === "undefined" ||
        curRef === "null" ||
        window.location.pathname.indexOf("/page/") === 0
      ) {
        fd.set("_referer", currentRel);
      }
    }
    var enctype = (formEl.getAttribute("enctype") || "").toLowerCase();
    var hasFileInput = false;
    try {
      var fileInputs = formEl.querySelectorAll('input[type="file"]');
      for (var i = 0; i < fileInputs.length; i++) {
        if (fileInputs[i].files && fileInputs[i].files.length > 0) {
          hasFileInput = true;
          break;
        }
      }
    } catch (_e) {}

    var body;
    var headers = {};
    if (enctype === "multipart/form-data" || hasFileInput) {
      body = fd;
    } else {
      var params = new URLSearchParams();
      fd.forEach(function (val, key) {
        if (typeof val === "string") params.append(key, val);
      });
      body = params.toString();
      headers["Content-Type"] = "application/x-www-form-urlencoded;charset=UTF-8";
    }

    fetch(actionUrl, {
      method: method.toUpperCase(),
      body: body,
      headers: headers,
      credentials: "same-origin",
      redirect: "follow",
    })
      .then(function (res) {
        formEl.__scAcdeSubmitting = false;
        var ct = (res.headers.get("content-type") || "").toLowerCase();
        if (ct.includes("application/json")) {
          return res.json().then(function (data) {
            if (data && data.url) {
              return window.scAcdeNavigate(data.url, { push: true });
            } else if (typeof window.common_done === "function") {
              window.common_done(data);
            } else {
              return window.scAcdeNavigate(window.location.href, { push: false });
            }
          });
        }
        return res.text().then(function (html) {
          if (html && html.trim()) {
            return applyFetchedHtml(html, res.url || actionUrl, true);
          }
          return window.scAcdeNavigate(res.url || window.location.href, {
            push: true,
          });
        });
      })
      .catch(function (err) {
        formEl.__scAcdeSubmitting = false;
        console.error("[acde-shims] Form submission failed:", err);
        if (typeof window.reset_spinners === "function") {
          try {
            window.reset_spinners();
          } catch (_e) {}
        }
        if (typeof window.notifyAlert === "function") {
          window.notifyAlert({
            type: "danger",
            text: "Form submission failed: " + (err && err.message ? err.message : String(err)),
          });
        }
      });
  }

  // Intercept non-prevented DOM form submissions (runs after inline/jQuery handlers)
  document.addEventListener(
    "submit",
    function (e) {
      if (e.defaultPrevented) return;
      var formEl = e.target;
      if (!formEl || formEl.tagName !== "FORM") return;
      var rawAction = (formEl.getAttribute("action") || "").trim();
      if (rawAction.toLowerCase().startsWith("javascript:")) return;
      e.preventDefault();
      submitFormViaFetch(formEl, e.submitter || null);
    },
    false
  );

  // Patch programmatic HTMLFormElement.prototype.submit() (used by Builder #scbuildform, post_dropdown_item, etc.)
  try {
    if (
      typeof HTMLFormElement !== "undefined" &&
      HTMLFormElement.prototype &&
      typeof HTMLFormElement.prototype.submit === "function"
    ) {
      HTMLFormElement.prototype.submit = function () {
        submitFormViaFetch(this, null);
      };
    }
  } catch (_e) {}

  // Intercept same-origin <a> link clicks so navigation stays fast & cookie-safe in libacde
  document.addEventListener(
    "click",
    function (e) {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)
        return;
      var anchor =
        e.target && e.target.closest ? e.target.closest("a[href]") : null;
      if (!anchor) return;
      if (anchor.hasAttribute("download")) return;
      if (anchor.getAttribute("data-bs-toggle")) return;
      if (anchor.getAttribute("onclick")) return;
      var href = (anchor.getAttribute("href") || "").trim();
      if (!href || href.startsWith("#") || href.toLowerCase().startsWith("javascript:"))
        return;
      if (!isSameOriginUrl(href)) return;
      if (href.includes("/files/download/") || href.includes("/download-")) return;
      e.preventDefault();
      window.scAcdeNavigate(href, { push: true });
    },
    false
  );

  window.addEventListener("popstate", function () {
    window.scAcdeNavigate(
      window.location.pathname + window.location.search + window.location.hash,
      { push: false }
    );
  });

  // 5. Intercept same-origin target="_blank" links (fallback if capture runs first)
  document.addEventListener(
    "click",
    function (e) {
      var anchor =
        e.target && e.target.closest ? e.target.closest("a[target='_blank']") : null;
      if (!anchor) return;
      var href = anchor.getAttribute("href");
      if (!href) return;
      if (
        href.startsWith("/") ||
        href.startsWith(window.location.origin + "/")
      ) {
        e.preventDefault();
        window.scAcdeNavigate(href, { push: true });
      }
    },
    true
  );

  // 5. In-app navigation bar (Dopame OS windows have no browser address bar)
  function injectInAppNavBar() {
    if (document.getElementById("sc-acde-nav-bar")) return;
    var contentEl = document.getElementById("content");
    if (!contentEl) return; // skip auth/login minimal layouts without #content
    ensureModalStyles();

    var nav = document.createElement("nav");
    nav.id = "sc-acde-nav-bar";
    nav.className = "sc-acde-nav d-print-none";
    nav.setAttribute("aria-label", "In-app navigation");

    var currentPath =
      window.location.pathname + window.location.search + window.location.hash;

    nav.innerHTML =
      '<div class="d-flex align-items-center gap-1">' +
      '<button type="button" class="btn btn-outline-secondary btn-sm" id="sc-acde-nav-back" aria-label="Navigate back">Back</button>' +
      '<button type="button" class="btn btn-outline-secondary btn-sm" id="sc-acde-nav-fwd" aria-label="Navigate forward">Forward</button>' +
      '<a href="/" class="btn btn-outline-secondary btn-sm" aria-label="Go to Home">Home</a>' +
      '<a href="/table" class="btn btn-outline-secondary btn-sm">Tables</a>' +
      '<a href="/viewedit" class="btn btn-outline-secondary btn-sm">Views</a>' +
      '<a href="/pageedit" class="btn btn-outline-secondary btn-sm">Pages</a>' +
      '<a href="/acde-tools" class="btn btn-outline-primary btn-sm" aria-label="Open Dopame Tools">Dopame Tools</a>' +
      "</div>" +
      '<form id="sc-acde-goto-form" role="search" aria-label="Open internal path">' +
      '<label for="sc-acde-goto-input" class="visually-hidden">Open path</label>' +
      '<input id="sc-acde-goto-input" type="text" class="form-control form-control-sm" aria-label="Open path" placeholder="/page/... or /view/..." value="' +
      escapeHtml(currentPath) +
      '" />' +
      '<button type="submit" class="btn btn-primary btn-sm" aria-label="Open entered path">Go</button>' +
      "</form>";

    contentEl.insertBefore(nav, contentEl.firstChild);

    var backBtn = nav.querySelector("#sc-acde-nav-back");
    var fwdBtn = nav.querySelector("#sc-acde-nav-fwd");
    var gotoForm = nav.querySelector("#sc-acde-goto-form");
    var gotoInput = nav.querySelector("#sc-acde-goto-input");

    if (backBtn)
      backBtn.addEventListener("click", function () {
        window.history.back();
      });
    if (fwdBtn)
      fwdBtn.addEventListener("click", function () {
        window.history.forward();
      });
    if (gotoForm && gotoInput) {
      gotoForm.addEventListener("submit", function (e) {
        e.preventDefault();
        var raw = (gotoInput.value || "").trim();
        if (!raw) return;
        if (raw.startsWith(window.location.origin)) {
          raw = raw.slice(window.location.origin.length) || "/";
        }
        if (!raw.startsWith("/")) raw = "/" + raw;
        window.scAcdeNavigate(raw, { push: true });
      });
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", injectInAppNavBar);
  } else {
    injectInAppNavBar();
  }
})();
