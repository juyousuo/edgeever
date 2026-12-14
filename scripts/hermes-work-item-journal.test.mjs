import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openWorkItemJournal } from "./hermes-work-item-journal.mjs";

const receipt = {receiptId:"wi-11111111-1111-4111-8111-111111111111",digest:"a".repeat(64)};
test("two views and a restarted process preserve the same WorkItem reservation", () => {
  const dir=mkdtempSync(join(tmpdir(),"ee-workitem-journal-test-"));
  let a,b,c;
  try {
    const path=join(dir,"synthetic.sqlite");
    a=openWorkItemJournal(path);
    b=openWorkItemJournal(path);
    expect(a.reserve('["workspace","FIXTURE",1]',receipt)).toBe(true);
    expect(b.reserve('["workspace","FIXTURE",1]',{...receipt,digest:"b".repeat(64)})).toBe(false);
    a.close(); a=undefined;
    b.close(); b=undefined;
    c=openWorkItemJournal(path);
    expect(c.reserve('["workspace","FIXTURE",1]',receipt)).toBe(false);
    expect(c.reserve('["workspace","FIXTURE",2]',receipt)).toBe(true);
  } finally {
    a?.close();b?.close();c?.close();
    rmSync(dir,{recursive:true,force:true});
  }
});
test("invalid or corrupt local journals do not create an allow receipt", () => {
  expect(()=>openWorkItemJournal("relative.sqlite")).toThrow();
  const dir=mkdtempSync(join(tmpdir(),"ee-workitem-corrupt-test-"));
  try {
    const path=join(dir,"invalid.sqlite");
    writeFileSync(path,"not a SQLite database!".repeat(32));
    expect(()=>openWorkItemJournal(path)).toThrow();
  } finally {
    rmSync(dir,{recursive:true,force:true});
  }
});
