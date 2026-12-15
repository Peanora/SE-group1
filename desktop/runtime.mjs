import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';

const execute = promisify(execFile);

// The Windows sandbox can restrict descendant processes started by a portable
// node.exe. Prefer the standard system installation when it meets our engine floor.
export async function controllerRuntime(
  resources,
  {
    programFiles = process.env.ProgramFiles,
    probe = async (file) =>
      (
        await execute(file, ['--version'], {
          timeout: 3000,
          windowsHide: true,
          env: { SystemRoot: process.env.SystemRoot },
        })
      ).stdout.trim(),
  } = {},
) {
  const bundled = path.join(resources, 'node.exe');
  if (!programFiles || !path.isAbsolute(programFiles)) return bundled;
  const system = path.join(programFiles, 'nodejs', 'node.exe');
  try {
    const version = await probe(system);
    const match = /^v(\d+)\.(\d+)\.\d+$/.exec(version);
    if (match && (+match[1] > 22 || (+match[1] === 22 && +match[2] >= 21))) return system;
  } catch {
    // The portable installation still supports the UI and local controller.
  }
  return bundled;
}
