import {existsSync,readFileSync} from "node:fs";
import type { Campaign } from "./campaign.js";
import type { Dimension } from "./ratings.js";

export type StoryGoal = {
  title:string;
  minimums:Record<string,number>;
  discovery?:{label:string;rule:string};
};

export type OpeningResponse = {
  action:string; text:string; choices:string[];
  guidance?:Record<string,string>;
  effects:Record<string,string|number>;
  progress:number; consequences:number; closure:number;
};

type StoryText = {
  role?:string;
  openingResponses?:OpeningResponse[];
  premise:string; opening:string; choices:string[]; cast:string; direction:string;
  privateOpening?:{knownBy:string;text:string};
};

export type Story = StoryText & {
  id:string; genre:string; title:string; role:string;
  redLine:string; ratingRules:{stepLimit:number;softAt:number};
  dimensions:Dimension[]; goal?:StoryGoal;
  campaign?:Campaign;
  edition?:number;
  editions?:Record<string,StoryText & {campaign?:Campaign}>;
  original?:StoryText;
};

export const stories: Story[] = JSON.parse(
  readFileSync(new URL("../../data/story/catalog.json", import.meta.url), "utf8")
);
if (!Array.isArray(stories) || !stories.length || new Set(stories.map(item => item.id)).size !== stories.length)
  throw Error("剧本目录缺失或有重复 ID");

for(const story of stories) {
  if(story.edition!==undefined && (!Number.isSafeInteger(story.edition) || story.edition<2))
    throw Error("剧本版本无效："+story.id);
  if(!/^[a-z0-9-]+$/.test(story.id))continue;
  const file=new URL("../../data/story/"+story.id+".campaign.json",import.meta.url);
  if(existsSync(file))story.campaign=JSON.parse(readFileSync(file,"utf8"));
}
