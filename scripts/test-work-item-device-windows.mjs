// Run with node --test on JYS. Never uses real device keys or the network.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

test("Windows DPAPI retains distinct device keys across separate processes", {skip:process.platform!=="win32"}, () => {
  const temporary=fs.mkdtempSync(path.join(os.tmpdir(),"edgeever-device-fixture-"));
  const dir=path.join(temporary,"JYS-EdgeEver-Device");
  const source=fileURLToPath(new URL("./edgeever-work-item-device-windows.mjs",import.meta.url));
  const read=role=>{
    const child=spawnSync(process.execPath,[source,"init",role],{
      env:{...process.env,LOCALAPPDATA:temporary},windowsHide:true,encoding:"utf8",timeout:8000,maxBuffer:4096});
    assert.equal(child.status,0,"the isolated device helper exited with an error");
    const value=JSON.parse(child.stdout);
    assert.deepEqual(Object.keys(value).sort(),["keyId","publicKey"]);
    assert.match(value.keyId,/^wd_[A-Za-z0-9_-]{43}$/);
    assert.match(value.publicKey,/^[A-Za-z0-9_-]{43}$/);
    return value.keyId;
  };
  try {
    const hermes=read("hermes"),codync=read("codync");
    assert.notEqual(hermes,codync);
    assert.equal(read("hermes"),hermes);
    assert.equal(read("codync"),codync);
  } finally {
    for (const role of ["hermes","codync"]) {
      const file=path.join(dir,role+".dpapi");
      if (fs.existsSync(file)) fs.unlinkSync(file);
    }
    if (fs.existsSync(dir)) fs.rmdirSync(dir);
    fs.rmdirSync(temporary);
  }
});
