import { CHAT_TITLE_INSTRUCTIONS } from '../chatTitle';
import { claudeCommitRecipe } from './commitRecipe';

import type { Recipe } from '../generate';

/** The run that writes a commit message, with the instructions that write a chat's title: the same arguments, so no tool, no session and none of the person's configuration. */
export const claudeTitleRecipe: Recipe = { ...claudeCommitRecipe, instructions: CHAT_TITLE_INSTRUCTIONS };
