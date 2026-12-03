import { CHAT_TITLE_INSTRUCTIONS } from '../chatTitle';
import { cursorText } from './commitRecipe';

/** The run that writes a commit message, with the instructions that write a chat's title. */
export const cursorChatTitle = cursorText(CHAT_TITLE_INSTRUCTIONS);
