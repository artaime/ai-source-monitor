import { useEffect, useState, type ReactNode } from "react";
import { LogOut, Radar, UserRound } from "lucide-react";

type User = { id: string; username: string };
const changes = new BroadcastChannel("radar-account");
changes.onmessage = () => location.reload();
let account = "";

export function storageKey(key: string) {
  return key + ":" + account;
}

export async function apiFetch(path: string, init?: RequestInit) {
  // 其他标签页切换账号后，旧页面不能把操作提交到新账号。
  const headers = new Headers(init?.headers);
  headers.set("X-Radar-Account", account);
  const response = await fetch(path, { ...init, headers });
  if (response.status === 401) {
    location.reload();
    throw Error("请重新登录");
  }
  return response;
}

function changed() {
  changes.postMessage("changed");
  location.reload();
}

export function AccountBar({ username }: { username: string }) {
  const [busy, wait] = useState(false);
  const [error, warn] = useState("");
  async function logout() {
    wait(true);
    try {
      const r = await apiFetch("/auth/logout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      if (!r.ok) throw Error();
      changed();
    } catch {
      warn("退出失败，请重试");
      wait(false);
    }
  }
  return (
    <div className="accountBar">
      <UserRound />
      <div>
        <span title={username}>{username}</span>
        <small>个人空间</small>
      </div>
      <button
        disabled={busy}
        onClick={logout}
        aria-label="退出登录"
        title="退出登录"
      >
        <LogOut />
        退出
      </button>
      {error && <small role="alert">{error}</small>}
    </div>
  );
}

export function AccountGate({
  children,
}: {
  children: (user: User) => ReactNode;
}) {
  const [user, setUser] = useState<User | null>();
  const [register, switchMode] = useState(false);
  const [busy, wait] = useState(false);
  const [error, warn] = useState("");
  useEffect(() => {
    fetch("/auth/me")
      .then(async (r) => {
        if (!r.ok) throw Error();
        const data = await r.json();
        account = data.user?.id ?? "";
        setUser(data.user);
      })
      .catch(() => warn("无法连接服务，请检查服务是否启动。"));
  }, []);
  if (user) return children(user);
  if (user === undefined)
    return (
      <div className="loginPage">
        {error ? (
          <button onClick={() => location.reload()}>{error} 点击重试</button>
        ) : (
          "正在连接…"
        )}
      </div>
    );

  async function submit(form: HTMLFormElement) {
    const f = new FormData(form);
    const password = f.get("password");
    if (register && f.get("confirm") !== password)
      return warn("两次输入的密码不一致");
    wait(true);
    warn("");
    try {
      const r = await fetch(register ? "/auth/register" : "/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: f.get("username"),
          password,
        }),
      });
      if (!r.ok) {
        warn((await r.json()).message || "请稍后再试");
        wait(false);
        return;
      }
      changed();
    } catch {
      warn("连接失败，请稍后再试");
      wait(false);
    }
  }
  return (
    <div className="loginPage">
      <div className="loginBox">
        <div className="loginBrand">
          <Radar /> AI信源监测平台
        </div>
        <form
          key={String(register)}
          onSubmit={(e) => {
            e.preventDefault();
            void submit(e.currentTarget);
          }}
        >
          <h1>{register ? "创建个人空间" : "登录个人空间"}</h1>
          <label>
            用户名
            <input
              name="username"
              required
              maxLength={32}
              autoComplete="username"
              placeholder={
                register ? "2–32 位中文、字母、数字或 . _ -" : "请输入用户名"
              }
            />
          </label>
          <label>
            密码
            <input
              name="password"
              type="password"
              autoComplete={register ? "new-password" : "current-password"}
              placeholder={register ? "至少 8 位" : "请输入密码"}
              required
              maxLength={128}
            />
          </label>
          {register && (
            <label>
              确认密码
              <input
                name="confirm"
                type="password"
                autoComplete="new-password"
                placeholder="再次输入密码"
                required
                maxLength={128}
              />
            </label>
          )}
          {error && <p role="alert">{error}</p>}
          <button type="submit" className="primary" disabled={busy}>
            {busy ? "请稍候…" : register ? "注册并登录" : "登录"}
          </button>
          <div className="loginSwitch">
            {register ? "已有账号？" : "还没有账号？"}
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                switchMode(!register);
                warn("");
              }}
            >
              {register ? "返回登录" : "注册账号"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
