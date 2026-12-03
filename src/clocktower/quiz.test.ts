import {DatabaseSync} from "node:sqlite";
import {afterEach, beforeEach, expect, it} from "vitest";
import {ClocktowerQuiz} from "./quiz.js";

const owner = {id:"a",name:"甲",admin:true};
const reader = {id:"b",name:"乙",admin:false};
let db: DatabaseSync, quiz: ClocktowerQuiz;
const view = (actor:typeof owner, params:Record<string,string>) => quiz.read(actor,new URLSearchParams(params));
const start = () => quiz.write(owner,{action:"start",paper:"a.json",previous:null}).id as string;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE accounts(id TEXT,nickname TEXT); INSERT INTO accounts VALUES ('a','甲'),('b','乙')");
  quiz = new ClocktowerQuiz(db);
  quiz.write(owner,{action:"import",source:"a.json",paper:{questions:[{type:"boolean",prompt:"判断"}]}});
});
afterEach(() => db.close());

it("keeps only one draft and preserves the old draft on a failed replacement", () => {
  const id = start();
  expect(start).toThrow();
  expect(() => quiz.write(owner,{action:"start",paper:"missing",previous:id,resolve:"discard"})).toThrow();
  const save = {action:"answer",id,question:0,answer:[0]};
  quiz.write(owner,save);
  expect(quiz.write(owner,save)).toEqual({done:1});
  expect(() => quiz.write(owner,{...save,answer:[1]})).toThrow();
  const next = quiz.write(owner,{action:"start",paper:"a.json",previous:id,resolve:"submit"}).id;
  expect(next).not.toBe(id);
  expect(() => quiz.write(owner,{action:"start",paper:"a.json",previous:id,resolve:"discard"})).toThrow();
  expect(view(owner,{view:"history"}).rows).toHaveLength(1);
  expect(quiz.write(owner,{action:"submit",id})).toEqual({id});
});
it("isolates drafts, freezes answers and keeps one review with idempotent additions", () => {
  const id = start();
  expect(() => view(reader,{view:"run",id})).toThrow();
  expect(() => quiz.write(reader,{action:"submit",id})).toThrow();
  quiz.write(owner,{action:"submit",id});
  expect(() => quiz.write(owner,{action:"answer",id,question:0,answer:[1]})).toThrow();
  const mark = {action:"mark",id,question:0,verdict:"comment",note:"保留意见",key:"first"};
  expect(() => quiz.write(owner,mark)).toThrow();
  quiz.write(reader,mark);
  quiz.write(reader,mark);
  quiz.write(reader,{...mark,note:"追加意见",key:"second"});
  expect(view(owner,{view:"run",id}).reviewers).toHaveLength(1);
  expect(view(owner,{view:"review",id,reviewer:reader.id}).marks).toHaveLength(2);
  expect(() => view({...reader,id:"c"},{view:"review",id,reviewer:reader.id})).toThrow();
});
it("rejects malformed or duplicate imports without modifying the original paper", () => {
  const input = {action:"import",source:"a.json",paper:{questions:[{type:"short",prompt:"替换"}]}};
  expect(() => quiz.write(owner,input)).toThrow();
  expect(() => quiz.write(reader,{...input,source:"b.json"})).toThrow();
  expect(() => quiz.write(owner,{...input,source:"b.json",paper:{questions:[{type:"choice",prompt:"题干"}]}})).toThrow();
  expect(view(owner,{}).papers).toHaveLength(1);
});

it("preserves optional reasoning with its answer for repeat requests, partial submissions and peer review", () => {
  const paper = {title:"练习",instructions:"默认清醒健康",questions:[{type:"fill",prompt:"人数？"},{type:"boolean",prompt:"判断"}]};
  quiz.write(owner,{action:"import",source:"fill",paper});
  const id = quiz.write(owner,{action:"start",paper:"fill",previous:null}).id as string;
  const save = {action:"answer",id,question:0,answer:"3",thought:"沿座次计数"};
  quiz.write(owner,save);
  quiz.write(owner,save);
  expect(() => quiz.write(owner,{...save,thought:"不同的思路"})).toThrow();
  expect(view(owner,{view:"run",id}).run).toMatchObject({answers:["3"],thoughts:{0:"沿座次计数"},instructions:paper.instructions});
  quiz.write(owner,{action:"submit",id});
  expect(view(reader,{view:"run",id}).run).toMatchObject({thoughts:{0:"沿座次计数"}});
});

it("advances past a blank with a thought without counting it as an answered question", () => {
  const paper = {questions:[{type:"short",prompt:"为什么？"},{type:"boolean",prompt:"判断"}]};
  quiz.write(owner,{action:"import",source:"skip.json",paper});
  const id = quiz.write(owner,{action:"start",paper:"skip.json",previous:null}).id as string;
  const skip = {action:"answer",id,question:0,answer:"",thought:"只能确定前半段"};
  quiz.write(owner,skip);
  expect(quiz.write(owner,skip)).toEqual({done:1});
  expect(view(owner,{}).active).toMatchObject({id,done:1});
  quiz.write(owner,{action:"answer",id,question:1,answer:[0]});
  quiz.write(owner,{action:"submit",id});
  expect(view(owner,{view:"history"}).rows?.[0]).toMatchObject({done:1,total:2});
  expect(view(reader,{view:"peers"}).rows?.[0]).toMatchObject({done:1,total:2});
  expect(view(reader,{view:"run",id}).run).toMatchObject({answers:["",[0]],thoughts:{0:skip.thought}});
});

it("revises earlier answers and clears thoughts without losing later answers", () => {
  const paper = {questions:[{type:"short",prompt:"理由"},{type:"boolean",prompt:"判定"}]};
  quiz.write(owner,{action:"import",source:"revise.json",paper});
  const id=quiz.write(owner,{action:"start",paper:"revise.json",previous:null}).id as string;
  const first={action:"answer",id,question:0,answer:"",thought:"待查"};
  quiz.write(owner,first);
  quiz.write(owner,{action:"answer",id,question:1,answer:[0],thought:"已确认"});
  const edit={...first,previousAnswer:"",previousThought:"待查",answer:"新理由",thought:""};
  expect(quiz.write(owner,edit)).toEqual({done:2});
  expect(quiz.write(owner,edit)).toEqual({done:2});
  expect(()=>quiz.write(owner,{...edit,answer:"过期修改"})).toThrow();
  expect(()=>quiz.write(reader,edit)).toThrow();
  quiz.write(owner,{action:"submit",id});
  expect(view(reader,{view:"run",id}).run).toMatchObject({answers:["新理由",[0]],thoughts:{1:"已确认"}});
  expect(view(owner,{view:"run",id}).run?.thoughts[0]).toBeUndefined();
  expect(()=>quiz.write(owner,edit)).toThrow();
});
