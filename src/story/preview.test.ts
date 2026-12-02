import {expect,test} from "vitest";
import {previewText} from "./preview.js";
import {streamCompletion} from "../ai/stream.js";

test("正文按字符到达，仅展示顶层 text，保留中文、引号、换行和 Unicode",()=>{
  let shown="";
  const feed=previewText(e=>{if(e.type==="delta")shown+=e.text;});
  const raw=JSON.stringify({meta:{text:"不能展示"},choices:['"text":"伪正文"'],text:'她说：“你好”。\n"嗯" 🐈'}).replace("🐈","\\ud83d\\udc08");
  for(const c of raw)feed(c);
  expect(shown).toBe('她说：“你好”。\n"嗯" 🐈');
});

test.each(["chat","responses"] as const)("%s 支持任意 UTF-8 分片并忽略推理事件",async protocol=>{
  const frame=(obj:unknown)=>"data: "+JSON.stringify(obj)+"\r\n\r\n";
  const data=protocol==="chat" ? frame({choices:[{delta:{reasoning_content:"private"}}]})+
    frame({choices:[{delta:{content:"落雨"}}]})+"data: [DONE]\r\n\r\n" :
    frame({type:"response.reasoning_text.delta",delta:"private"})+frame({type:"response.output_text.delta",delta:"落雨"})+frame({type:"response.completed"});
  const bytes=new TextEncoder().encode(data);
  const response=new Response(new ReadableStream({start(c){for(const byte of bytes)c.enqueue(Uint8Array.of(byte));c.close();}}));
  const chunks:string[]=[];
  expect(await streamCompletion(response,protocol,s=>chunks.push(s))).toEqual({content:"落雨"});
  expect(chunks).toEqual(["落雨"]);
});

test("丢失结束事件不能提交部分结果",async()=>{
  await expect(streamCompletion(new Response('data: {"type":"response.output_text.delta","delta":"partial"}\n\n'),"responses",()=>{})).rejects.toThrow("中断");
});
