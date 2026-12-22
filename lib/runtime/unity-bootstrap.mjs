import path from 'node:path';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { access, cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { HttpError } from '../core/documents.mjs';
import { UNITY_DEFAULT_VERIFIERS, detectLocalUnityCli } from '../integrations/mcp-nl-installer.mjs';
import { unityIntent } from './unity-intent.mjs';
import { recordUnityBaseline } from './unity-baseline.mjs';

const execute = promisify(execFile);
export const localUnityId = 'taskflow-local-unity';


export function localUnityServer() {
  const cli = detectLocalUnityCli();
  if (!cli.found || !path.isAbsolute(cli.path)) throw new HttpError(422,'未检测到本机 Unity CLI，请安装或配置 UNITY_CLI_PATH。');
  return {id:localUnityId,enabled:true,transport:'stdio',command:cli.path,args:['mcp','--no-banner']};
}

export function unityHubEditorRoot(platform = process.platform, env = process.env) {
  if (platform === 'darwin') return '/Applications/Unity/Hub/Editor';
  if (platform === 'linux') return path.posix.join(os.homedir(), 'Unity', 'Hub', 'Editor');
  return path.win32.join(env.ProgramFiles || 'C:\\Program Files', 'Unity', 'Hub', 'Editor');
}

export function unityEditorBinaryPath(hubRoot, version, platform = process.platform) {
  const p = platform === 'win32' ? path.win32 : path.posix;
  if (platform === 'darwin') return p.join(hubRoot, version, 'Unity.app', 'Contents', 'MacOS', 'Unity');
  if (platform === 'linux') return p.join(hubRoot, version, 'Editor', 'Unity');
  return p.join(hubRoot, version, 'Editor', 'Unity.exe');
}

export function unityVersionFromEditorPath(editorPath, platform = process.platform) {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const normalized = p.normalize(editorPath);
  if (platform === 'darwin' || normalized.includes('Unity.app')) {
    const match = /[/\\](6000\.\d+\.\d+f\d+|[\d.]+[abfp]\d+)[/\\]Unity\.app[/\\]/u.exec(normalized);
    if (match) return match[1];
  }
  return p.basename(p.dirname(p.dirname(normalized)));
}

export function unityProjectTemplatesDir(editorPath, platform = process.platform) {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const normalized = p.normalize(editorPath);
  if (platform === 'darwin' || normalized.includes('Unity.app')) {
    return p.join(p.dirname(p.dirname(normalized)), 'Resources', 'PackageManager', 'ProjectTemplates');
  }
  return p.join(p.dirname(normalized), 'Data', 'Resources', 'PackageManager', 'ProjectTemplates');
}

async function templateFor(kind) {
  const hub = unityHubEditorRoot();
  const pinned = process.env.UNITY_EDITOR_PATH;
  const editors = pinned ? [pinned] : (await readdir(hub).catch(()=>[]))
    .filter(v=>/^6000\.\d+\.\d+f\d+$/u.test(v))
    .sort((a,b)=>b.localeCompare(a,'en',{numeric:true})).map(v=>unityEditorBinaryPath(hub,v));
  for (const editor of editors) {
    const version = unityVersionFromEditorPath(editor);
    if (!path.isAbsolute(editor) || !/^6000\.\d+\.\d+f\d+$/u.test(version)) continue;
    const dir = unityProjectTemplatesDir(editor);
    const name = (await readdir(dir).catch(()=>[])).find(n=>n.startsWith('com.unity.template.'+kind+'-') && n.endsWith('.tgz'));
    if (name && await access(editor).then(()=>true,()=>false)) return {editor,version,archive:path.join(dir,name)};
  }
  throw new HttpError(422,'找不到匹配的 Unity 6 正式版及 '+kind+' 模板，请检查 Hub 安装或 UNITY_EDITOR_PATH。');
}

async function put(root,file,data) {
  const dest = path.join(root,file);
  await mkdir(path.dirname(dest),{recursive:true});
  await writeFile(dest,typeof data==='string'?data:JSON.stringify(data,null,2)+'\n');
}

const sceneTest = 'using NUnit.Framework;\nusing UnityEngine.SceneManagement;\n';
export async function writeUnityTests(root,dependencies) {
  for (const mode of ['EditMode','PlayMode']) {
    const dir = 'Assets/Tests/'+mode+'/';
    const name = 'Bootstrap'+mode;
    const batchInput=mode==='PlayMode' && dependencies['com.unity.inputsystem'];
    if (batchInput) {
      const template=new URL('./templates/TaskflowBatchInput.cs',import.meta.url);
      await put(root,dir+'TaskflowBatchInput.cs',await readFile(template,'utf8'));
    }
    await put(root,dir+name+'.asmdef',{name,optionalUnityReferences:['TestAssemblies'],
      ...(batchInput ? {references:['Unity.InputSystem']} : {}),
      includePlatforms:mode==='EditMode'?['Editor']:[]});
    const body = mode==='EditMode'
      ? '    [Test] public void HasBuildScene() { Assert.Greater(SceneManager.sceneCountInBuildSettings, 0); }'
      : '    [UnityEngine.TestTools.UnityTest] public System.Collections.IEnumerator LoadsEntryScene()\n'
        +'    {\n        yield return SceneManager.LoadSceneAsync(0);\n        Assert.IsTrue(SceneManager.GetSceneByBuildIndex(0).isLoaded);\n    }';
    await put(root,dir+name+'.cs',sceneTest+'public class '+name+'\n{\n'+body+'\n}\n');
  }
  await put(root,'scripts/run-unity-tests.mjs',await readFile(new URL('./templates/run-unity-tests.mjs',import.meta.url),'utf8'));
}

async function addMetadata(root) {
  const base = path.join(root,'Assets/Tests');
  const paths = ['Assets/Tests',...(await readdir(base,{recursive:true})).map(f=>'Assets/Tests/'+f)];
  for (const file of paths) {
    const folder = (await lstat(path.join(root,file))).isDirectory();
    const importer = folder ? 'folderAsset: yes\nDefaultImporter' : file.endsWith('.cs') ? 'MonoImporter' : 'AssemblyDefinitionImporter';
    await put(root,file+'.meta','fileFormatVersion: 2\nguid: '+randomBytes(16).toString('hex')+'\n'+importer+':\n  externalObjects: {}\n');
  }
}

async function scaffold(root,kind,product) {
  await mkdir(root);
  localUnityServer();
  const {editor,archive,version} = await templateFor(kind);
  const tar = process.platform === 'win32'
    ? path.join(process.env.SystemRoot || 'C:\\Windows','System32','tar.exe')
    : '/usr/bin/tar';
  const dirs = ['Assets','Packages','ProjectSettings'].map(n=>'package/ProjectData~/'+n);
  await execute(tar,['-xzf',archive,'--strip-components','2','-C',root,...dirs],{windowsHide:true,timeout:60000});
  for (const entry of ['TutorialInfo','TutorialInfo.meta','Readme.asset','Readme.asset.meta','Welcome','Welcome.meta']) {
    await rm(path.join(root,'Assets',entry),{recursive:true,force:true});
  }
  await rm(path.join(root,'ProjectSettings','Packages','com.unity.learn.iet-framework'),{recursive:true,force:true});
  const packages = JSON.parse(await readFile(path.join(root,'Packages/manifest.json'),'utf8'));
  if (!packages.dependencies['com.unity.test-framework']) throw new HttpError(422,'安装的模板缺少 Unity Test Framework。');
  for (const pkg of ['collab-proxy','visualscripting','ide.rider','ide.visualstudio','ai.navigation','learn.iet-framework']) {
    delete packages.dependencies['com.unity.'+pkg];
  }
  packages.dependencies['com.unity.pipeline'] ||= '1.2.0';
  await put(root,'Packages/manifest.json',packages);
  // Re-resolve the template lock with Pipeline on first import.
  await rm(path.join(root,'Packages/packages-lock.json'),{force:true});
  await put(root,'ProjectSettings/ProjectVersion.txt','m_EditorVersion: '+version+'\n');
  const file = 'ProjectSettings/ProjectSettings.asset';
  const settings = await readFile(path.join(root,file),'utf8');
  await put(root,file,settings.replace(/^  productGUID: .*$/mu,'  productGUID: '+randomBytes(16).toString('hex'))
    .replace(/^  productName: .*$/mu,()=> '  productName: '+JSON.stringify(product)));
  await put(root,'.gitignore','/[Ll]ibrary/\n/[Tt]emp/\n/[Oo]bj/\n/[Ll]ogs/\n/[Uu]serSettings/\n/[Bb]uild*/\n/.vs/\n/.idea/\n*.csproj\n*.sln*\n');
  await put(root,'.gitattributes','* -text\n');
  await writeUnityTests(root,packages.dependencies);
  await addMetadata(root);
  await put(root,'.taskflow/project.json',{version:1,name:product,archetype:'game-engine',languages:['csharp'],
    frameworks:['Unity','URP'],commands:{test:'node scripts/run-unity-tests.mjs'},mcpTools:[localUnityId],
    mcpVerifiers:UNITY_DEFAULT_VERIFIERS.map(v=>({...v,serverId:localUnityId}))});
  await importProject(editor,root,true);
}

async function importProject(editor,root,retry) {
  const log = path.join(root,'import.log');
  try {
    await execute(editor,['-batchmode','-nographics','-quit','-projectPath',root,'-logFile',log],
      {cwd:os.tmpdir(),timeout:600000,windowsHide:true});
    await access(path.join(root,'Packages/packages-lock.json'));
    const output = await readFile(log,'utf8');
    if (/error CS\d+|Error resolving packages|Failed to resolve packages/iu.test(output)) throw Error('Unity 包或编译失败');
  } catch (error) {
    const code = error.killed ? '导入超时' : '导入失败';
    const logText = await readFile(log,'utf8').catch(()=>'');
    if (retry && /ECONNRESET|ETIMEDOUT|EAI_AGAIN/iu.test(logText)) return importProject(editor,root,false);
    const detail = logText.split('\n').filter(s=>/error CS\d+|license error|failed to resolve|error resolving|aborting|ECONNRESET|ETIMEDOUT|EAI_AGAIN/iu.test(s)).slice(-3);
    throw new HttpError(422,'Unity '+code+'，请检查编辑器许可与包下载。'+detail.join(' ').slice(0,450));
  }
}

async function prepareRepository(stage,kind,product) {
  const seed = path.join(stage,'seed');
  const repo = path.join(stage,'repo');
  await scaffold(seed,kind,product);
  await mkdir(repo);
  for (const name of ['Assets','Packages','ProjectSettings','scripts','.taskflow','.gitattributes','.gitignore']) {
    await cp(path.join(seed,name),path.join(repo,name),{recursive:true});
  }
  const git = args=>execute('git',args,{cwd:repo,windowsHide:true});
  await git(['init','-q','-b','main']);
  await git(['add','-A']);
  await git(['-c','user.name=Taskflow','-c','user.email=taskflow@localhost','commit','--no-gpg-sign','-qm','Initialize Unity '+kind+' project']);
  return repo;
}

const initializing = new Set();
export async function copyUnityEntries(repo,root) {
  for (const entry of await readdir(repo)) await cp(path.join(repo,entry),path.join(root,entry),{recursive:true,force:false,errorOnExist:true});
}

export async function bootstrapUnity(repoPath,request,directory) {
  const kind = unityIntent(request);
  if (!kind || typeof repoPath!=='string' || !path.isAbsolute(repoPath)) return false;
  const root = await realpath(repoPath).catch(()=>null);
  if (!root || !(await lstat(root)).isDirectory()) throw new HttpError(400,'请选择已存在的项目文件夹。');
  if (path.dirname(root)===root) throw new HttpError(400,'不能在磁盘根目录创建项目。');
  const key = root.toLowerCase();
  if (initializing.has(key)) throw new HttpError(409,'此目录正在初始化 Unity 工程。');
  initializing.add(key);
  try {
    if ((await readdir(root)).length) return false;
    if ((await lstat(repoPath)).isSymbolicLink()) throw new HttpError(400,'请使用真实文件夹创建 Unity 工程。');
    if (process.platform!=='win32') throw new HttpError(422,'当前自动创建 Unity 工程支持 Windows。');
    const stage = await mkdtemp(path.join(os.tmpdir(),'tf-seed-'));
    try {
      const repo = await prepareRepository(stage,kind,path.basename(root));
      if (directory) {
        const { stdout } = await execute('git',['rev-parse','HEAD'],{cwd:repo,windowsHide:true});
        await recordUnityBaseline(directory,root,stdout.trim(),repo);
      }
      if ((await readdir(root)).length) throw new HttpError(409,'目录内容已变化，取消写入。');
      await copyUnityEntries(repo,root);
      return true;
    } finally {
      await rm(stage,{recursive:true,force:true,maxRetries:6,retryDelay:250}).catch(error=>{
        console.warn('Unity 临时目录稍后清理',stage,error.code);
        setTimeout(()=>rm(stage,{recursive:true,force:true,maxRetries:3})
          .catch(err=>console.warn('Unity 临时目录仍被占用',stage,err.code)),30000).unref();
      });
    }
  } finally {
    initializing.delete(key);
  }
}
