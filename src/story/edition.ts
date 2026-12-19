import type { Story } from "./stories.js";
import type { Turn } from "./game.js";

// Before the first rewrite, turns carried no edition. Resolve this before
// removing a turn for regeneration, even when regenerating round one.
export function forRun(story:Story, first?:Turn) {
  if (!first || first.edition || !story.original) return story;
  return {...story, ...story.original};
}
