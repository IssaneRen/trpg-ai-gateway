import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import { StoryGame } from "./game.js";

test("六回合存档隔离、过期版本拒绝和重开", async () => {
  const db = new DatabaseSync(":memory:");
  const game = new StoryGame(db,{chat:async()=>({content:JSON.stringify({text:"灯亮了。",choices:["查看车票"]})})});
  let story = game.catalog("a")[0];
  const play = (revision: string, restart = false) => game.play("a",{story:story.id,revision,action:"查看车票",restart},()=>{});
  for (let i=0; i<6; i++) {
    const previous = story.revision;
    story=(await play(previous))[0];
    expect(story.turns).toHaveLength(i+1);
    await expect(play(previous)).rejects.toMatchObject({statusCode:409});
  }
  expect(story.turns[5].choices).toEqual([]);
  expect(game.catalog("b")[0].turns).toEqual([]);
  expect(game.catalog("a")[1].turns).toEqual([]);
  await expect(play(story.revision)).rejects.toMatchObject({statusCode:409});
  expect((await play(story.revision,true))[0].turns).toEqual([]);
  db.close();
});

test("并发请求和生成途中撤销登录均不写入存档",async()=>{
  const db=new DatabaseSync(":memory:");
  let finish!: (v:{content:string})=>void;
  const game=new StoryGame(db,{chat:()=>new Promise(resolve=>{finish=resolve})});
  const input={story:game.catalog("a")[0].id,revision:"",action:"查看车票"};
  const first=game.play("a",input,()=>{throw new Error("请先登录")});
  await expect(game.play("a",input,()=>{})).rejects.toMatchObject({statusCode:409});
  finish({content:JSON.stringify({text:"一张车票。",choices:["查票"]})});
  await expect(first).rejects.toThrow("请先登录");
  expect(game.catalog("a")[0].turns).toEqual([]);
  db.close();
});
