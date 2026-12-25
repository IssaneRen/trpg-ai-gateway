import {expect,it} from "vitest";
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createHash} from "node:crypto";
import {Accounts} from "../auth/accounts.js";
import {createApp} from "../server.js";
import type {RuntimeConfig} from "../config.js";

it("requires site sessions, protects presets and binds immutable cuts to their settings and revision", async()=>{
  const root=mkdtempSync(join(tmpdir(),"video-api-"));
  const dir=join(root,"video-presets");
  mkdirSync(dir);
  const script={id:"s",name:"故事",opening:100,geo:"custom",segments:[
    {title:"第一段",text:"",source:"",value:12,x:0,y:0,beats:4,shapes:[],effect:"none"}
  ]};
  const settings={id:"kline",name:"行情",format:"kline",music:"silent",header:"",footer:"",bpm:120,tiers:[]};
  const config={...settings,scripts:[script]};
  writeFileSync(join(dir,"defaults.json"),JSON.stringify([config]));
  writeFileSync(join(dir,"audrey.mp3"),"test");
  const cfg={workbenchRootDir:root,tokenHashRecords:[],supportedPlayerIds:[],allowedOrigin:"https://issane.cn",
    contentRootDir:root,contentUploadRootDir:root,contentTrashRootDir:root,tokenHashPepper:"test",
    ai:{apiKey:"test",baseUrl:"https://unused.example",model:"test"}} as unknown as RuntimeConfig;
  const accounts=await Accounts.open(cfg);
  await accounts.create("admin","甲","test-password","admin");
  await accounts.create("viewer","乙","test-password","registered");
  const admin=await accounts.login("admin","test-password"),viewer=await accounts.login("viewer","test-password");
  const server=createApp(cfg);
  await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
  const base="http://127.0.0.1:"+(server.address() as {port:number}).port+"/api/video-studio";
  const call=(key:string,body?:unknown,path="",actor="admin",origin="https://issane.cn")=>fetch(base+path,{
    headers:{cookie:"__Host-issane="+key,"content-type":"application/json","x-video-account":actor,origin},
    method:body?"POST":"GET",body:JSON.stringify(body)});
  try{
    expect((await call("")).status).toBe(401);
    expect((await call("",undefined,"/audio/audrey.mp3")).status).toBe(401);
    expect((await call(viewer,undefined,"/audio/audrey.mp3")).status).toBe(200);
    expect((await call(viewer,undefined,"/audio/defaults.json")).status).toBe(404);
    expect((await (await call(viewer)).json()).actor.admin).toBe(false);
    const route="/map-music";
    const music={label:"平常",cue:"",memo:"",music:"silent"};
    const seed={...config,format:"map",music:"tier",tiers:[{...music,min:0,icon:"🙂",color:"#ffffff",effect:"none"}]};
    writeFileSync(join(dir,"lotm-map-music.json"),JSON.stringify(seed));
    expect((await call("",undefined,route)).status).toBe(401);
    expect((await call(viewer,undefined,route,"viewer")).status).toBe(403);
    expect((await call(admin,undefined,route,"viewer")).status).toBe(403);
    expect((await (await call(admin,undefined,route)).json()).revision).toBe(0);
    const update={revision:0,changes:{0:{...music,memo:"手机",cue:"鼓点",music:"data:audio/wav;base64,AAAA"}}};
    expect((await call(admin,{revision:0,changes:{0:{...music,music:"bad"}}},route)).status).toBe(400);
    expect((await call(admin,update,route)).status).toBe(200);
    expect((await call(admin,update,route)).status).toBe(409);
    const draft=await (await call(admin,undefined,route)).json();
    expect(draft.config.tiers[0].memo).toBe("手机");
    expect(draft.config.scripts[0].segments[0].text).toBe("鼓点");
    expect((await (await call(viewer)).json()).docs).toHaveLength(1);
    const payload={config,revision:0};
    expect((await call(viewer,payload,"","viewer")).status).toBe(403);
    expect((await call(admin,payload,"","viewer")).status).toBe(403);
    expect((await call(admin,payload,"","admin","https://other.example")).status).toBe(403);
    expect((await call(admin,{...payload,config:{...config,bpm:0}})).status).toBe(400);
    const live={src:"data:image/png;base64,AAAA",beats:8};
    for(const bad of [{...live,beats:0},{...live,leadBeats:5},{...live,music:"https://example.org"},live]){
      const segments=Array.from({length:bad===live?101:1},()=>({...script.segments[0],live:bad}));
      expect((await call(admin,{...payload,config:{...config,scripts:[{...script,segments}]}})).status).toBe(400);
    }
    const lock={scriptId:"s",digest:"",videoHash:"a".repeat(64)};
    expect((await call(admin,{...payload,lock})).status).toBe(409);
    lock.digest=createHash("sha256").update(JSON.stringify({settings,script})).digest("hex");
    const result=await call(admin,{...payload,lock});
    expect(result.status).toBe(200);
    const saved=(await result.json()).docs[0].config;
    expect(saved.scripts[0].lock.settings.bpm).toBe(120);
    expect((await call(admin,payload)).status).toBe(409);
    expect((await call(admin,{...payload,revision:1})).status).toBe(409);
    for (const bad of [{aspect:"5:7"},{aspect:1},{category:""},{category:"x".repeat(25)}]) {
      const extra={...script,id:"bad",...bad};
      expect((await call(admin,{config:{...saved,scripts:[...saved.scripts,extra]},revision:1})).status).toBe(400);
    }
    const copy={...script,segments:[{...script.segments[0],live}],id:"copy",aspect:"classic",category:"小说"};
    expect((await call(admin,{config:{...saved,scripts:[copy]},revision:1})).status).toBe(409);
    expect((await call(admin,{config:{...saved,bpm:150,scripts:[...saved.scripts,copy]},revision:1})).status).toBe(200);
    expect((await (await call(viewer)).json()).docs[0].config.scripts[0].lock.settings.bpm).toBe(120);
    const loaded=(await (await call(viewer)).json()).docs[0].config;
    expect(loaded.scripts[1]).toMatchObject({aspect:"classic",category:"小说",segments:[{live}]});
    expect(loaded.scripts[0].aspect).toBeUndefined();
    const klein = {...script,id:"klein"};
    const tuned = {...script,id:"tuned",scoreId:"klein",score:{music:"san",bpm:112}};
    const saveScore = (revision:number, current:typeof config, row:typeof script, music:string,bpm:number) => {
      const digest=createHash("sha256").update(JSON.stringify({settings:{...settings,music,bpm},script:row})).digest("hex");
      return call(admin,{config:current,revision,lock:{...lock,scriptId:row.id,digest}});
    };
    const scores={...saved,scripts:[...saved.scripts,klein,tuned]};
    for (const score of [{music:"tier",bpm:105},{music:"klein",bpm:0},{music:"unknown",bpm:105}]) {
      const invalid={...scores,scripts:[...saved.scripts,{...klein,score}]};
      expect((await call(admin,{revision:2,config:invalid})).status).toBe(400);
    }
    expect((await saveScore(2,scores,klein,"silent",120)).status).toBe(409);
    const original=await saveScore(2,scores,klein,"klein",105);
    expect(original.status).toBe(200);
    const after=(await original.json()).docs[0].config;
    expect(after.scripts[1].lock.settings).toMatchObject({music:"klein",bpm:105});
    const manual=await saveScore(3,after,tuned,"san",112);
    expect(manual.status).toBe(200);
    expect((await manual.json()).docs[0].config.scripts[2].lock.settings).toMatchObject({music:"san",bpm:112});
    accounts.logout(admin);
    expect((await call(admin,payload)).status).toBe(401);
  }finally{
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    accounts.db.close();
    rmSync(root,{recursive:true,force:true});
  }
});
