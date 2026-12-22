import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { validateBinaryAssetBuffer } from './binary-assets.mjs';

const execFileAsync = promisify(execFile);

function scanBlenderDirs(roots) {
  const hits = [];
  for (const root of roots) {
    if (!root || !existsSync(root)) continue;
    const direct = path.join(root, process.platform === 'win32' ? 'blender.exe' : 'blender');
    if (existsSync(direct)) hits.push(direct);
    let entries = [];
    try { entries = readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const nested = path.join(root, ent.name, process.platform === 'win32' ? 'blender.exe' : 'blender');
      if (existsSync(nested)) hits.push(nested);
    }
  }
  return hits;
}

export function detectLocalBlender(env = process.env) {
  const pinned = String(env.BLENDER_PATH || '').trim();
  if (pinned && existsSync(pinned)) return { found: true, path: path.resolve(pinned), source: 'env' };
  const roots = process.platform === 'win32'
    ? [
      path.join(env.ProgramFiles || 'C:\\Program Files', 'Blender Foundation'),
      'E:\\Tools\\Blender',
      'D:\\Tools\\Blender',
      'C:\\Tools\\Blender',
    ]
    : ['/usr/bin', '/usr/local/bin', '/Applications/Blender.app/Contents/MacOS'];
  const candidates = scanBlenderDirs(roots);
  if (candidates.length > 0) {
    candidates.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
    return { found: true, path: candidates[0], source: 'local_scan' };
  }
  return { found: false, path: null, source: null };
}

export async function probeBlenderVersion(blenderPath, timeoutMs = 10_000) {
  if (!blenderPath || !existsSync(blenderPath)) return null;
  try {
    const { stdout } = await execFileAsync(blenderPath, ['--version'], {
      windowsHide: true,
      timeout: timeoutMs,
    });
    const m = /Blender\s+([\d.]+)/iu.exec(stdout || '');
    return m ? m[1] : 'unknown';
  } catch {
    return null;
  }
}

export async function runBlenderPythonScript({
  blenderPath,
  scriptSource,
  scriptArgs = [],
  timeoutMs = 90_000,
  signal = undefined,
}) {
  if (!blenderPath || !existsSync(blenderPath)) {
    throw new Error('未检测到本机 Blender 可执行文件，请安装 Blender 或配置 BLENDER_PATH。');
  }
  const stageDir = await mkdtemp(path.join(os.tmpdir(), 'tf-blender-'));
  const scriptFile = path.join(stageDir, 'build_asset.py');
  try {
    await writeFile(scriptFile, String(scriptSource || ''), 'utf8');
    const args = ['--background', '--factory-startup', '--python-exit-code', '1', '--python', scriptFile, '--', ...scriptArgs];
    const { stdout, stderr } = await execFileAsync(blenderPath, args, {
      cwd: stageDir,
      windowsHide: true,
      timeout: timeoutMs,
      signal,
      maxBuffer: 8 * 1024 * 1024,
    });
    return { ok: true, stdout: String(stdout || ''), stderr: String(stderr || '') };
  } finally {
    await rm(stageDir, { recursive: true, force: true, maxRetries: 4 }).catch(() => {});
  }
}

