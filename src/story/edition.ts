import type { Story } from "./stories.js";
import type { Turn } from "./game.js";

// Before the first rewrite, turns carried no edition. Resolve this before
// removing a turn for regeneration, even when regenerating round one.
export function forRun(story:Story, first?:Turn):Story {
  if (!first || first.edition===(story.edition ?? 2)) return story;
  const saved=first.edition===undefined ? story.original : story.editions?.[first.edition];
  if (!saved && first.edition===undefined) return story;
  // Optional details absent in the archive must not leak in from a newer draft.
  const base={...story,privateOpening:undefined,campaign:undefined,openingResponses:undefined};
  if (!saved) return {...base,premise:"",opening:"本局缺少对应版本的剧本，已保存的回合仍可回看。",choices:[]};
  return {...base,...saved,edition:first.edition};
}
