/* Dopame OS Supervisor Callable Actions bridge for Saltcorn.
 * Registers 5 core-feature actions with `acde:actions` when available in the runtime
 * (using runtime-computed dynamic import so `acdev 0.1.3` check/build passes cleanly today)
 * and exposes `window.__saltcornAcdeActions` for local inspection and E2E verification.
 */
(function () {
"use strict";

const ACTION_SPECS = [
  {
    name: "create_table_with_fields",
    endpoint: "/acde-api/actions/create_table_with_fields",
    validate(args) {
      if (!args || typeof args !== "object") return "Arguments object is required";
      const tbl = args.tableName || args.name;
      if (typeof tbl !== "string" || !tbl.trim())
        return "tableName (non-empty string) is required";
      if (args.fields !== undefined && !Array.isArray(args.fields))
        return "fields must be an array";
      return null;
    },
  },
  {
    name: "create_table_views",
    endpoint: "/acde-api/actions/create_table_views",
    validate(args) {
      if (!args || typeof args !== "object") return "Arguments object is required";
      if (typeof args.tableName !== "string" || !args.tableName.trim())
        return "tableName (non-empty string) is required";
      return null;
    },
  },
  {
    name: "compose_page_with_views",
    endpoint: "/acde-api/actions/compose_page_with_views",
    validate(args) {
      if (!args || typeof args !== "object") return "Arguments object is required";
      if (typeof args.pageName !== "string" || !args.pageName.trim())
        return "pageName (non-empty string) is required";
      if (!Array.isArray(args.views) || args.views.length === 0)
        return "views must be a non-empty array of view names";
      return null;
    },
  },
  {
    name: "insert_table_record",
    endpoint: "/acde-api/actions/insert_table_record",
    validate(args) {
      if (!args || typeof args !== "object") return "Arguments object is required";
      if (typeof args.tableName !== "string" || !args.tableName.trim())
        return "tableName (non-empty string) is required";
      const rec = args.row || args.record;
      if (!rec || typeof rec !== "object" || Array.isArray(rec))
        return "row object is required";
      return null;
    },
  },
  {
    name: "query_table_records",
    endpoint: "/acde-api/actions/query_table_records",
    validate(args) {
      if (args !== undefined && (typeof args !== "object" || args === null))
        return "Arguments must be an object";
      return null;
    },
  },
];

async function invokeAction(spec, args, call) {
  const validationError = spec.validate(args || {});
  if (validationError) {
    return { error: { code: "bad_args", message: validationError } };
  }
  try {
    if (call && typeof call.progress === "function") {
      call.progress(0.2, `Running ${spec.name}...`);
    }
    const headers = {
      "Content-Type": "application/json",
    };
    if (typeof window !== "undefined" && window._sc_globalCsrf) {
      headers["CSRF-Token"] = window._sc_globalCsrf;
    }
    const res = await fetch(spec.endpoint, {
      method: "POST",
      credentials: "same-origin",
      headers,
      body: JSON.stringify(args || {}),
      signal: call ? call.signal : undefined,
    });
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    const text = await res.text();
    let payload = null;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch (_e) {
      payload = null;
    }
    if (!res.ok) {
      return {
        error: {
          code: (payload && payload.code) || `http_${res.status}`,
          message:
            (payload && (payload.error || payload.message)) ||
            text ||
            `Request failed with status ${res.status}`,
        },
      };
    }
    if (!ct.includes("application/json") || payload === null || typeof payload !== "object") {
      return {
        error: {
          code: "invalid_response",
          message: `Expected JSON response from ${spec.endpoint} (received ${ct || "unknown content-type"}; ensure you are signed in as admin)`,
        },
      };
    }
    if (payload.error) {
      return {
        error: {
          code: payload.code || "failed",
          message: String(payload.error),
        },
      };
    }
    if (call && typeof call.progress === "function") {
      call.progress(1, `Completed ${spec.name}`);
    }
    return {
      ok: true,
      output: payload.output !== undefined ? payload.output : payload,
    };
  } catch (err) {
    return {
      error: {
        code: "failed",
        message: err && err.message ? err.message : String(err),
      },
    };
  }
}

const handlerMap = {};
for (const spec of ACTION_SPECS) {
  handlerMap[spec.name] = (args, call) => invokeAction(spec, args, call);
}

const bridge = {
  names: ACTION_SPECS.map((s) => s.name),
  registeredWithRuntime: false,
  async invoke(name, args, call) {
    const fn = handlerMap[name];
    if (!fn) {
      return {
        error: { code: "not_found", message: `Unknown action: ${name}` },
      };
    }
    return fn(args, call);
  },
};

if (typeof window !== "undefined") {
  window.__saltcornAcdeActions = bridge;
}

// Register with Dopame OS `acde:actions` using runtime-computed specifier so bundlers don't constant-fold it
(async () => {
  try {
    const moduleSpecifier = ["acde", "actions"].join(":");
    const mod = await import(/* @vite-ignore */ moduleSpecifier);
    const actionsApi = mod && (mod.actions || mod.default);
    if (actionsApi && typeof actionsApi.handle === "function") {
      for (const spec of ACTION_SPECS) {
        actionsApi.handle(spec.name, handlerMap[spec.name]);
      }
      bridge.registeredWithRuntime = true;
    }
  } catch (err) {
    const msg = err && err.message ? String(err.message) : "";
    if (!/not a system module|is not given to|cannot find|failed to resolve|unrecognized|not supported/i.test(msg)) {
      console.warn("[acde-actions] registration skipped:", err);
    }
  }
})();
})();
