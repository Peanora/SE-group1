// Server-side dependency for the in-process test runtime. The real controller
// uses npm start with the sandbox executable, including for manual rechecks.
export function checkLocalColdStart(startRuntime) {
  return async workspace => {
    const app = await startRuntime({ workspace });
    let httpStatus;
    let stopped;
    try {
      const response = await fetch(app.url);
      await response.text();
      httpStatus = response.status;
    } finally {
      stopped = await app.stop();
    }
    return { command: 'isolated test runtime', httpStatus, passed: httpStatus === 200 && stopped.terminationConfirmed,
      terminationConfirmed: stopped.terminationConfirmed, skipped: false };
  };
}

// Mock only the planning and authoring responses. The MCP session, real Edge
// checks and archive replay run with the same code as a model-driven delivery.
export function withBrowserJourney(factory, label = 'Notes') {
  return role => {
    const delegate = factory(role);
    return {
      async chat(input) {
        const { purpose, messages } = input;
        const tool = (name, args) => ({
          content: '', finishReason: 'tool_calls', toolCalls: [{ id: 'op-' + name, name, arguments: args, argumentsText: JSON.stringify(args) }],
          receipt: { role, purpose, model: 'mock-native', finishReason: 'tool_calls', inputTokens: 40, outputTokens: 20, usageKnown: true, durationMs: 1 },
        });
        const title = (label === 'Demo' ? '[REQ-002]' : '[REQ-001]') + ' Home page';
        const file = 'tests/home.spec.mjs';
        const code = 'import { test, expect } from "./fixtures.mjs";\ntest("' + title +
          '", async ({ page }) => { await expect(page.locator("main")).toContainText("' + label + '"); });';
        const isMcp = Array.isArray(input.tools) && input.tools.length > 0;
        if (purpose === 'playwright_planner') {
          const plan = { overview: 'Check the home page', name: label, fileName: 'specs/home.md',
            suites: [{ name: 'Home', seedFile: 'tests/seed.spec.mjs', tests: [{ name: title, file,
              steps: [{ perform: 'Read main text', expect: [label] }] }] }] };
          if (isMcp) return tool('planner_save_plan', plan);
          return {
            content: JSON.stringify(plan), finishReason: 'stop', toolCalls: [],
            receipt: { role, purpose, model: 'mock-native', finishReason: 'stop', inputTokens: 40, outputTokens: 20, usageKnown: true, durationMs: 1 },
          };
        }
        if (purpose === 'playwright_generator') {
          if (isMcp) {
            if (!messages.some(m => m.tool_call_id === 'op-generator_read_log')) return tool('generator_read_log', {});
            return tool('generator_write_test', { fileName: file, code });
          }
          return {
            content: JSON.stringify({ tests: [{ name: title, code }] }), finishReason: 'stop', toolCalls: [],
            receipt: { role, purpose, model: 'mock-native', finishReason: 'stop', inputTokens: 40, outputTokens: 20, usageKnown: true, durationMs: 1 },
          };
        }
        const response = await delegate.chat(input);
        if (purpose === 'meeting_moderator_converge') {
          const draft = JSON.parse(response.content);
          if (!draft.inScope?.length) response.content = JSON.stringify({ ...draft, inScope: [{ id: 'PRD-001', title: label, requirement: label, sourceIds: ['SRC-01'] }] });
        }
        if (purpose.startsWith('meeting_vote_')) response.content = JSON.stringify({ votes: [{ prdId: 'PRD-001', vote: 'agree' }] });
        return response;
      },
    };
  };
}