const STARTER_BPY_GENERATOR = `
import argparse, json, math, os, sys
import bpy, mathutils

def clear_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)

def make_material(name, color, metallic=0.1, roughness=0.45, emission=None, texture_path=None):
    mat = bpy.data.materials.new(name=name)
    mat.use_nodes = True
    bsdf = mat.node_tree.nodes.get("Principled BSDF")
    bsdf.inputs["Base Color"].default_value = (*color, 1.0)
    bsdf.inputs["Metallic"].default_value = metallic
    bsdf.inputs["Roughness"].default_value = roughness
    if emission:
        if "Emission Color" in bsdf.inputs:
            bsdf.inputs["Emission Color"].default_value = (*emission, 1.0)
        if "Emission Strength" in bsdf.inputs:
            bsdf.inputs["Emission Strength"].default_value = 4.0
    if texture_path and os.path.isfile(texture_path):
        tex = mat.node_tree.nodes.new("ShaderNodeTexImage")
        tex.image = bpy.data.images.load(texture_path)
        tex.image.pack()
        mat.node_tree.links.new(tex.outputs["Color"], bsdf.inputs["Base Color"])
    return mat

def add_beveled_box(name, loc, scale, mat, bevel=0.06):
    bpy.ops.mesh.primitive_cube_add(size=1.0, location=loc)
    obj = bpy.context.active_object
    obj.name = name
    obj.scale = scale
    bpy.ops.object.transform_apply(scale=True)
    if bevel > 0:
        mod = obj.modifiers.new("Bevel", "BEVEL")
        mod.width = bevel
        mod.segments = 2
        bpy.ops.object.modifier_apply(modifier=mod.name)
    obj.data.materials.append(mat)
    return obj

def build_vehicle(tex):
    body_mat = make_material("Chassis", (0.08, 0.55, 0.88), metallic=0.75, roughness=0.22)
    glass_mat = make_material("CabinGlass", (0.04, 0.08, 0.14), metallic=0.15, roughness=0.08)
    tire_mat = make_material("Tire", (0.05, 0.05, 0.06), metallic=0.05, roughness=0.85)
    rim_mat = make_material("Rim", (0.78, 0.80, 0.84), metallic=0.9, roughness=0.18)
    head_mat = make_material("Headlight", (1.0, 0.96, 0.82), emission=(1.0, 0.96, 0.82))
    tail_mat = make_material("Taillight", (1.0, 0.12, 0.18), emission=(1.0, 0.12, 0.18))
    add_beveled_box("ChassisLower", (0, 0, 0.58), (1.92, 4.45, 0.56), body_mat, 0.10)
    add_beveled_box("Cabin", (0, -0.18, 1.08), (1.56, 2.05, 0.52), glass_mat, 0.09)
    add_beveled_box("Spoiler", (0, -2.02, 1.02), (1.76, 0.28, 0.08), body_mat, 0.02)
    add_beveled_box("Headlights", (0, 2.21, 0.62), (1.55, 0.08, 0.16), head_mat, 0.01)
    add_beveled_box("Taillights", (0, -2.21, 0.66), (1.62, 0.08, 0.14), tail_mat, 0.01)
    for sx in (-0.94, 0.94):
        for sy in (-1.34, 1.38):
            bpy.ops.mesh.primitive_cylinder_add(vertices=20, radius=0.36, depth=0.26, location=(sx, sy, 0.36), rotation=(0, math.pi / 2, 0))
            w = bpy.context.active_object
            w.data.materials.append(tire_mat)
            bpy.ops.mesh.primitive_cylinder_add(vertices=12, radius=0.22, depth=0.28, location=(sx, sy, 0.36), rotation=(0, math.pi / 2, 0))
            r = bpy.context.active_object
            r.data.materials.append(rim_mat)

def build_tower(tex, height=28.0):
    wall_mat = make_material("Facade", (0.14, 0.18, 0.28), metallic=0.35, roughness=0.32, texture_path=tex)
    trim_mat = make_material("SteelTrim", (0.09, 0.11, 0.15), metallic=0.65, roughness=0.35)
    neon_mat = make_material("NeonBand", (0.12, 0.92, 1.0), emission=(0.12, 0.92, 1.0))
    add_beveled_box("Podium", (0, 0, 2.5), (12.0, 12.0, 5.0), trim_mat, 0.12)
    add_beveled_box("TowerCore", (0, 0, 5.0 + (height - 5.0) * 0.5), (10.2, 10.2, height - 5.0), wall_mat, 0.15)
    add_beveled_box("CrownNeon", (0, 0, height - 0.6), (10.6, 10.6, 0.45), neon_mat, 0.04)
    add_beveled_box("RoofHVAC", (-2.2, 1.6, height + 1.1), (3.2, 2.8, 2.2), trim_mat, 0.08)

def build_prop(tex):
    metal = make_material("PropMetal", (0.16, 0.19, 0.24), metallic=0.7, roughness=0.32, texture_path=tex)
    glow = make_material("PropGlow", (1.0, 0.78, 0.35), emission=(1.0, 0.78, 0.35))
    bpy.ops.mesh.primitive_cylinder_add(vertices=12, radius=0.14, depth=6.2, location=(0, 0, 3.1))
    bpy.context.active_object.data.materials.append(metal)
    add_beveled_box("LampArm", (0, 0.65, 6.1), (0.16, 1.4, 0.16), metal, 0.02)
    add_beveled_box("LampHead", (0, 1.25, 5.95), (0.34, 0.52, 0.14), glow, 0.02)

def render_preview(output_png):
    scene = bpy.context.scene
    scene.render.engine = "BLENDER_WORKBENCH"
    scene.render.resolution_x = 512
    scene.render.resolution_y = 384
    scene.render.image_settings.file_format = "PNG"
    scene.display.shading.light = "STUDIO"
    scene.display.shading.color_type = "MATERIAL"
    cam_data = bpy.data.cameras.new("PreviewCam")
    cam_obj = bpy.data.objects.new("PreviewCam", cam_data)
    scene.collection.objects.link(cam_obj)
    scene.camera = cam_obj
    meshes = [o for o in bpy.data.objects if o.type == "MESH"]
    xs, ys, zs = [], [], []
    for o in meshes:
        for v in o.bound_box:
            w = o.matrix_world @ mathutils.Vector(v)
            xs.append(w.x); ys.append(w.y); zs.append(w.z)
    if xs:
        cx, cy, cz = (min(xs)+max(xs))*0.5, (min(ys)+max(ys))*0.5, (min(zs)+max(zs))*0.5
        span = max(max(xs)-min(xs), max(ys)-min(ys), max(zs)-min(zs), 1.0)
    else:
        cx, cy, cz, span = 0.0, 0.0, 1.0, 4.0
    cam_obj.location = (cx + span * 1.35, cy - span * 1.55, cz + span * 0.85)
    direction = mathutils.Vector((cx, cy, cz)) - cam_obj.location
    cam_obj.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()
    os.makedirs(os.path.dirname(os.path.abspath(output_png)), exist_ok=True)
    scene.render.filepath = os.path.abspath(output_png)
    bpy.ops.render.render(write_still=True)

def main():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    ap = argparse.ArgumentParser()
    ap.add_argument("--kind", default="vehicle")
    ap.add_argument("--height", type=float, default=28.0)
    ap.add_argument("--texture", default="")
    ap.add_argument("--output", required=True)
    ap.add_argument("--preview", default="")
    args = ap.parse_args(argv)
    clear_scene()
    tex = args.texture if args.texture and os.path.isfile(args.texture) else None
    if args.kind == "vehicle":
        build_vehicle(tex)
    elif args.kind == "building":
        build_tower(tex, height=args.height)
    else:
        build_prop(tex)
    os.makedirs(os.path.dirname(os.path.abspath(args.output)), exist_ok=True)
    if args.output.lower().endswith(".fbx"):
        bpy.ops.export_scene.fbx(filepath=args.output, use_selection=False, path_mode="COPY", embed_textures=True)
    else:
        bpy.ops.export_scene.gltf(filepath=args.output, export_format="GLB", export_yup=True)
    if args.preview:
        render_preview(args.preview)

if __name__ == "__main__":
    main()
`;

