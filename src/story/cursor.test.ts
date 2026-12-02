import {EventEmitter} from "node:events";
import {fork} from "node:child_process";
import {expect,test,vi} from "vitest";
import {cursorClient} from "./cursor.js";

vi.mock("node:child_process",()=>({fork:vi.fn()}));

test("预备会话不发送剧情且只消费一次，同时提交的两局有独立工作进程",async()=>{
  const workers:ReturnType<typeof makeWorker>[]=[];
  function makeWorker(){
    const events=new EventEmitter();
    return Object.assign(events,{send:vi.fn(),kill:vi.fn(()=>true)});
  }
  vi.mocked(fork).mockImplementation(()=>{
    const worker=makeWorker();
    workers.push(worker);
    return worker as unknown as ReturnType<typeof fork>;
  });
  const client=cursorClient("test-key","grok-4.7");
  client.prepare();client.prepare();
  expect(workers).toHaveLength(1);
  expect(workers[0].send.mock.calls.map(call=>call[0])).toEqual([{apiKey:"test-key",model:"grok-4.7"}]);
  const play=(content:string)=>client.chat({messages:[{role:"user",content}]});
  const first=play("第一局");const second=play("第二局");
  expect(workers).toHaveLength(2);
  for(const [i,story] of ["第一局","第二局"].entries()){
    expect(workers[i].send.mock.calls[1][0]).toEqual({messages:[{role:"user",content:story}]});
    workers[i].emit("message",story);workers[i].emit("close",0);
  }
  await expect(Promise.all([first,second])).resolves.toEqual([{content:"第一局"},{content:"第二局"}]);
});

test("无人使用的预备进程到期退出，下次可重新准备",()=>{
  vi.useFakeTimers();
  try{
    const killed=vi.fn();
    vi.mocked(fork).mockImplementation(()=>{
      const worker=Object.assign(new EventEmitter(),{send:vi.fn(),kill:()=>{killed();worker.emit("close",null);return true;}});
      return worker as unknown as ReturnType<typeof fork>;
    });
    const client=cursorClient("test-key","grok-4.7");
    client.prepare();vi.advanceTimersByTime(90000);
    expect(killed).toHaveBeenCalledTimes(1);
    client.prepare();vi.advanceTimersByTime(90000);
    expect(killed).toHaveBeenCalledTimes(2);
  }finally{vi.useRealTimers();}
});
