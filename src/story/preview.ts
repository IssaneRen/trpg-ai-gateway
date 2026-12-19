export type StoryPreview = (event:{type:"reset"}|{type:"delta";text:string;scene?:string})=>void;

// Emit only the root JSON object's narrative string; skip choices, scores and inside-string matches.
function narrative(raw:string) {
  const source=raw.trimStart().replace(/^```(?:json)?\s*/i,"");
  if(source[0]!=="{")return "";
  let depth=1, key=true;
  for(let i=1;i<source.length && depth;i++) {
    const c=source[i];
    if(c==='"') {
      const start=i++;
      while(i<source.length && source[i]!=='"') {if(source[i]==="\\")i++;i++;}
      if(i>=source.length)break;
      if(depth===1 && key && source.slice(start,i+1)==='"text"') {
        const match=/^\s*:\s*"((?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*)/.exec(source.slice(i+1));
        if(!match)return "";
        return (JSON.parse('"'+match[1]+'"') as string).replace(/[\uD800-\uDBFF]$/,"").slice(0,6000);
      }
      if(depth===1)key=false;
    } else if(c==="{" || c==="[")depth++;
    else if(c==="}" || c==="]")depth--;
    else if(depth===1 && c===",")key=true;
  }
  return "";
}

export function previewText(send:StoryPreview) {
  let raw="",emitted=0;
  return (part:string)=>{
    raw+=part;
    if(raw.length>64000)throw Error("生成内容过长");
    const text=narrative(raw);
    if(text.length>emitted){send({type:"delta",text:text.slice(emitted)});emitted=text.length;}
  };
}
