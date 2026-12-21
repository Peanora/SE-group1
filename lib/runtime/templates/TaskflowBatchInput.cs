#if UNITY_EDITOR && ENABLE_INPUT_SYSTEM
using UnityEngine;
using UnityEngine.InputSystem;

// Batch PlayMode has no focused Game View. Keep simulated keyboard events in the player update.
internal static class TaskflowBatchInput
{
    [RuntimeInitializeOnLoadMethod(RuntimeInitializeLoadType.BeforeSceneLoad)]
    static void Configure()
    {
        if (!Application.isBatchMode) return;
        InputSystem.settings.backgroundBehavior = InputSettings.BackgroundBehavior.IgnoreFocus;
        InputSystem.settings.editorInputBehaviorInPlayMode =
            InputSettings.EditorInputBehaviorInPlayMode.AllDeviceInputAlwaysGoesToGameView;
    }
}
#endif
