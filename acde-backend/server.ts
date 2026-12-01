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
  let cfg: Record<string, string> = {};
  if (fs.existsSync(cfgPath)) {
    const raw = fs.readFileSync(cfgPath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`Corrupted Saltcorn config.json at ${cfgPath}`);
    }
    cfg = parsed;
  }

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
    const tmpPath = `${cfgPath}.${process.pid}.tmp`;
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

  // Initialize or migrate SQLite schema idempotently (check _sc_migrations so existing DB is never reset)
  const existingTables = await db.listTables();
  const hasCoreSchema = existingTables.some(
    (t: any) => t.name === "_sc_migrations"
  );
  if (!hasCoreSchema) {
    console.log("[saltcorn] Initializing fresh SQLite schema in", dbPath);
    await db.reset(true);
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

  // Attach Socket.IO for dynamic updates / collaborative features
  try {
    const io = new socketioMod.Server({ transports: ["websocket"] });
    io.attach(server);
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
    state.setRoomEmitter((tenant: string, room: string, msg: any) => {
      io.of("/").to(room).emit("message", msg);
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

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    server.close(async () => {
      try {
        await db.close();
      } catch {
        // ignore close errors
      }
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 2500).unref();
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
