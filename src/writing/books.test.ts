import { expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Accounts } from "../auth/accounts.js";
import { createApp } from "../server.js";
import type { RuntimeConfig } from "../config.js";
import { WritingBooks } from "./books.js";

it("isolates admin books and records only changed chapters with optimistic concurrency", async () => {
  const root = mkdtempSync(join(tmpdir(),"writing-api-"));
  const cfg = { workbenchRootDir:root, tokenHashRecords:[], supportedPlayerIds:[], allowedOrigin:"https://issane.cn",
    contentRootDir:root,contentUploadRootDir:root,contentTrashRootDir:root,tokenHashPepper:"test",
    ai:{apiKey:"test",baseUrl:"https://unused.example",model:"test"} } as unknown as RuntimeConfig;
  const accounts = await Accounts.open(cfg);
  const server = createApp(cfg);
  try {
    for (const id of ["admin","second","viewer"])
      await accounts.create(id,id,"test-password",id === "viewer" ? "registered" : "admin");
    const admin = await accounts.login("admin","test-password");
    const viewer = await accounts.login("viewer","test-password");
    const second = await accounts.login("second","test-password");
    await new Promise<void>(resolve => server.listen(0,"127.0.0.1",resolve));
    const base = "http://127.0.0.1:"+(server.address() as {port:number}).port+"/api/writing/books";
    const call = (path="",body?:unknown,key=admin,actor="admin",origin="https://issane.cn") => fetch(base+path,{
      headers:{cookie:"__Host-issane="+key,"content-type":"application/json","x-writing-account":actor,origin},
      method:body?"POST":"GET",body:JSON.stringify(body)});
    const chapters = [{id:"one",title:"一",content:"甲"},{id:"two",title:"二",content:"乙"}];
    const book = { id:"bk",title:"书",volumes:[{id:"v",title:"卷",chapters}],
      outline:{stages:[],threads:[],events:[]},entities:[],entityLinks:[],ideas:[],stats:{history:{}} };
    const save = (revision:number) => call("",{book,revision});
    const path = "/bk/chapters/one";
    for (const location of ["","/bk",path,path+"/1"]) {
      expect((await call(location,undefined,"")).status).toBe(401);
      expect((await call(location,undefined,viewer,"viewer")).status).toBe(403);
    }
    expect((await call("",{book,revision:0},viewer,"viewer")).status).toBe(403);
    expect((await call("",{book,revision:0},admin,"second")).status).toBe(403);
    expect((await call("",{book,revision:0},admin,"admin","https://other.example")).status).toBe(403);
    expect(await (await save(0)).json()).toMatchObject({revision:1,changed:2});
    expect(await (await save(0)).json()).toMatchObject({revision:1,unchanged:true});
    expect(await (await call("",undefined,second,"second")).json()).toEqual([]);
    expect((await call("/bk",undefined,second,"second")).status).toBe(404);
    expect(await (await call(path,undefined,second,"second")).json()).toEqual([]);
    expect((await call(path+"/1",undefined,second,"second")).status).toBe(404);
    book.title="新书名";
    expect(await (await save(1)).json()).toMatchObject({revision:2,changed:0});
    chapters[0].content="甲改";
    expect((await save(1)).status).toBe(409);
    expect(await (await save(2)).json()).toMatchObject({revision:3,changed:1});
    expect(await (await call(path)).json()).toMatchObject([{revision:3},{revision:1}]);
    expect((await call(path+"/2")).status).toBe(404);
    expect(await (await call(path+"/3")).json()).toMatchObject({previous:{content:"甲"},chapter:{content:"甲改"}});
    expect(await (await call("/bk/chapters/two")).json()).toHaveLength(1);
    chapters.push(chapters[0]);
    expect((await save(3)).status).toBe(400);
    chapters.pop();
    expect(new WritingBooks(accounts.db).read("admin","bk").book).toEqual(book);
    chapters.shift();
    expect(await (await save(3)).json()).toMatchObject({revision:4,changed:1});
    expect(await (await call(path+"/4")).json()).toMatchObject({previous:{content:"甲改"},chapter:null});
    accounts.logout(admin);
    expect((await save(4)).status).toBe(401);
  } finally {
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    accounts.db.close();
    rmSync(root,{recursive:true,force:true});
  }
});
