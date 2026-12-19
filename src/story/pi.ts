/*!
 * Pi (c) 2026 Earendil Inc.  |  TypeBox (c) 2017-2026 Haydn Paterson
 * MIT License
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import { runAgentLoop, type AgentMessage, type StreamFn } from "@earendil-works/pi-agent-core";
import { contentText, createAssistantMessageEventStream, getSystemMessageText, type AssistantMessage } from "@earendil-works/pi-ai";
import type { AiProvider, ChatMessage, ProviderChatRequest } from "../types.js";

const historyLimit = 24_000;

// Trim only old generated prose. A campaign's trusted clue list, the current
// action and the authoritative state are never summarized by another model.
function compact(message: AgentMessage): AgentMessage {
  if (message.role !== "user" || typeof message.content !== "string" || message.content.length <= historyLimit)
    return message;
  // Pi requires a non-throwing context transform.
  let data;
  try { data = JSON.parse(message.content); } catch { return message; }
  const history = data?.历史;
  if (!Array.isArray(history)) return message;
  let length = JSON.stringify(history).length;
  if (length <= historyLimit) return message;
  for (const entry of history) {
    if (length <= historyLimit) break;
    if (!entry || typeof entry !== "object") continue;
    for (const key of ["当时的正文", "当时的经过含转述"]) {
      const text = entry[key];
      if (typeof text !== "string" || text.length < 240) continue;
      const abridged = "〔前文省略〕" + text.slice(-180).replace(/^[\uDC00-\uDFFF]/, "");
      length -= JSON.stringify(text).length - JSON.stringify(abridged).length;
      entry[key] = abridged;
    }
  }
  return {...message, content:JSON.stringify(data)};
}

// Pi owns only the turn. Credentials, the actual HTTP/Cursor transport, schema,
// timeouts and model fallback stay with the existing gateway. The transport
// exposes no usage counters or prices, so no billing data is inferred here.
const cost = {input:0, output:0, cacheRead:0, cacheWrite:0};
function forward(client: AiProvider, request: ProviderChatRequest): StreamFn {
  return (model, context, options) => {
    const stream = createAssistantMessageEventStream();
    const block = {type:"text" as const, text:""};
    const partial: AssistantMessage = {
      role:"assistant", api:model.api, provider:model.provider, model:model.id, content:[block],
      stopReason:"pending", timestamp:Date.now(), usage:{...cost, totalTokens:0, cost:{...cost, total:0}}
    };
    const signal = options?.signal;
    async function submit() {
      try {
        signal?.throwIfAborted();
        const messages = context.messages.map((m): ChatMessage => {
          if (m.role === "system") return {role:m.role, content:getSystemMessageText(m)};
          if (m.role === "user") return {role:m.role, content:contentText(m.content)};
          throw Error("文游上下文角色无效");
        });
        stream.push({type:"start", partial});
        stream.push({type:"text_start", contentIndex:0, partial});
        const {content} = await client.chat({...request, messages, signal, privateContent:true, jsonResponse:true,
          onTextDelta:request.onTextDelta && (delta => {
            signal?.throwIfAborted();
            if (block.text.length + delta.length > 64_000) throw Error("生成内容过长");
            block.text += delta;
            stream.push({type:"text_delta", contentIndex:0, partial, delta});
          })});
        signal?.throwIfAborted();
        if (!content || content.length > 64_000) throw Error("生成内容无效");
        block.text = content;
        partial.stopReason = "stop";
        stream.push({type:"text_end", contentIndex:0, partial, content});
        stream.push({type:"done", reason:"stop", message:partial});
      } catch {
        // Do not put an upstream error body (possibly containing the prompt) into Pi.
        partial.stopReason = signal?.aborted ? "aborted" : "error";
        partial.errorMessage = "文游作者请求未完成";
        stream.push({type:"error", reason:partial.stopReason, error:partial});
      }
    }
    void submit();
    return stream;
  };
}

export async function runStoryTurn(client: AiProvider, provider: string, model: string, request: ProviderChatRequest) {
  const {messages, signal, onTextDelta} = request;
  signal?.throwIfAborted();
  const [system, user] = messages;
  if (messages.length !== 2 || system.role !== "system" || user.role !== "user")
    throw Error("文游请求须包含一条剧本规则和一条回合数据");
  const timestamp = Date.now();
  const stop = new AbortController();
  try {
    const turns = await runAgentLoop([{role:"user", content:user.content, timestamp}], {
      messages:[{role:"system", content:system.content, timestamp}], tools:[]
    }, {
      model:{api:"story", id:model, name:model, provider, baseUrl:"", input:["text"], reasoning:false,
        contextWindow:0, maxTokens:0, cost},
      transformContext:async transcript => transcript.map(compact),
      convertToLlm:transcript => transcript,
      finishTurn:() => ({action:"end"})
    }, event => {
      if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
        signal?.throwIfAborted();
        onTextDelta?.(event.assistantMessageEvent.delta);
      }
    }, signal ? AbortSignal.any([signal,stop.signal]) : stop.signal, forward(client,request));
    signal?.throwIfAborted();
    const last = turns.at(-1);
    if (last?.role !== "assistant" || last.stopReason !== "stop") throw Error("文游作者请求未完成");
    return {content:contentText(last.content)};
  } catch (error) {
    stop.abort();
    throw error;
  }
}
