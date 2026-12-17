import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, copyFileSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { parseEnv } from "node:util";

test("菜单编辑独立 .env，密钥不回显，取消不写入", {timeout:10000}, async t=>{
  const dir=mkdtempSync(join(tmpdir(),"radar-menu-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  copyFileSync("menu.mjs",join(dir,"menu.mjs"));
  const file=join(dir,".env");
  const original="# 配置\r\nZLHUB_API_KEY='old-secret' # keep\r\nOTHER=stable\r\n";
  writeFileSync(file,original);
  const child=spawn(process.execPath,["menu.mjs"],{cwd:dir});
  t.after(()=>child.kill());
  const inputs=[
    ["请选择","5"],["选择变量","3"],["输入不回显","new-secret#1"],["到 .env","y"],
    ["现在启动","n"],["请选择","5"],["选择变量","2"],["新值","change"],["到 .env","n"],
    ["请选择","0"]
  ];
  let text="",pending="";
  child.stdout.setEncoding("utf8").on("data",chunk=>{
    text+=chunk;pending+=chunk;
    if(inputs.length && pending.includes(inputs[0][0])){
      child.stdin.write(inputs.shift()![1]+"\r");
      pending="";
    }
  });
  const code=await new Promise(resolve=>child.on("exit",resolve));
  assert.equal(code,0);
  assert.equal(inputs.length,0);
  assert.doesNotMatch(text,/old-secret|new-secret/);
  const saved=readFileSync(file,"utf8");
  assert.equal(parseEnv(saved).ZLHUB_API_KEY,"new-secret#1");
  assert.equal(saved,original.replace("old-secret","new-secret#1"));
});
