export function validateUnrealProjectName(name) {
  if (typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name)
    || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu.test(name)) {
    throw Error('无效的 UE C++ 项目名');
  }
  return name;
}

export function createUprojectDocument({ projectName, engineVersion, projectMode }) {
  const doc = {
    FileVersion: 3, EngineAssociation: engineVersion, Category: '',
    Description: projectName + ' — Taskflow Managed Unreal Engine 5 Project',
    Plugins: ['PythonScriptPlugin', 'EditorScriptingUtilities', 'ChaosVehiclesPlugin', 'EnhancedInput']
      .map(Name => ({ Name, Enabled: true })),
  };
  if (projectMode === 'cpp') {
    doc.Modules = [{ Name: validateUnrealProjectName(projectName), Type: 'Runtime', LoadingPhase: 'Default' }];
  }
  return doc;
}

function target(name, suffix) {
  return `using UnrealBuildTool;

public class ${name}${suffix}Target : TargetRules
{
    public ${name}${suffix}Target(TargetInfo Target) : base(Target)
    {
        Type = TargetType.${suffix || 'Game'};
        DefaultBuildSettings = BuildSettingsVersion.Latest;
        IncludeOrderVersion = EngineIncludeOrderVersion.Latest;
        ExtraModuleNames.Add("${name}");
    }
}
`;
}

export function buildUnrealCppScaffold({ projectName, engineVersion }) {
  const name = validateUnrealProjectName(projectName);
  const root = 'Source/' + name;
  const doc = createUprojectDocument({ projectName, engineVersion, projectMode: 'cpp' });
  return {
    [name + '.uproject']: JSON.stringify(doc, null, 2) + '\n',
    [root + '.Target.cs']: target(name, ''),
    [root + 'Editor.Target.cs']: target(name, 'Editor'),
    [root + '/' + name + '.Build.cs']: `using UnrealBuildTool;

public class ${name} : ModuleRules
{
    public ${name}(ReadOnlyTargetRules Target) : base(Target)
    {
        PCHUsage = PCHUsageMode.UseExplicitOrSharedPCHs;
        PublicDependencyModuleNames.AddRange(new string[] { "Core", "CoreUObject", "Engine", "InputCore", "EnhancedInput" });
    }
}
`,
    [root + '/' + name + '.h']: '#pragma once\n#include "CoreMinimal.h"\n',
    [root + '/' + name + '.cpp']: `#include "${name}.h"
#include "Modules/ModuleManager.h"

IMPLEMENT_PRIMARY_GAME_MODULE(FDefaultGameModuleImpl, ${name}, "${name}");
`,
    [root + '/Core/CoreRules.h']: '#pragma once\nnamespace CoreRules { int Remaining(int current, int cost); }\n',
    [root + '/Core/CoreRules.cpp']: `#include "CoreRules.h"

int CoreRules::Remaining(int current, int cost)
{
    if (current <= 0 || cost >= current) return 0;
    return cost > 0 ? current - cost : current;
}
`,
    'Tests/Core/core_tests.cpp': `#include "../../Source/${name}/Core/CoreRules.h"

int main()
{
    using CoreRules::Remaining;
    return Remaining(5, 2) == 3 && Remaining(2, 5) == 0 && Remaining(3, -1) == 3 ? 0 : 1;
}
`,
  };
}
