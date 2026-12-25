import { createContext, useContext } from 'react';

export interface ConversationPromptJump {
    canJumpToLastPrompt: boolean;
    jumpToLastPrompt: () => void;
}

export const ConversationPromptJumpContext = createContext<ConversationPromptJump | undefined>(undefined);

/** Read the prompt-jump state and scroll trigger provided by the enclosing `ConversationView`. */
export const useConversationPromptJump = () => useContext(ConversationPromptJumpContext);
