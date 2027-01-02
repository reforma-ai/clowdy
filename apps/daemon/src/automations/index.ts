export {
    agentStepPrompt,
    automationChatPolicy,
    automationResultInstruction,
    buildPromptAutomation,
    crashRetryPrompt,
    openStepReminderPrompt,
    restartResumePrompt,
    scriptFailurePrompt,
} from './prompts';
export {
    buildScriptEnv,
    killInterruptedScript,
    readScriptLog,
    runAutomationScript,
    scriptContextPath,
    scriptLogPath,
    terminateProcessTree,
} from './scripts';
export {
    type AutomationProgressListener,
    AutomationService,
    type AutomationServiceDeps,
    type AutomationServiceOptions,
    type StartAutomationRunInput,
} from './service';

import type { AutomationService } from './service';

/** Recovers all non-terminal automation runs on daemon startup. */
export function recoverAutomations(automations: AutomationService): number {
    return automations.recover();
}
