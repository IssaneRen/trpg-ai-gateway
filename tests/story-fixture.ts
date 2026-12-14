import { vi } from "vitest";

// Test mechanics without needing the private catalog or real story prompts.
vi.mock("../src/story/stories.js", () => {
  const ids = ["room-bell","ferry-clock","mirror-print","fourteenth-line","stream","porter","provider",
    "affair","encore","nightshop","dating-show","campus","train","stall","letter"];
  const stories = ids.map(id => {
    const start:Record<string,number> = id==="room-bell" ? {suspense:12} : id==="encore"
      ? {man:74,cen:76,thrill:45} : {bond:50,risk:25,resource:60};
    return {
      id, genre:id.includes("-")?"推理":"日常", title:id, role:"测试角色", premise:"测试场景", opening:"第一幕",
      choices:["等一等","向前走","坐下来"], redLine:"离开", ratingRules:{stepLimit:4,softAt:80},
      dimensions:Object.entries(start).map(([key,initial])=>({key,initial,label:key,meaning:"状态",scale:"数值"})),
      goal:id==="room-bell" ? {title:"找到目标", minimums:{suspense:18}, discovery:{label:"发现",rule:"已发现"}} :
        id==="encore" ? {title:"达标",minimums:{man:80,cen:80,thrill:60}} : undefined,
      cast:"测试员",direction:"推进情节",
      privateOpening:id==="affair" ? {text:"只有测试员知道",knownBy:"测试员"} : undefined,
    };
  });
  return { stories };
});
