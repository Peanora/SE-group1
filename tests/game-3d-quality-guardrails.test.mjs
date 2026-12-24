import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GAME_3D_QUALITY_RULES, is3dGameContext, select3dQualityRulesForTask,
  format3dWorkerGuidance, format3dReviewChecklist,
} from '../lib/agentic/workflow/domain-packs/game-3d-quality.mjs';
import { unity3dEngineMapping, unityDomainPack } from '../lib/agentic/workflow/domain-packs/unity.mjs';
import { workerExperience } from '../lib/agentic/workflow/worker-context.mjs';
import { presentationReviewBrief } from '../lib/agentic/review/seats.mjs';
import { buildPresentationReviewPacket } from '../lib/agentic/experience/presentation-review.mjs';

const game = {requirements:'制作 3D 城市驾驶游戏', repositoryProfile:{engine:'unity', productKind:'game'}};
const select = (task, options = {}) => select3dQualityRulesForTask({...game, task, ...options});
const worker = (task, facts = game) => workerExperience(facts.spec, {tasks:[task]}, facts);
const ids = rules => rules.map(rule => rule.id);

test('24 contiguous advisory rules with no new proof invariants', () => {
  assert.deepEqual(ids(GAME_3D_QUALITY_RULES), Array.from({length:24}, (_, i) => 'G3D-' + String(i+1).padStart(2,'0')));
  for (const rule of GAME_3D_QUALITY_RULES) {
    assert.ok(rule.title && rule.appliesTo.length && rule.guidance.length && rule.review.length);
    assert.deepEqual(rule.invariants, []);
  }
  assert.doesNotMatch(JSON.stringify(GAME_3D_QUALITY_RULES), /Assets\/|MonoBehaviour|URP|UObject|runtime-proof/);
});

test('all topics produce stable, bounded guidance and respect the task over the spec', () => {
  for (const title of new Set(GAME_3D_QUALITY_RULES.flatMap(rule => rule.appliesTo))) {
    const task = {title};
    const rules = select(task);
    assert.ok(rules.length >= 3 && rules.length <= 5, title);
    assert.ok(rules.every(rule => rule.appliesTo.includes(title)), title);
    assert.deepEqual(select(task, {maxRules:99}), rules);
    assert.deepEqual(select(task, {maxRules:3}), rules.slice(0,3));
    assert.deepEqual(select(task, {maxRules:1}), rules.slice(0,3));
    assert.ok(worker(task).game3dGuidance.length <= 1400);
  }
  const rules = select({writePaths:['src/AudioMixer.cs']}, {spec:{title:'3D game camera and lighting'}});
  assert.equal(rules[0].id, 'G3D-12');
  assert.ok(!ids(rules).includes('G3D-06'));
  assert.equal(select({description:'敌人寻路'})[0].id, 'G3D-16');
  assert.equal(select({acceptance:['独立打包']})[0].id, 'G3D-22');
  assert.equal(select({}, {spec:{summary:'相机'}})[0].id, 'G3D-06');
  assert.equal(format3dWorkerGuidance(rules,{maxChars:10}), '');
  assert.equal(format3dWorkerGuidance([]), '');
  assert.equal(format3dReviewChecklist([]), '');
});

test('scene workers preserve model diversity and materials without receiving unrelated rules', () => {
  const note = worker({title:'街区建筑场景布局'}).game3dGuidance;
  assert.match(note, /G3D-03.*多种.*建筑.*复制单栋/);
  assert.match(note, /G3D-08.*多材质.*URP/);
  assert.match(note, /等效实现.*不因可选检查阻塞/);
  assert.doesNotMatch(note, /G3D-12|G3D-16|runtime-proof/);
  assert.deepEqual(workerExperience({}, {tasks:[{title:'scene'},{title:'audio'}]}, game), {});
});

test('engine hints are scoped to selected topics and support external mappings', () => {
  const table = Object.values(unity3dEngineMapping).join(' ');
  for (const token of ['FixedUpdate','Update','LateUpdate','SphereCast','Cinemachine','Animator','BlendTree',
    'Humanoid','Generic','NavMeshAgent','Unscaled Time','SceneManager','OnDestroy','URP','Shader']) {
    assert.ok(table.includes(token), token);
  }
  const rules = select({title:'camera'}, {engine:'unreal', engineMapping:{unreal:{'G3D-06':'Spring Arm'}}});
  assert.match(format3dWorkerGuidance(rules), /Spring Arm/);
  assert.doesNotMatch(format3dWorkerGuidance(rules), /SphereCast/);
});

test('web, CLI, libraries and explicitly 2D projects receive zero worker and review injection', () => {
  for (const facts of [
    {requirements:'3D game dashboard', repositoryProfile:{productKind:'web'}},
    {requirements:'3D game export', repositoryProfile:{stackId:'node-cli'}},
    {requirements:'3D game tools', repositoryProfile:{productKind:'library'}},
    {requirements:'3D model viewer'},
    {...game, requirements:'Unity 2D 横版游戏'},
    {...game, requirements:'Unity game', spec:{dimension:'2D'}},
  ]) {
    const task = {title:'camera'};
    assert.equal(is3dGameContext({...facts,task}), false);
    assert.deepEqual(select3dQualityRulesForTask({...facts,task}), []);
    assert.deepEqual(worker(task,facts), {});
    assert.equal(presentationReviewBrief(facts), '');
  }
});

test('FPS without a visible body skips posture assertions', () => {
  const note = worker({title:'FPS movement camera'}, {...game,requirements:'3D FPS without a visible body'}).game3dGuidance;
  assert.match(note, /SphereCast/);
  assert.doesNotMatch(note, /G3D-01|characterUprightVerified|bounds.size/);
});

test('Generic rig and stylized low-poly are valid without mandatory retargeting or post FX', () => {
  const note = worker({title:'Generic rig animation'}).game3dGuidance;
  assert.match(note, /Humanoid 或 Generic/);
  const style = worker({title:'stylized low-poly lighting'}).game3dGuidance;
  assert.match(style, /按美术风格/);
  const hints = unityDomainPack.diagnosisHints().join('\n');
  assert.doesNotMatch(hints + style + note, /characterUprightVerified: true|bounds.size.y|必须.*Humanoid|ACES Tonemapping/);
});

test('review seats inspect captured composites and behavior, optional metadata adds no blockers', () => {
  const base = {presentationSpec:{profile:'rich'}, manifest:{entries:[]}};
  const packet = buildPresentationReviewPacket({...base,...game});
  assert.deepEqual(packet.blockers, buildPresentationReviewPacket(base).blockers);
  assert.deepEqual(packet.blockers, []);
  const brief = presentationReviewBrief({...game,presentationSpec:base.presentationSpec,evidenceManifest:base.manifest});
  assert.match(brief, /实际采集的合成截图.*输入/);
  assert.match(brief, /unverified.*禁止.*可选字段.*返工/);
  assert.match(brief, /G3D-03.*重复/);
  assert.match(brief, /G3D-07.*双控/);
  assert.match(presentationReviewBrief(game), /unverified/);
});
