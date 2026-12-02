// SSE data frames may cross TCP packets, UTF-8 characters and CRLF boundaries.
export async function* sseData(response:Response) {
  if(!response.body) throw Error("上游没有返回数据流");
  const reader=response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer="",data:string[]=[];
  try {
    while(true) {
      const {done,value}=await reader.read();
      buffer+=value ?? "";
      let end:number;
      while((end=buffer.indexOf("\n"))!==-1) {
        const line=buffer.slice(0,end).replace(/\r$/,"");
        buffer=buffer.slice(end+1);
        if(!line && data.length) {yield data.join("\n");data=[];}
        else if(line.startsWith("data:")) data.push(line.slice(5).replace(/^ /,""));
      }
      if(done)break;
    }
    if(buffer.startsWith("data:"))data.push(buffer.slice(5).trimStart());
    if(data.length)yield data.join("\n");
  } finally {await reader.cancel().catch(()=>{});reader.releaseLock();}
}

export async function streamCompletion(response:Response, protocol:"chat"|"responses", onDelta:(text:string)=>void) {
  let content="";
  for await(const frame of sseData(response)) {
    if(frame==="[DONE]" && protocol==="chat")return {content};
    const event=JSON.parse(frame);
    if(event.error || ["error","response.failed","response.incomplete"].includes(event.type))throw Error("上游未完成生成");
    const delta=protocol==="chat" ? event.choices?.[0]?.delta?.content : event.type==="response.output_text.delta" ? event.delta : undefined;
    if(typeof delta==="string" && delta) {
      if(content.length+delta.length>64000)throw Error("生成内容过长");
      content+=delta;onDelta(delta);
    }
    if(protocol==="responses" && event.type==="response.completed") return {content};
  }
  throw Error("上游数据流意外中断");
}
