import {readFileSync} from "node:fs";
import type { Dimension } from "./ratings.js";

export type StoryGoal = {
  title:string;
  minimums:Record<string,number>;
  discovery?:{label:string;rule:string};
};

type Story = {
  id:string; genre:string; title:string; role:string; premise:string; opening:string;
  choices:string[]; redLine:string; ratingRules:{stepLimit:number;softAt:number};
  dimensions:Dimension[]; goal?:StoryGoal; cast:string; direction:string;
  privateOpening?:{knownBy:string;text:string};
};

export const stories: Story[] = JSON.parse(
  readFileSync(new URL("../../data/story/catalog.json", import.meta.url), "utf8")
);
if (!Array.isArray(stories) || !stories.length || new Set(stories.map(item => item.id)).size !== stories.length)
  throw Error("剧本目录缺失或有重复 ID");
