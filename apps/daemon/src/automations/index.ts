export {
    buildScriptEnv,
    killInterruptedScript,
    readScriptLog,
    runAutomationScript,
    SCRIPT_RESTART_INTERRUPTED_REASON,
    type ScriptProcessLiveness,
    scriptContextPath,
    scriptLogPath,
    terminateProcessTree,
} from './scripts';
export {
    type AutomationProgressListener,
    type AutomationRunController,
    AutomationService,
    type AutomationServiceDeps,
    type AutomationServiceOptions,
    type StartAutomationRunInput,
} from './service';
