import { randomUUID } from 'node:crypto';
import { contentRevision, planningRevision } from '../../lib/planning-review.mjs';
import { validateEngineeringPlan } from '../../lib/engineering-plan.mjs';
import { engineeringTasks } from '../../lib/engineering-planner.mjs';

export const sourceCode = `export async function createApp() {
  return { handle({path}) {
    if (path === '/favicon.ico') return {status:204,headers:{},body:''};
    if (path === '/health') return {status:200,headers:{'content-type':'application/json'},body:'{"ok":true}'};
    return {status:200,headers:{'content-type':'text/html'},body:'<!doctype html><meta name="viewport" content="width=device-width"><h1 data-testid="heading">Ready</h1>'};
  }, close() {} };
}`;
export const proposal = { version: 1, id: 'joint', name: 'Frozen independent checks', sessions: [], steps: [
  { id: 'health', type: 'request', dependsOn: [], requirementIds: ['R'], request: { id: 'health_get', method: 'GET', path: '/health', assertions: [{ id: 'ok', op: 'status', value: 200 }] } },
], browser: { version: 1, sessions: ['reader'], steps: [
  { id: 'open', session: 'reader', requirementIds: ['R'], op: 'goto', path: '/' },
  { id: 'visible', session: 'reader', requirementIds: ['R'], op: 'visible', testId: 'heading', value: true },
  { id: 'text', session: 'reader', requirementIds: ['R'], op: 'text', testId: 'heading', value: 'Ready' },
] }, taskScopes: ['base', 'final'].map(taskId => ({ taskId, httpStepIds: ['health'], browserStepIds: ['visible', 'text'] })) };
export async function seedGraph(store) {
  const source = { filename: 'requirements.md', content: 'Visitors can read the welcome page and health endpoint.' };
  const project = await store.create({ name: 'Same candidate revalidation fixture', source });
  const spec = { title: 'Welcome', summary: source.content, goals: ['Read welcome'], roles: [], constraints: [], assumptions: [], questions: [], acceptanceScenarios: ['Welcome is visible'],
    stack: { frontend: 'HTML/CSS/JavaScript', backend: 'Node.js', storage: 'SQLite' },
    requirements: [{ id: 'R', title: 'Welcome', description: source.content, sourceQuote: source.content, acceptance: ['Health OK and welcome text'] }] };
  const specRevision = contentRevision(spec), runId = randomUUID(), identity = { projectId: project.id, runId };
  const engineeringPlan = validateEngineeringPlan({ spec, binding: { ...identity, specRevision }, proposal: {
    version: 1, title: 'Welcome', summary: source.content, entities: [],
    routes: [{ id: 'health', method: 'GET', path: '/health', roles: [], request: 'none', response: 'ok boolean', errors: [], requirementIds: ['R'] }],
    views: [{ id: 'home', path: '/', title: 'Welcome', requirementIds: ['R'], selectors: [{ testId: 'heading', role: 'heading' }] }],
    tasks: ['base', 'final'].map((id, index) => ({ id, title: id, description: 'Deliver the verified welcome app', dependsOn: index ? ['base'] : [], requirementIds: ['R'],
      writePaths: index ? ['docs/README.md'] : ['src/app.mjs'], inputs: ['requirements'], outputs: ['candidate'], acceptance: ['Run independent checks'] })),
  } });
  const run = { id: runId, projectId: project.id, workflowVersion: 2, sourceSnapshot: source, sourceRevision: contentRevision(source), sourceGeneration: 0,
    status: 'succeeded', stages: [], spec, specRevision, specQuestions: [], engineeringPlan, tasks: engineeringTasks(engineeringPlan),
    artifacts: [{ name: 'architecture.md', content: 'Welcome page' }], review: { passed: true, issues: [] }, approvals: { spec: { revision: specRevision } } };
  run.planRevision = planningRevision(run); run.approvals.plan = { revision: run.planRevision, specRevision };
  project.runs.push(run); await store.save(project); return identity;
}
