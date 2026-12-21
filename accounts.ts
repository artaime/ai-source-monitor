import {
  createHash,
  randomBytes,
  randomUUID,
  scrypt,
  timingSafeEqual,
} from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { openStore } from "./store.ts";

type Store = ReturnType<typeof openStore>;
type User = { id: string; username: string; space: string };
declare module "fastify" {
  interface FastifyRequest {
    store: Store;
    accountId: string;
  }
}

function passwordHash(password: string, salt: Uint8Array) {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(
      password,
      salt,
      32,
      { N: 131072, r: 8, p: 1, maxmem: 160 * 1024 * 1024 },
      (error, hash) => (error ? reject(error) : resolve(hash)),
    );
  });
}
const digest = (token: string) =>
  createHash("sha256").update(token).digest("hex");
const lifetime = 7 * 86400;

export function accounts(app: FastifyInstance, path: string, port: number) {
  const memory = path === ":memory:";
  const db = new DatabaseSync(memory ? path : path + ".accounts.sqlite");
  db.exec(`
    CREATE TABLE IF NOT EXISTS accounts(
      id TEXT PRIMARY KEY, username TEXT NOT NULL, login TEXT UNIQUE NOT NULL,
      salt BLOB NOT NULL, hash BLOB NOT NULL, space TEXT UNIQUE NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions(
      digest TEXT PRIMARY KEY, account TEXT NOT NULL REFERENCES accounts(id), expires INTEGER NOT NULL);
  `);
  const spaces = new Map<string, Store>();
  function open(space: string, creating = false) {
    if (spaces.has(space)) return;
    const file =
      memory || space === "main" ? path : path + "." + space + ".sqlite";
    if (!memory && !creating && !existsSync(file))
      throw Error("个人空间数据库缺失，请检查备份");
    spaces.set(space, openStore(file));
  }
  for (const row of db.prepare("SELECT space FROM accounts").all())
    open(String(row.space));

  // 保留原库的后台任务，注册不能接管已存在的数据库。
  if (!memory && existsSync(path)) open("main");
  app.addHook("onClose", async () => {
    for (const store of spaces.values()) store.close();
    db.close();
  });

  const cookie = "radar_" + port + "=";
  const flags = "; Path=/; HttpOnly; SameSite=Strict; Max-Age=";
  function sessionKey(req: FastifyRequest) {
    const token = req.headers.cookie
      ?.split(/;\s*/)
      .find((c) => c.startsWith(cookie));
    return digest(token?.slice(cookie.length) ?? "");
  }
  function current(req: FastifyRequest) {
    return db
      .prepare(
        `SELECT a.id,a.username,a.space FROM accounts a
      JOIN sessions s ON s.account=a.id WHERE s.digest=? AND s.expires>?`,
      )
      .get(sessionKey(req), Date.now()) as User | undefined;
  }
  app.decorateRequest("store");
  app.decorateRequest("accountId", "");
  app.addHook("onRequest", async (req, res) => {
    const route = req.routeOptions.url ?? "";
    if (route.startsWith("/auth/") || route.startsWith("/api/"))
      res.header("Cache-Control", "no-store");
    if (!route.startsWith("/api/") && route !== "/auth/logout") return;
    const user = current(req);
    const expected = req.headers["x-radar-account"];
    if (!user || (expected !== undefined && expected !== user.id))
      return res.code(401).send({ message: "请重新登录" });
    req.store = spaces.get(user.space)!;
    req.accountId = user.id;
  });
  app.get("/auth/me", (req) => {
    const user = current(req);
    return {
      user: user ? { id: user.id, username: user.username } : null,
    };
  });
  app.post("/auth/logout", (req, res) => {
    db.prepare("DELETE FROM sessions WHERE digest=?").run(sessionKey(req));
    res.header("Set-Cookie", cookie + flags + "0");
    return { ok: true };
  });

  const attempts = new Map<string, number[]>();
  let hashing = 0;
  type Credentials = { username: string; password: string };
  app.post<{ Body: Credentials; Params: { action: string } }>(
    "/auth/:action",
    async (req, res) => {
      const register = req.params.action === "register";
      if (!register && req.params.action !== "login")
        return res.code(404).send();
      const { username, password } = req.body ?? {};
      const name =
        typeof username === "string" ? username.trim().normalize("NFKC") : "";
      if (!/^[\p{L}\p{N}_.-]{2,32}$/u.test(name))
        return res
          .code(400)
          .send({
            message:
              "用户名需为 2–32 位，可使用中文、字母、数字、点、下划线或短横线",
          });
      if (
        typeof password !== "string" ||
        password.length < 8 ||
        password.length > 128 ||
        !password.trim()
      )
        return res
          .code(400)
          .send({ message: "密码需为 8–128 位，不能全为空格" });
      const now = Date.now();
      const recent = (attempts.get(req.ip) ?? []).filter(
        (t) => now - t < 60000,
      );
      if (recent.length >= 12 || hashing >= 2)
        return res.code(429).send({ message: "尝试过于频繁，请稍后再试" });
      attempts.set(req.ip, [...recent, now]);
      const login = name.toLowerCase();
      const row = db.prepare("SELECT * FROM accounts WHERE login=?").get(login);
      const salt = (row?.salt as Uint8Array) ?? randomBytes(16);
      hashing++;
      const hash = await passwordHash(password, salt).finally(() => hashing--);
      let id = String(row?.id);
      if (register) {
        if (db.prepare("SELECT 1 FROM accounts WHERE login=?").get(login))
          return res
            .code(409)
            .send({ message: "该用户名已注册，请登录或更换用户名" });
        id = randomUUID();
        const space = spaces.has("main") ? id : "main";
        open(space, true);
        db.prepare(
          "INSERT INTO accounts(id,username,login,salt,hash,space) VALUES(?,?,?,?,?,?)",
        ).run(id, name, login, salt, hash, space);
      } else if (!row || !timingSafeEqual(hash, row.hash as Uint8Array)) {
        return res.code(401).send({ message: "用户名或密码错误" });
      }
      const token = randomBytes(32).toString("hex");
      db.prepare("DELETE FROM sessions WHERE expires<=? OR digest=?").run(
        Date.now(),
        sessionKey(req),
      );
      db.prepare("INSERT INTO sessions VALUES(?,?,?)").run(
        digest(token),
        id,
        Date.now() + lifetime * 1000,
      );
      res.header("Set-Cookie", cookie + token + flags + lifetime);
      return { ok: true };
    },
  );
  return spaces;
}
