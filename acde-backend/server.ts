/**
 * Dopame OS (acdev) backend entry for Saltcorn.
 *
 * Boot sequence (env MUST be initialized BEFORE dynamically importing Saltcorn modules,
 * because @saltcorn/data/db reads process.env at module evaluation time):
 * 1. Resolve ACDE_APP_DATA and atomically load/generate session + JWT secrets in config.json.
 * 2. Configure SQLite path (bun:sqlite), file store, airgap/offline flags, and ACDE_WEB_ROOT.
 * 3. Dynamically import Saltcorn modules, register bundled migrations, locales, and fixed plugins
 *    (@saltcorn/base-plugin, @saltcorn/sbadmin2) — zero runtime npm install.
 * 4. Auto-initialize or migrate SQLite schema idempotently on cold start.
 * 5. Launch single-process Express + Socket.IO server listening on PORT (hijacked by acde-listen.js).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

function loadOrCreateSecrets(dataDir: string): {
  SALTCORN_SESSION_SECRET: string;
  SALTCORN_JWT_SECRET: string;
} {
  fs.mkdirSync(dataDir, { recursive: true });
  const cfgPath = path.join(dataDir, "config.json");

  // Exclusive creation (`wx`) on first boot prevents concurrent backend startups
  // from racing and overwriting each other's session/JWT signing secrets.
  if (!fs.existsSync(cfgPath)) {
    const initial = {
      SALTCORN_SESSION_SECRET: crypto.randomBytes(32).toString("hex"),
      SALTCORN_JWT_SECRET: crypto.randomBytes(64).toString("hex"),
    };
    try {
      fs.writeFileSync(cfgPath, JSON.stringify(initial, null, 2) + "\n", {
        encoding: "utf8",
        mode: 0o600,
        flag: "wx",
      });
      return initial;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") {
        throw err;
      }
      // Another process created config.json first; fall through and read it.
    }
  }

  let cfg: Record<string, string> = {};
  const raw = fs.readFileSync(cfgPath, "utf8");
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Corrupted Saltcorn config.json at ${cfgPath}`);
  }
  cfg = parsed;

  let dirty = false;
  if (!cfg.SALTCORN_SESSION_SECRET) {
    cfg.SALTCORN_SESSION_SECRET = crypto.randomBytes(32).toString("hex");
    dirty = true;
  }
  if (!cfg.SALTCORN_JWT_SECRET) {
    cfg.SALTCORN_JWT_SECRET = crypto.randomBytes(64).toString("hex");
    dirty = true;
  }

  if (dirty) {
    const tmpPath = `${cfgPath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(cfg, null, 2) + "\n", {
      encoding: "utf8",
      mode: 0o600,
    });
    fs.renameSync(tmpPath, cfgPath);
  }

  return {
    SALTCORN_SESSION_SECRET: cfg.SALTCORN_SESSION_SECRET,
    SALTCORN_JWT_SECRET: cfg.SALTCORN_JWT_SECRET,
  };
}

function resolveWebRoot(): string {
  const candidates = [
    path.resolve(import.meta.dir, "../../web"),
    path.resolve(import.meta.dir, "../web"),
    path.resolve(import.meta.dir, "../public"),
    path.resolve(process.cwd(), "public"),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "static"))) {
      return dir;
    }
  }
  return candidates[0];
}

async function main() {
  const dataDir =
    process.env.ACDE_APP_DATA || path.join(process.cwd(), ".saltcorn-data");
  const filesDir = path.join(dataDir, "files");
  const dbPath = path.join(dataDir, "saltcorndb.sqlite");
  fs.mkdirSync(filesDir, { recursive: true });

  const secrets = loadOrCreateSecrets(dataDir);
  const webRoot = resolveWebRoot();

  // Configure Saltcorn environment BEFORE importing @saltcorn/data/db
  if (!process.env.ACDE_APP_ID) {
    process.env.ACDE_APP_ID = "saltcorn";
  }
  process.env.FORCE_SQLITE = "true";
  process.env.SQLITE_FILEPATH = dbPath;
  process.env.SALTCORN_FILE_STORE = filesDir;
  process.env.SALTCORN_SESSION_SECRET = secrets.SALTCORN_SESSION_SECRET;
  process.env.SALTCORN_JWT_SECRET = secrets.SALTCORN_JWT_SECRET;
  process.env.SALTCORN_DISABLE_UPGRADE = "1";
  process.env.SALTCORN_NWORKERS = "1";
  process.env.ACDE_WEB_ROOT = webRoot;
  process.env.SALTCORN_FIXED_CONFIGURATION = JSON.stringify({
    airgap: true,
    force_secure_cookies: false,
    cookie_samesite: "Lax",
    base_url: "http://acde.local/",
    pwa_enabled: false,
    enable_push_notify: false,
  });

  // Dynamic imports after env setup
  const [
    migrateMod,
    migRegistryMod,
    pluginInstallerMod,
    basePluginMod,
    sbadmin2Mod,
    localesRegistryMod,
    dbMod,
    stateMod,
    utilsDataMod,
    pluginModelMod,
    appMod,
    passportMod,
    socketioMod,
  ] = await Promise.all([
    import("@saltcorn/data/migrate"),
    import("./migrations_registry.js"),
    import("@saltcorn/plugins-loader/plugin_installer"),
    import("@saltcorn/base-plugin"),
    import("@saltcorn/sbadmin2"),
    import("./locales_registry.js"),
    import("@saltcorn/data/db"),
    import("@saltcorn/data/db/state"),
    import("@saltcorn/data/utils"),
    import("@saltcorn/data/models/plugin"),
    import("@saltcorn/server/app"),
    import("passport"),
    import("socket.io"),
  ]);

  const db = dbMod.default;
  const { getState } = stateMod;
  const { setBundledMigrations, migrate } = migrateMod;
  const { registerFixedPlugins, default: PluginInstaller } = pluginInstallerMod as any;
  const Plugin = (pluginModelMod as any).default ?? pluginModelMod;
  const getApp = appMod.default;
  const { setBundledLocales, getSessionStore } = appMod as any;

  // Wire bundled runtime refs so utils.ts never invokes runtime createRequire("./db/...")
  if (typeof (utilsDataMod as any).registerUtilsRuntimeRefs === "function") {
    (utilsDataMod as any).registerUtilsRuntimeRefs(db, stateMod);
  }

  // Register static bundled migrations, locales, and offline built-in plugins
  setBundledMigrations(migRegistryMod.bundledMigrations as any);
  setBundledLocales(localesRegistryMod.bundledLocales);
  const fixedPlugins = {
    "@saltcorn/base-plugin": {
      plugin_module: (basePluginMod as any).default ?? basePluginMod,
      location: path.join(webRoot, "plugins", "base-plugin"),
    },
    "@saltcorn/sbadmin2": {
      plugin_module: (sbadmin2Mod as any).default ?? sbadmin2Mod,
      location: path.join(webRoot, "plugins", "sbadmin2"),
    },
  };
  registerFixedPlugins(fixedPlugins);
  Plugin.registerFixedPlugins(fixedPlugins);
  if (PluginInstaller) Plugin.setPluginInstaller(PluginInstaller);

  // Initialize or migrate SQLite schema idempotently.
  // Verify ALL baseline tables exist so an interrupted first boot cleanly resets instead of bricking.
  const BASELINE_TABLES = [
    "_sc_migrations",
    "_sc_plugins",
    "_sc_config",
    "_sc_tables",
    "users",
    "_sc_roles",
  ];
  const existingTables = await db.listTables();
  const tableNames = new Set(existingTables.map((t: any) => t.name));
  const hasAllBaseline = BASELINE_TABLES.every((t) => tableNames.has(t));
  if (!hasAllBaseline) {
    if (existingTables.length > 0) {
      console.warn(
        "[saltcorn] Incomplete baseline schema detected from interrupted first boot; resetting cleanly."
      );
      await db.reset(false);
    } else {
      console.log("[saltcorn] Initializing fresh SQLite schema in", dbPath);
      await db.reset(true);
    }
  } else {
    await migrate();
    await getState()!.refresh(true);
  }

  // Ensure single-process in-memory worker message handler is wired cleanly
  const state = getState()!;
  state.sendMessageToWorkers = (msg: any) => {
    if (msg?.refresh && typeof state.refresh === "function") {
      state.refresh(true).catch(() => {});
    }
  };

  const app = await getApp({});

  // Verify offline built-in plugins registered cleanly before serving requests
  if (
    !state.viewtemplates?.List ||
    !state.viewtemplates?.Edit ||
    !state.layouts?.sbadmin2
  ) {
    throw new Error(
      `Built-in Saltcorn plugins failed to register: viewtemplates=${Object.keys(
        state.viewtemplates || {}
      ).join(",")}, layouts=${Object.keys(state.layouts || {}).join(",")}`
    );
  }
  const server = http.createServer(app);
  const timeout = +state.getConfig("timeout", 120);
  server.setTimeout(timeout * 1000);

  // Attach Socket.IO for dynamic updates / collaborative features (aligned with serve.js:901-980)
  let ioServer: any = null;
  try {
    const View = ((await import("@saltcorn/data/models/view")) as any).default;
    const io = new socketioMod.Server({ transports: ["websocket"] });
    io.attach(server);
    ioServer = io;
    const passport = (passportMod as any).default ?? passportMod;
    const sessionMiddleware = getSessionStore(900);
    const passportInit = passport.initialize();
    const passportSession = passport.authenticate(["session"]);
    const wrap = (mw: any) => (socket: any, next: any) =>
      mw(socket.request, {}, next);
    for (const ns of ["/", "/datastream"]) {
      io.of(ns).use(wrap(sessionMiddleware));
      io.of(ns).use(wrap(passportInit));
      io.of(ns).use(wrap(passportSession));
    }
    state.setRoomEmitter(
      (tenant: string, viewname: string, room_id: any, msg: any) => {
        io.of("/").to(`${tenant}_${viewname}_${room_id}`).emit("message", msg);
      }
    );
    state.setLogEmitter?.((tenant: string, level: number, msg: string) => {
      io.of("/")
        .to(`_logs_${tenant}_`)
        .emit("log_msg", { text: msg, time: Date.now(), level });
    });
    state.setRestoreEmitter?.((_tenant: string, jobId: string, data: any) => {
      io.of("/").to(`_restore_${jobId}_`).emit("restore_progress", data);
    });
    state.setCollabEmitter?.(
      (tenant: string, type: string, data: any, viewname: string) => {
        io.of("/").to(`_${tenant}_collab_room_${viewname}_`).emit(type, data);
      }
    );
    state.setDynamicUpdateEmitter?.(
      (tenant: string, data: any, userIds: any) => {
        if (userIds === null) {
          io.of("/")
            .to(`_${tenant}_public_dynamic_update_room`)
            .emit("dynamic_update", data);
        } else if (Array.isArray(userIds)) {
          for (const userId of userIds) {
            io.of("/")
              .to(`_${tenant}:${userId}_dynamic_update_room`)
              .emit("dynamic_update", data);
          }
        } else if (userIds === undefined) {
          io.of("/")
            .to(`_${tenant}_dynamic_update_room`)
            .emit("dynamic_update", data);
        }
      }
    );
    io.of("/").on("connection", (socket: any) => {
      const ten = db.connectObj.default_schema || "public";
      socket.on("join_room", ([viewname, room_id]: [string, any]) => {
        try {
          const view = View.findOne({ name: viewname });
          if (view?.viewtemplateObj?.authorize_join) {
            view.viewtemplateObj
              .authorize_join(view, room_id, socket.request.user)
              .then((authorized: boolean) => {
                if (authorized) socket.join(`${ten}_${viewname}_${room_id}`);
              })
              .catch(() => {});
          } else {
            socket.join(`${ten}_${viewname}_${room_id}`);
          }
        } catch (err: any) {
          state.log(1, `Socket join_room error: ${err?.stack || err}`);
        }
      });
      socket.on("join_restore_room", (jobId: string, callback?: Function) => {
        if (typeof jobId === "string" && /^[0-9a-f-]{36}$/i.test(jobId)) {
          socket.join(`_restore_${jobId}_`);
          if (typeof callback === "function") callback({ ok: true });
        }
      });
      socket.on("join_dynamic_update_room", () => {
        const uid = socket.request.user?.id;
        if (uid) {
          socket.join(`_${ten}_dynamic_update_room`);
          socket.join(`_${ten}:${uid}_dynamic_update_room`);
        } else {
          socket.join(`_${ten}_public_dynamic_update_room`);
        }
      });
    });
  } catch (err: any) {
    console.warn("[saltcorn] Socket.IO setup skipped:", err?.message || err);
  }

  const port = Number(process.env.PORT || 3000);
  server.listen(port, () => {
    console.log(
      `[saltcorn] Listening on port ${port} (data=${dataDir}, web=${webRoot})`
    );
  });

  // Graceful shutdown well within Dopame OS's 3s SIGTERM -> SIGKILL budget:
  // Stop accepting new connections, close idle sockets, force-drain after 800ms,
  // checkpoint WAL and close both main + session SQLite databases cleanly.
  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    let dbClosed = false;
    const finishShutdown = async () => {
      if (dbClosed) return;
      dbClosed = true;
      try {
        await db.close();
      } catch {
        // ignore close errors
      }
      process.exit(0);
    };

    try {
      ioServer?.close?.();
    } catch {
      // ignore io close errors
    }
    server.close(() => {
      finishShutdown();
    });
    if (typeof (server as any).closeIdleConnections === "function") {
      (server as any).closeIdleConnections();
    }
    setTimeout(() => {
      if (typeof (server as any).closeAllConnections === "function") {
        (server as any).closeAllConnections();
      }
      finishShutdown();
    }, 800).unref();
    setTimeout(() => process.exit(0), 2200).unref();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

process.on("unhandledRejection", (reason) => {
  console.error("[saltcorn] Unhandled promise rejection:", reason);
});

main().catch((err) => {
  console.error("[saltcorn] Fatal startup error:", err);
  process.exit(1);
});