async function validateOptionalPreview(absPreview) {
  if (!absPreview || !existsSync(absPreview)) return null;
  const pBuf = await readFile(absPreview);
  validateBinaryAssetBuffer(absPreview, pBuf);
  return absPreview;
}

export async function buildBlenderPbrAsset({
  blenderPath,
  kind = 'vehicle',
  height = 28,
  texturePath = '',
  outputPath,
  previewPath = '',
  customScript = null,
  timeoutMs = 90_000,
  signal = undefined,
}) {
  const absOut = path.resolve(outputPath);
  const absPreview = previewPath ? path.resolve(previewPath) : '';
  await mkdir(path.dirname(absOut), { recursive: true });
  if (absPreview) await mkdir(path.dirname(absPreview), { recursive: true });
  const scriptArgs = ['--kind', String(kind), '--height', String(height), '--output', absOut];
  if (texturePath && existsSync(texturePath)) scriptArgs.push('--texture', path.resolve(texturePath));
  if (absPreview) scriptArgs.push('--preview', absPreview);
  const execRes = await runBlenderPythonScript({
    blenderPath,
    scriptSource: customScript || STARTER_BPY_GENERATOR,
    scriptArgs,
    timeoutMs,
    signal,
  });
  if (!existsSync(absOut)) throw new Error(`Blender 未生成目标 3D 资产文件：${absOut}`);
  const buf = await readFile(absOut);
  validateBinaryAssetBuffer(absOut, buf);
  return {
    ok: true,
    outputPath: absOut,
    previewPath: await validateOptionalPreview(absPreview),
    bytes: buf.length,
    sha256: createHash('sha256').update(buf).digest('hex'),
    stdout: execRes.stdout.slice(-400),
  };
}

export function formatBlenderPromptBlock(blenderInfo) {
  if (!blenderInfo?.found) return '';
  return [
    '## 可用本地 3D 建模工具链（Blender 无头 Python `bpy` · 零额外 API Key）',
    `- 已检测到本机 Blender：\`${blenderInfo.path}\`${blenderInfo.version ? ` (v${blenderInfo.version})` : ''}`,
    '- 涉及高精度 3D 资产（车辆、建筑、场景道具）时，可通过编写无头 `bpy` 脚本调用 `blender --background --factory-startup --python <script.py> -- --output <model.glb|.fbx>` 生成带倒角、分离结构件与 PBR 贴图的 3D 模型并直接导出至工程资产目录。',
  ].join('\n');
}
