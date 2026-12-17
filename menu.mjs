import { readFileSync, writeFileSync, renameSync, unlinkSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { parseEnv } from "node:util";
import { resolve } from "node:path";

const fields = ["ZLHUB_BASE_URL", "ZLHUB_MODEL", "ZLHUB_API_KEY", "PORT", "RADAR_DB"];
function readEnv() {
  try { return readFileSync(".env", "utf8"); }
  catch (e) { if (e.code === "ENOENT") return ""; throw e; }
}

function updateEnv(text, key, value) {
  if (!/^\w+$/.test(key) || /[\r\n\0]/.test(value)) throw Error("请输入单行值");
  if (key === "PORT" && value && (!/^\d+$/.test(value) || +value < 1 || +value > 65535))
    throw Error("端口应为 1 到 65535 的整数");
  const old = parseEnv(text);
  const lines = text.split(/(\r?\n)/);
  let found = false;
  for (let i = 0; i < lines.length; i += 2) {
    const match = lines[i].match(/^(\s*(?:export\s+)?(\w+)\s*=\s*)("[^"]*"|'[^']*'|`[^`]*`|[^"'#`]*?)(\s*(?:#.*)?)$/);
    if (!match || match[2] !== key) continue;
    if (found) throw Error("变量重复，请先检查 .env");
    lines[i] = match[1] + encode(value) + match[4];
    found = true;
  }
  if (!found && Object.hasOwn(old,key)) throw Error("该变量格式复杂，请直接编辑 .env");
  const nl = text.includes("\r\n") ? "\r\n" : "\n";
  const next = found ? lines.join("") : text + (text && !text.endsWith("\n") ? nl : "") + key + "=" + encode(value) + nl;
  const check = parseEnv(next);
  if (check[key] !== value || Object.keys(old).some(k => k !== key && old[k] !== check[k]))
    throw Error("无法无损保存，请直接检查 .env");
  return next;
}

function encode(value) {
  if (!/[\s#'"`]/.test(value)) return value;
  const quote = ["'", '"', "`"].find(q => !value.includes(q));
  if (!quote) throw Error("值包含多种引号，请直接编辑 .env");
  return quote + value + quote;
}

function service(action) {
  const result = spawnSync("powershell.exe", ["-NoProfile","-ExecutionPolicy","Bypass","-File","service.ps1",action], {encoding:"utf8"});
  if (result.status !== 0) throw Error(result.stderr || "服务操作失败，请检查 PowerShell");
  console.log(result.stdout.trim());
  return result.stdout;
}

async function main() {
  process.chdir(import.meta.dirname);
  let hidden = false;
  const output = new Writable({write(chunk, _, done) {
    if (!hidden) process.stdout.write(chunk);
    done();
  }});
  const rl = createInterface({input:process.stdin,output,terminal:true,historySize:0});
  rl.on("SIGINT",()=>{rl.close();process.exit(0)});
  async function edit() {
    const text = readEnv(), values = parseEnv(text);
    const keys = [...new Set([...fields,...Object.keys(values)])];
    console.log("\n服务环境变量 · " + resolve(".env"));
    keys.forEach((key,i)=>{
      const value = values[key];
      const visible = fields.includes(key) && key !== "ZLHUB_API_KEY";
      console.log((i+1)+". "+key+"   "+(!value?"未设置":visible?value:"已设置（隐藏）"));
    });
    const key = keys[Number(await rl.question("选择变量编号，回车返回 > "))-1];
    if (!key) return;
    hidden = key === "ZLHUB_API_KEY" || !fields.includes(key);
    process.stdout.write(key+" 新值"+(hidden?"（输入不回显）":"")+"，回车取消，输入 /clear 清空 > ");
    const input = await rl.question("");
    if (hidden) console.log();
    hidden = false;
    if (!input) return;
    const next = updateEnv(text,key,input==="/clear"?"":input);
    if (next === text) return;
    if (key==="PORT" && !service("status").includes("Tech Radar is stopped"))
      throw Error("请先关闭服务，再修改端口并重新启动");
    if ((await rl.question("保存 "+key+" 到 .env？[y/N] ")).toLowerCase()!=="y") return;
    if (readEnv()!==text) throw Error(".env 已被其他程序修改，请重新选择");
    const tmp = ".env."+process.pid+".tmp";
    writeFileSync(tmp,next,{flag:"wx",mode:0o600});
    try { renameSync(tmp,".env"); } catch(e){unlinkSync(tmp);throw e;}
    console.log("已保存。启动或重启服务后生效。");
    if ((await rl.question("现在启动或重启？[y/N] ")).toLowerCase()==="y") service("restart");
  }
  try {
    while(true){
      console.log("\n  Tech Radar   服务管理\n\n  1  启动服务     2  关闭服务\n  3  重启服务     4  查看状态\n  5  环境变量     0  退出\n");
      const choice = (await rl.question("请选择 > ")).trim();
      if (choice==="0") break;
      try {
        if (choice==="5") await edit();
        else if (/^[1-4]$/.test(choice)) service(["","start","stop","restart","status"][+choice]);
      } catch(e){hidden=false;console.error(e.message)}
    }
  } finally {rl.close()}
}
main().catch(e => {
  console.error(e.message);
  process.exitCode = 1;
});
