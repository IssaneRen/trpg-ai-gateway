import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ChristmasTrees } from "./trees.js";

const owner = {id:"owner",admin:false}, admin = {id:"admin",admin:true};
const bob = {id:"bob",admin:false}, ann = {id:"ann",admin:false};
let db: DatabaseSync, service: ChristmasTrees, id: string;
const change = (actor: typeof owner, action: string, data: unknown) => service.write(actor,id,action,data);
const give = (actor: typeof owner, requestId: string, name = "", message = "") =>
  change(actor,"gifts",{requestId,name,message});
const draw = (actor: typeof owner, requestId: string) => change(actor,"draw",{requestId});

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE accounts(id TEXT PRIMARY KEY COLLATE NOCASE,nickname TEXT,avatar TEXT,deleted INTEGER);
    INSERT INTO accounts VALUES ('owner','青松','',0),('admin','冬青','',0),('bob','小鹿','',0),
      ('ann','阿梅','data:image/png;base64,AQID',0),('gone','旧用户','',1)`);
  service = new ChristmasTrees(db);
  const result = service.write(owner,undefined,undefined,{theme:"pink"});
  if (!("id" in result)) throw Error("未创建树");
  id = result.id;
});
afterEach(() => db.close());

it("每人一棵，目录不暴露邀请名单。管理员能管理所有树，须加入才能送礼和抽礼", () => {
  expect(() => service.write(owner,undefined,undefined,{})).toThrow("已经");
  expect(service.read(bob)).toMatchObject({me:{id:"bob"},trees:[{id,owner:{id:"owner"},canEnter:false}]});
  expect(JSON.stringify(service.read(bob))).not.toContain("members");
  expect(() => service.read(bob,id)).toThrow("邀请");
  expect(() => give(bob,"key")).toThrow();
  expect(() => service.read(bob,id,"candidates")).toThrow();
  expect(service.read(admin,id)).toMatchObject({canEnter:true,canManage:true,canGive:false});
  expect(() => give(admin,"key")).toThrow("加入");
  expect(() => draw(admin,"key")).toThrow("加入");
  expect(service.read(owner,id,"candidates")).toMatchObject({people:expect.arrayContaining([{id:"bob",nickname:"小鹿",avatar:""}])});
  expect(JSON.stringify(service.read(admin,id,"candidates"))).not.toContain("gone");
  expect(change(admin,"members",{ids:["owner","bob","bob","admin"]})).toMatchObject({memberCount:3,canGive:true});
  expect(change(owner,"members",{ids:["bob"]})).toMatchObject({memberCount:2,canGive:true});
  expect(() => change(admin,"members",{ids:["ann","gone"]})).toThrow("账号");
  expect(service.read(bob,id)).toMatchObject({memberCount:2,canManage:false});
  expect(() => change(bob,"members",{ids:[]})).toThrow();
  expect(() => change(bob,"drawing",{drawing:true})).toThrow();
  expect(() => change(bob,"theme",{theme:"gold"})).toThrow();
  expect(() => change(owner,"theme",{theme:"blue"})).toThrow();
  expect(change(admin,"theme",{theme:"night"})).toMatchObject({theme:"night"});
  expect(() => service.avatar(bob,"ann")).toThrow();
  expect(service.avatar(owner,"ann").bytes).toEqual(Buffer.from([1,2,3]));
  change(owner,"members",{ids:["bob","ann"]});
  expect(service.avatar(bob,"ann").type).toEqual("image/png");
});

it("只剩自己送的礼物保留机会，已移除者不能操作，重新受邀后恢复次数", () => {
  change(owner,"members",{ids:["bob"]});
  expect(give(bob,"a")).toMatchObject({chances:1,giftCount:1});
  expect(give(bob,"a")).toMatchObject({chances:1,giftCount:1});
  expect(() => give(bob,"a","另一个礼物")).toThrow();
  expect(() => give(bob,"","违规编号")).toThrow();
  expect(() => give(bob,"b","太".repeat(61))).toThrow();
  expect(() => give(bob,"b","","长".repeat(301))).toThrow();
  expect(() => draw(bob,"a")).toThrow("还没有");
  change(admin,"drawing",{drawing:true});
  expect(() => draw(bob,"a")).toThrow("保留");
  expect(() => draw(owner,"a")).toThrow("先送");
  expect(change(owner,"members",{ids:[]})).toMatchObject({giftCount:1});
  expect(() => draw(bob,"a")).toThrow("邀请");
  change(owner,"members",{ids:["bob"]});
  expect(service.read(bob,id)).toMatchObject({chances:1});
  expect(give(owner,"a")).toMatchObject({chances:1,giftCount:2});
  expect(draw(bob,"a")).toMatchObject({tree:{chances:0},draw:{sender:{id:"owner"},message:"Merry Christmas",name:""}});
  expect(draw(owner,"a")).toMatchObject({tree:{chances:0,giftCount:0},draw:{sender:{id:"bob"}}});
  expect(() => draw(bob,"b")).toThrow("先送");
});

it("赠礼和每次回放均仅向收件人返回礼物名与卡片，无关账号无法通过其他响应读取", () => {
  change(owner,"members",{ids:["ann","bob"]});
  change(admin,"drawing",{drawing:true});
  const hidden = (value: unknown) => expect(JSON.stringify(value)).not.toMatch(/红茶|送给冬天/);
  hidden(give(ann,"gift","红茶","送给冬天"));
  hidden(give(bob,"gift"));
  hidden(service.read(admin,id));
  const result = draw(bob,"open");
  expect(result).toMatchObject({draw:{name:"红茶",message:"送给冬天",sender:{id:"ann"},recipient:{id:"bob"}}});
  hidden(draw(ann,"open"));
  hidden(give(owner,"gift"));
  hidden(give(ann,"extra"));
  hidden(draw(owner,"other"));
  hidden(service.read(admin,id));
  hidden(service.read(owner,id));
  hidden(service.read(ann,id));
  expect(service.read(bob,id)).toMatchObject({draws:expect.arrayContaining([expect.objectContaining({name:"红茶",message:"送给冬天"})])});
  change(owner,"drawing",{drawing:false});
  expect(draw(bob,"open")).toMatchObject({draw:{name:"红茶",message:"送给冬天"},tree:{chances:0}});
  change(owner,"members",{ids:[]});
  expect(() => draw(bob,"open")).toThrow();
});

it("同一人多次送礼时，若存在全员配对，避免让最后一人只剩自己的礼物", () => {
  change(owner,"members",{ids:["ann","bob"]});
  change(admin,"drawing",{drawing:true});
  give(bob,"1");
  give(owner,"1");
  give(owner,"2");
  give(ann,"1");
  expect(draw(bob,"a")).toMatchObject({draw:{sender:{id:"owner"}}});
  expect(draw(ann,"a")).toMatchObject({draw:{sender:{id:"owner"}}});
  expect(draw(owner,"a")).toMatchObject({tree:{chances:1,giftCount:1}});
  expect(draw(owner,"b")).toMatchObject({tree:{chances:0,giftCount:0}});
});

it("跨树独立计次、幂等和成员权限，注销后保留历史记录而不显示原昵称和头像", () => {
  const other = service.write(bob,undefined,undefined,{theme:"ice"});
  if (!("id" in other)) throw Error("未创建树");
  service.write(bob,other.id,"gifts",{requestId:"x"});
  change(owner,"members",{ids:["ann","bob"]});
  change(owner,"drawing",{drawing:true});
  give(ann,"x");
  expect(() => draw(bob,"x")).toThrow("先送");
  give(bob,"x");
  draw(bob,"x");
  expect(service.read(bob,other.id)).toMatchObject({chances:1,giftCount:1});
  db.exec("UPDATE accounts SET deleted=1 WHERE id='ann'");
  expect(service.read(bob,id)).toMatchObject({memberCount:2,draws:[{sender:{nickname:"已注销",avatar:""}}]});
  expect(() => service.avatar(admin,"ann")).toThrow();
});

it("全员和个人上限只由管理者设置，包含已抽走的礼物，重试、重启和重新受邀不重置", () => {
  change(owner,"members",{ids:["bob","ann"]});
  const limit = (account: string, limit: unknown) => change(admin,"gift-limit",{account,limit});
  expect(() => change(bob,"gift-limit",{account:"",limit:1})).toThrow("管理员");
  for (const n of [-1,1.5,"2",undefined]) expect(() => limit("",n)).toThrow("整数");
  expect(() => limit("admin",1)).toThrow("成员");
  change(owner,"gift-limit",{account:"",limit:1});
  expect(limit("bob",2)).toMatchObject({limits:{"":1,bob:2}});
  expect(service.read(ann,id)).not.toHaveProperty("limits");
  expect(give(ann,"1")).toMatchObject({giftLimit:1,sentCount:1});
  give(ann,"1");
  expect(() => give(ann,"2")).toThrow("上限");
  give(bob,"1");
  change(owner,"drawing",{drawing:true});
  draw(bob,"first");
  expect(() => give(ann,"3")).toThrow("上限");
  change(owner,"members",{ids:[]});
  change(owner,"members",{ids:["bob","ann"]});
  service = new ChristmasTrees(db);
  expect(give(bob,"2")).toMatchObject({giftLimit:2,sentCount:2});
  expect(() => give(bob,"3")).toThrow("上限");
  limit("bob",null);
  expect(service.read(bob,id)).toMatchObject({giftLimit:1,sentCount:2,giftCount:2});
  limit("",0);
  expect(() => give(owner,"1")).toThrow("上限");
  limit("",null);
  expect(give(bob,"3")).toMatchObject({giftLimit:null,sentCount:3});
});

it("删除限定本树、指定送礼人和未抽礼盒，旧请求不能重建礼物，整批校验失败时回滚", () => {
  change(owner,"members",{ids:["bob"]});
  give(bob,"1","隐藏","私密卡片");
  give(bob,"2");
  const {gifts} = service.read(owner,id) as {gifts:{id:string}[]};
  const ids = gifts.map(g=>g.id);
  const remove = (actor: typeof owner, sender: string, ids: string[]) =>
    change(actor,"remove-gifts",{sender,ids});
  expect(() => remove(bob,"bob",ids)).toThrow("管理员");
  expect(() => remove(admin,"owner",ids)).toThrow("移除");
  const other = service.write(bob,undefined,undefined,{}) as {id:string};
  expect(() => service.write(bob,other.id,"remove-gifts",{sender:"bob",ids})).toThrow("移除");
  expect(() => remove(owner,"bob",[ids[0],"missing"])).toThrow("移除");
  expect(service.read(bob,id)).toMatchObject({chances:2,giftCount:2});
  change(owner,"members",{ids:[]});
  expect(remove(admin,"bob",[ids[0]])).toMatchObject({giftCount:1});
  change(owner,"members",{ids:["bob"]});
  expect(() => give(bob,"1","隐藏","私密卡片")).toThrow("移除");
  expect(service.read(bob,id)).toMatchObject({chances:1,sentCount:1});
  give(bob,"3");
  const remaining = service.read(admin,id) as {gifts:{id:string}[]};
  expect(remove(owner,"bob",remaining.gifts.map(g=>g.id))).toMatchObject({giftCount:0});
  expect(service.read(bob,id)).toMatchObject({chances:0,sentCount:0});
});

it("已领礼物和贺卡不被删除，送礼机会用完后删礼物需要补挂，不能多抽", () => {
  change(owner,"members",{ids:["bob"]});
  change(owner,"drawing",{drawing:true});
  change(owner,"gift-limit",{account:"bob",limit:1});
  give(owner,"1","红茶","秘密");
  give(bob,"1");
  const {draw:received,tree} = draw(bob,"1") as {draw:{giftId:string},tree:{gifts:{id:string}[]}};
  expect(() => change(owner,"remove-gifts",{sender:"owner",ids:[received.giftId]})).toThrow("抽走");
  change(admin,"remove-gifts",{sender:"bob",ids:[tree.gifts[0].id]});
  expect(service.read(bob,id)).toMatchObject({chances:0,owed:1,draws:[{message:"秘密"}]});
  expect(give(bob,"2")).toMatchObject({chances:0,owed:0,giftCount:1});
  give(owner,"2");
  expect(() => draw(bob,"2")).toThrow("先送");
});
