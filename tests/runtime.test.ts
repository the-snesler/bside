import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { McpConnections } from "@/lib/background/mcp";
import { approvingPopup, fakeMcpServers } from "@/tests/helpers/mcp-server";
import type { Browser } from "wxt/browser";
import { AGENT_TAB_IDLE_MS, BackgroundRuntime } from "@/lib/background/runtime";
import { ApprovalBadge } from "@/lib/background/approval-badge";
import { SCHEDULE_ALARM } from "@/lib/background/scheduler";
import { RunNotifications } from "@/lib/background/notifications";
import { taskDraft, type TaskDraft } from "@/lib/domain/automation";
import { ChatGPTAuth } from "@/lib/background/chatgpt-auth";
import { SidebarHub } from "@/lib/background/sidebar-hub";
import { WorkspaceState } from "@/lib/background/browser-program";
import { TabController } from "@/lib/background/tab-controller";
import { AGENT_TAB_TAG_KEY, CHAT_TAB_KEY } from "@/lib/background/tab-controller";
import type { TabControllerBrowserApi } from "@/lib/background/tab-controller";
import type { RuntimeClock } from "@/lib/background/runtime";
import { ProviderStreamError } from "@/lib/providers/openai";
import {
  saveOpenAICredential, appendConversationItem, createSession, ensureOpenSession, getConversation, getOpenAICredential, getOpenSessionId,
  listSessions, loadMessageQueue, saveHistorySettings, saveMessageQueue, saveRunCheckpoint, setOpenSessionId, updateSession,
  getAppSettings, saveAppSettings, getSiteNotes, getRunCheckpoint, listRunCheckpoints,
  getScheduledTasks, getNotificationSettings, saveNotificationSettings, workspaceStore, loadWorkspaceFiles,
} from "@/lib/storage";
import type { ConversationItem, ConversationSummary } from "@/lib/domain/conversation";
import { isTurnStart } from "@/lib/domain/conversation";
import type { ProviderAdapter, ProviderAuth, ProviderTurnRequest } from "@/lib/domain/provider";
import type { PageSnapshot } from "@/lib/domain/tools";
import type { AgentTabsState, RuntimeSnapshot, SidebarCommand, SidebarEvent } from "@/lib/protocol";
import { splitSystemMessage, TEST_MODEL, toPiStream, type ScriptedProviderEvent } from "@/tests/helpers/pi-provider";
import { buildTurns } from "@/lib/ui/turns";
import { handleSkillsRequest } from "@/lib/background/skills";
import { handleInstructionsRequest, handleSiteNotesRequest } from "@/lib/background/instructions";
import { listMemories, writeMemory } from "@/lib/background/memory";
import { buildAskContext } from "@/lib/domain/ask";
import { DEFAULT_MODEL_ID } from "@/lib/providers/openai-models";

type ProviderUsage = NonNullable<Extract<ScriptedProviderEvent, { type: "turn.completed" }>["usage"]>;

/** The fallback session, which commands without a sidebar Port act on and run commands must name. */
const fallbackId = () => ensureOpenSession();

/** A run command naming the fallback session when it names none, as a sidebar showing that session would send it. */
async function inOpenChat(command: Record<string, unknown>): Promise<Record<string, unknown>> {
  const named = command.type === "run.start" || command.type === "run.steer" || command.type === "run.retry";
  return named && command.sessionId === undefined ? { ...command, sessionId: await fallbackId() } : command;
}

/** A run command naming the chat a sidebar's view shows when it names none, as that sidebar would send it. */
function inView(hub: SidebarHub, port: object, command: Record<string, unknown>): Record<string, unknown> {
  const named = command.type === "run.start" || command.type === "run.steer" || command.type === "run.retry";
  return named && command.sessionId === undefined ? { ...command, sessionId: hub.viewOf(port)!.sessionId } : command;
}

/** The open session, as the sidebar shows it; empty before any session exists. */
async function openConversation(): Promise<{ items: ConversationItem[] }> {
  const id = await getOpenSessionId();
  return (id && await getConversation(id)) || { items: [] };
}

/** Appends to the open session (creating one), as an earlier background run would have. */
async function seed(item: ConversationItem): Promise<string> {
  const id = await ensureOpenSession();
  await appendConversationItem(id, item);
  return id;
}

/** A TabController bound to a browser API that always reports no attachable tab. */
function unsupportedPageTabControllerFactory(): TabController {
  const api: TabControllerBrowserApi = {
    tabs: {
      query: vi.fn(async () => []),
      update: vi.fn(async () => {}),
      goBack: vi.fn(async () => {}),
      sendMessage: vi.fn(async () => {
        throw new Error("no content script");
      }),
      onUpdated: { addListener: vi.fn(), removeListener: vi.fn() },
    },
  };
  return new TabController(api);
}

/** A TabController bound to a browser API that reports one attachable tab with a clickable button. */
function supportedPageTabControllerFactory(): TabController {
  const text = 'Orchid launch moved to Friday.\n[e1 button "Submit"]';
  const snapshot: PageSnapshot = {
    version: 2,
    tabId: 1,
    documentId: "doc-1",
    url: "http://127.0.0.1:4173/agent-page.html",
    title: "Agent Fixture",
    text,
    offset: 0,
    end: text.length,
    totalChars: text.length,
    selectionText: "",
  };
  const api: TabControllerBrowserApi = {
    tabs: {
      query: vi.fn(async () => [{ id: 1, url: snapshot.url, title: snapshot.title }]),
      update: vi.fn(async () => {}),
      goBack: vi.fn(async () => {}),
      sendMessage: vi.fn(async (_tabId: number, message: unknown) => {
        const request = message as { id: string; type: string };
        if (request.type === "page.snapshot") return { v: 1, id: request.id, ok: true, type: "page.snapshot", snapshot };
        if (request.type === "page.execute") {
          return { v: 1, id: request.id, ok: true, type: "page.execute", result: { ok: true, summary: "Clicked Submit." }, documentId: snapshot.documentId };
        }
        throw new Error(`unhandled request type: ${request.type}`);
      }),
      onUpdated: { addListener: vi.fn(), removeListener: vi.fn() },
    },
  };
  return new TabController(api);
}

describe("context controls", () => {
  it("lists real tab mention paths without capturing page content", async () => {
    const runtime = new BackgroundRuntime(new SidebarHub(), { provider: new FakeProvider(), tabControllerFactory: supportedPageTabControllerFactory });
    expect(await runtime.handleCommand({ v: 1, id: "tabs", type: "tabs.list" })).toEqual({ tabs: [
      { id: 1, title: "Agent Fixture", url: "http://127.0.0.1:4173/agent-page.html", path: "/tabs/1/page.md" },
    ] });
    expect((await openConversation()).items).toHaveLength(0);
  });

  it("focuses a mentioned tab without capturing page content", async () => {
    const controller = supportedPageTabControllerFactory();
    const focusTab = vi.spyOn(controller, "focusTab");
    const runtime = new BackgroundRuntime(new SidebarHub(), { provider: new FakeProvider(), tabControllerFactory: () => controller });
    await runtime.handleCommand({ v: 1, id: "focus", type: "tabs.focus", tabId: 1 });
    expect(focusTab).toHaveBeenCalledWith(1);
    expect((await openConversation()).items).toHaveLength(0);
  });

  it("saves inline model selection through the background", async () => {
    const hub = new SidebarHub();
    const runtime = new BackgroundRuntime(hub, { provider: new FakeProvider(), tabControllerFactory: unsupportedPageTabControllerFactory });
    hub.delegate = runtime;
    const settings = { version: 1 as const, providerId: "openai" as const, modelId: "gpt-5.6-sol", reasoningEffort: "high" as const };
    await runtime.handleCommand({ v: 1, id: "settings", type: "settings.save", settings });
    expect((await runtime.getSnapshot()).settings).toEqual(settings);
  });

  it("exports complete tool output for debugging, persisting page content only as a bounded digest excerpt", async () => {
    await saveOpenAICredential("sk-test");
    const hub = new SidebarHub();
    const provider = new FakeProvider();
    let round = 0;
    provider.script = () => ({ [Symbol.asyncIterator]: async function* () {
      if (round++ === 0) yield { type: "tool.call", call: { id: "read", name: "browser_program", arguments: { source: 'return fs.read("/tabs/1/page.md");' } } } as ScriptedProviderEvent;
      yield { type: "turn.completed", replayState: null } as ScriptedProviderEvent;
    } });
    const runtime = new BackgroundRuntime(hub, { provider, tabControllerFactory: supportedPageTabControllerFactory });
    hub.delegate = runtime;
    await runtime.handleCommand({ v: 1, id: "run", type: "run.start", sessionId: await fallbackId(), prompt: "Read the fixture" });
    const exported = await runtime.handleCommand({ v: 1, id: "export", type: "context.export", sessionId: (await getOpenSessionId())! });
    const outputs = exported?.markdown.split("## Full tool output — latest run")[1]?.split("## Conversation log")[0];
    expect(outputs).toContain("Orchid launch moved to Friday.");
    expect(outputs).toContain("Document: doc-1");
    expect(outputs).toContain('"durationMs"');
    const latestRun = exported?.markdown.split("## Latest run")[1]?.split("## Latest model input")[0];
    expect(latestRun).toContain('"modelId"');
    expect(latestRun).toContain('"status": "completed"');
    expect(latestRun).toContain('"providerResponses": 2');
    expect(latestRun).toContain('"name": "browser_program"');
    const report = await runtime.handleProblemReportRequest({ v: 1, id: "report", type: "problemReport.export", sessionId: (await getOpenSessionId())! });
    expect(report.ok && report.type === "problemReport.export").toBe(true);
    if (report.ok && report.type === "problemReport.export") {
      expect(JSON.parse(report.json).latestRun).toMatchObject({ providerResponses: 2, toolCalls: [{ ok: true }] });
      for (const value of ["Orchid", "Read the fixture", "agent-page.html", "doc-1", "browser_program", "sk-test"]) expect(report.json).not.toContain(value);
    }
    const persisted = (await openConversation()).items;
    expect(JSON.stringify(persisted.filter((item) => item.kind !== "run-digest"))).not.toContain("Orchid launch moved to Friday.");
    const digest = persisted.find((item) => item.kind === "run-digest");
    expect(digest?.kind === "run-digest" && digest.digest.entries[0]?.type === "program" && digest.digest.entries[0].excerpt).toContain("Orchid launch moved to Friday.");
    await runtime.handleCommand({ v: 1, id: "reset", type: "session.create" });
    expect((await runtime.handleCommand({ v: 1, id: "export2", type: "context.export", sessionId: (await getOpenSessionId())! }))?.markdown).not.toContain("Orchid launch moved to Friday.");
  });

  it("exports the latest model input without credentials and resets saved conversation", async () => {
    await saveOpenAICredential("sk-context-test-secret");
    const hub = new SidebarHub();
    const provider = new FakeProvider();
    provider.script = [{ type: "text.delta", delta: "Hello." }, { type: "turn.completed", replayState: null }];
    const runtime = new BackgroundRuntime(hub, { provider, tabControllerFactory: unsupportedPageTabControllerFactory });
    hub.delegate = runtime;
    await runtime.handleCommand({ v: 1, id: "start", type: "run.start", sessionId: await fallbackId(), prompt: "Context export test" });
    const exported = await runtime.handleCommand({ v: 1, id: "export", type: "context.export", sessionId: (await getOpenSessionId())! });
    expect(exported?.filename).toMatch(/\.md$/);
    expect(exported?.markdown).toContain("Context export test");
    expect(exported?.markdown).toContain("browser_program");
    expect(exported?.markdown).toContain("Hello.");
    expect(exported?.markdown).not.toContain("sk-context-test-secret");
    await runtime.handleCommand({ v: 1, id: "reset", type: "session.create" });
    expect((await openConversation()).items).toEqual([]);
    expect((await getOpenAICredential())?.apiKey).toBe("sk-context-test-secret");
    const cleared = await runtime.handleCommand({ v: 1, id: "export2", type: "context.export", sessionId: (await getOpenSessionId())! });
    expect(cleared?.markdown).not.toContain("Context export test");
    expect(cleared?.markdown).toContain("No model input captured");
  });

  it("sends a download only to the requesting sidebar", async () => {
    await seed({ id: "u1", kind: "message", role: "user", text: "Saved context", context: null, at: 1 });
    const hub = new SidebarHub();
    hub.delegate = new BackgroundRuntime(hub, { provider: new FakeProvider() });
    const first = fakePort();
    const second = fakePort();
    await attachView(hub, first); await attachView(hub, second);
    await first.send({ v: 1, id: "download", type: "context.export", sessionId: (await getOpenSessionId())! });
    expect(first.received.find((event) => event.type === "context.exported")?.payload).toMatchObject({ requestId: "download", markdown: expect.stringContaining("Saved context") });
    expect(second.received.some((event) => event.type === "context.exported")).toBe(false);
  });
});

describe("BackgroundRuntime: saved skills", () => {
  const skill = { name: "brief", description: "Brief summary", body: "ORIGINAL_SKILL_BODY" };
  const save = (body = skill.body) => handleSkillsRequest({ v: 1, id: "save", type: "skills.save", skill: { ...skill, body } });
  const read: ScriptedProviderEvent[] = [{ type: "tool.call", call: { id: "read-skill", name: "browser_program", arguments: { source: 'return fs.read("/skills/brief.md");' } } }, { type: "turn.completed", replayState: null }];
  const answer: ScriptedProviderEvent[] = [{ type: "text.delta", delta: "Done." }, { type: "turn.completed", replayState: null }];
  const send = async (runtime: BackgroundRuntime, command: Record<string, unknown>) => runtime.handleCommand({ v: 1, id: crypto.randomUUID(), ...await inOpenChat(command) } as SidebarCommand);

  it("keeps bodies out of prompts, reads on demand, and pins retry/history despite edits", async () => {
    await saveOpenAICredential("sk-test");
    await save();
    const provider = new FakeProvider();
    let round = 0;
    provider.script = () => ({ [Symbol.asyncIterator]: async function* () {
      const current = round++;
      if (current === 1) throw new ProviderStreamError("Temporary failure", "NETWORK");
      yield* current === 0 || current === 2 ? read : answer;
    } });
    const runtime = new BackgroundRuntime(new SidebarHub(), { provider, tabControllerFactory: unsupportedPageTabControllerFactory });
    await send(runtime, { type: "run.start", prompt: "/brief this page" });
    const originalRequest = provider.requests[0]!;
    expect(JSON.stringify(originalRequest)).not.toContain(skill.body);
    expect(JSON.stringify(provider.requests[1])).toContain(skill.body);
    await save("CHANGED_SKILL_BODY");
    await send(runtime, { type: "run.retry" });
    expect(provider.requests[2]!.context.messages[0]).toEqual(originalRequest.context.messages[0]);
    expect(JSON.stringify(provider.requests[3])).toContain(skill.body);
    expect(JSON.stringify(provider.requests[3])).not.toContain("CHANGED_SKILL_BODY");
    await send(runtime, { type: "run.start", prompt: "Follow up" });
    expect(provider.requests[4]!.context.messages[0]).toEqual(originalRequest.context.messages[0]);
    expect(provider.requests[4]!.context.systemPrompt).toEqual(originalRequest.context.systemPrompt);
    expect((await openConversation()).items.filter((item) => item.kind === "message" && item.role === "user")).toHaveLength(2);
  });

  it.each(["follow-up", "steer"] as const)("pins a %s invocation at acceptance through deletion and delivery", async (mode) => {
    await saveOpenAICredential("sk-test");
    await save();
    const gate = Promise.withResolvers<void>();
    const provider = new FakeProvider();
    let round = 0;
    provider.script = () => ({ [Symbol.asyncIterator]: async function* () {
      const current = round++;
      if (current === 0) { await gate.promise; yield* answer; }
      else yield* current === 1 ? read : answer;
    } });
    const runtime = new BackgroundRuntime(new SidebarHub(), { provider, tabControllerFactory: unsupportedPageTabControllerFactory });
    const running = send(runtime, { type: "run.start", prompt: "Start" });
    await vi.waitFor(() => expect(provider.requests).toHaveLength(1));
    if (mode === "steer") await send(runtime, { type: "run.steer", runId: (await runtime.getSnapshot()).runs[0]!.runId, text: "/brief" });
    else await send(runtime, { type: "run.start", prompt: "/brief" });
    expect((await runtime.getSnapshot()).queue[0]?.skill).toEqual(skill);
    await handleSkillsRequest({ v: 1, id: "delete", type: "skills.delete", name: skill.name });
    gate.resolve();
    await running;
    await vi.waitFor(() => expect(provider.requests).toHaveLength(3));
    expect(JSON.stringify(provider.requests[2])).toContain(skill.body);
    const user = (await openConversation()).items.find((item) => item.kind === "message" && item.role === "user" && item.text === "/brief");
    expect(user).toMatchObject({ skill, ...(mode === "steer" ? { delivery: "steer" } : {}) });
  });

  it("refuses unknown explicit names before sending a provider request or persisting a turn", async () => {
    await saveOpenAICredential("sk-test");
    const provider = new FakeProvider();
    const runtime = new BackgroundRuntime(new SidebarHub(), { provider, tabControllerFactory: unsupportedPageTabControllerFactory });
    await send(runtime, { type: "run.start", prompt: "/missing" });
    expect(provider.requests).toHaveLength(0);
    expect((await openConversation()).items).toHaveLength(0);
  });

  it("lists the current catalog in the system prompt and never on user messages, queued ones included", async () => {
    await saveOpenAICredential("sk-test");
    const gate = Promise.withResolvers<void>();
    const provider = new FakeProvider();
    let round = 0;
    provider.script = () => ({ [Symbol.asyncIterator]: async function* () {
      if (round++ === 0) await gate.promise;
      yield* answer;
    } });
    const runtime = new BackgroundRuntime(new SidebarHub(), { provider, tabControllerFactory: unsupportedPageTabControllerFactory });
    const running = send(runtime, { type: "run.start", prompt: "Start" });
    await vi.waitFor(() => expect(provider.requests).toHaveLength(1));
    await send(runtime, { type: "run.start", prompt: "Queued without skills" });
    await save();
    gate.resolve();
    await running;
    await vi.waitFor(() => expect(provider.requests).toHaveLength(2));
    expect(provider.requests[0]!.context.systemPrompt).not.toContain("/skills/brief.md");
    const { systemPrompt, messages } = provider.requests[1]!.context;
    expect(systemPrompt).toContain(JSON.stringify({ name: skill.name, description: skill.description, path: "/skills/brief.md" }));
    expect(systemPrompt).not.toContain(skill.body);
    expect(messages[0]).toEqual(provider.requests[0]!.context.messages[0]);
    expect(messages.at(-1)?.content).toBe("Queued without skills");
  });
});

describe("BackgroundRuntime: custom instructions and site notes", () => {
  const fixture = { origin: "http://127.0.0.1:4173", includeSubdomains: false, text: "FIXTURE_NOTE" };
  const github = { origin: "https://github.com", includeSubdomains: true, text: "GITHUB_NOTE" };
  const unrelated = { origin: "https://unrelated.example", includeSubdomains: false, text: "UNRELATED_NOTE" };
  const answer: ScriptedProviderEvent[] = [{ type: "text.delta", delta: "Done." }, { type: "turn.completed", replayState: null }];
  const send = async (runtime: BackgroundRuntime, command: Record<string, unknown>) => runtime.handleCommand({ v: 1, id: crypto.randomUUID(), ...await inOpenChat(command) } as SidebarCommand);

  it("snapshots instructions at run start and notes for the attached page and mentioned tabs onto the user message", async () => {
    await saveOpenAICredential("sk-test");
    await handleInstructionsRequest({ v: 1, id: "i", type: "instructions.save", text: "CUSTOM_INSTRUCTIONS" });
    for (const note of [fixture, github, unrelated]) await handleSiteNotesRequest({ v: 1, id: note.origin, type: "siteNotes.save", note });
    const provider = new FakeProvider();
    provider.script = answer;
    const hub = new SidebarHub();
    const runtime = new BackgroundRuntime(hub, { provider, tabControllerFactory: supportedPageTabControllerFactory });
    hub.delegate = runtime;
    await send(runtime, { type: "run.start", prompt: "Compare with @PR (tab 7, /tabs/7/page.md, https://gist.github.com/x)" });
    const user = (await openConversation()).items.find((item) => item.kind === "message" && item.role === "user");
    expect(user).toMatchObject({ sites: [fixture, github] });
    const { systemPrompt, messages } = provider.requests[0]!.context;
    expect(systemPrompt).toContain("<user_instructions>\nCUSTOM_INSTRUCTIONS\n</user_instructions>");
    expect(systemPrompt).not.toContain("FIXTURE_NOTE");
    const turn = JSON.stringify(messages.at(-1));
    expect(turn).toContain("FIXTURE_NOTE");
    expect(turn).toContain("GITHUB_NOTE");
    expect(turn).not.toContain("UNRELATED_NOTE");
    // The notes the run used are in that session's export, inside the model input.
    const exported = await runtime.handleCommand({ v: 1, id: "export", type: "context.export", sessionId: (await getOpenSessionId())! });
    expect(exported?.markdown.split("## Latest model input")[1]).toContain("FIXTURE_NOTE");
    expect(exported?.markdown).toContain("CUSTOM_INSTRUCTIONS");
    expect(exported?.markdown).not.toContain("UNRELATED_NOTE");

    // A later run picks up edited instructions, but the earlier message keeps its snapshot.
    await handleInstructionsRequest({ v: 1, id: "i", type: "instructions.save", text: "EDITED_INSTRUCTIONS" });
    await handleSiteNotesRequest({ v: 1, id: "e", type: "siteNotes.save", note: { ...fixture, text: "EDITED_NOTE" } });
    await send(runtime, { type: "run.start", prompt: "Again" });
    const later = provider.requests[1]!.context;
    expect(later.systemPrompt).toContain("EDITED_INSTRUCTIONS");
    expect(JSON.stringify(later.messages[0])).toBe(JSON.stringify({ ...messages.at(-1)!, content: (messages.at(-1)!.content as { text: string }[])[0]!.text }));
    expect(JSON.stringify(later.messages.at(-1))).toContain("EDITED_NOTE");
  });

  it("answers the sidebar's site-note lookup and save", async () => {
    await handleSiteNotesRequest({ v: 1, id: "g", type: "siteNotes.save", note: github });
    const runtime = new BackgroundRuntime(new SidebarHub(), { provider: new FakeProvider(), tabControllerFactory: unsupportedPageTabControllerFactory });
    expect(await send(runtime, { type: "siteNote.get", url: "https://gist.github.com/abc" })).toEqual({ origin: "https://gist.github.com", note: github });
    expect(await send(runtime, { type: "siteNote.get", url: "https://example.com/" })).toEqual({ origin: "https://example.com", note: null });
    expect(await send(runtime, { type: "siteNote.get", url: "about:addons" })).toEqual({ origin: null, note: null });
    const note = { origin: "https://example.com", includeSubdomains: false, text: "Remember me" };
    expect(await send(runtime, { type: "siteNote.save", note })).toEqual({ note, error: null });
    expect(await getSiteNotes()).toEqual([github, note]);
  });

  it("posts lookup and save replies only to the requesting sidebar", async () => {
    const hub = new SidebarHub();
    const runtime = new BackgroundRuntime(hub, { provider: new FakeProvider(), tabControllerFactory: unsupportedPageTabControllerFactory });
    hub.delegate = runtime;
    const [asking, other] = [fakePort(), fakePort()];
    await attachView(hub, asking);
    await attachView(hub, other);
    await asking.send({ v: 1, id: "get", type: "siteNote.get", url: "https://example.com/a" });
    await asking.send({ v: 1, id: "save", type: "siteNote.save", note: { origin: "https://example.com", includeSubdomains: true, text: "Hi" } });
    await asking.send({ v: 1, id: "bad", type: "siteNote.save", note: { origin: "https://example.com/", includeSubdomains: true, text: "Hi" } });
    await vi.waitFor(() => expect(asking.received.filter((event) => event.type.startsWith("siteNote."))).toHaveLength(2));
    expect(asking.received.find((event) => event.type === "siteNote.loaded")?.payload).toEqual({ requestId: "get", origin: "https://example.com", note: null });
    expect(asking.received.find((event) => event.type === "siteNote.saved")?.payload).toEqual({
      requestId: "save", note: { origin: "https://example.com", includeSubdomains: true, text: "Hi" }, error: null,
    });
    expect(other.received.some((event) => event.type.startsWith("siteNote."))).toBe(false);
  });
});

describe("BackgroundRuntime: memory", () => {
  const send = async (runtime: BackgroundRuntime, command: Record<string, unknown>) => runtime.handleCommand({ v: 1, id: crypto.randomUUID(), ...await inOpenChat(command) } as SidebarCommand);

  it("lists the run-start memory index on the current turn only, keeping it for the run and out of the system prompt and earlier turns", async () => {
    await saveOpenAICredential("sk-test");
    await writeMemory({ name: "coffee", description: "Usual coffee order", body: "Oat flat white" }, { sessionId: "old", runId: "old", tainted: false });
    const provider = new FakeProvider();
    let round = 0;
    provider.script = () => ({ [Symbol.asyncIterator]: async function* () {
      if (round++ === 0) {
        yield { type: "tool.call", call: { id: "save", name: "browser_program", arguments: { source: 'fs.write("/memory/seat.md", "Seat\\nWindow");' } } } as ScriptedProviderEvent;
        yield { type: "turn.completed", replayState: null } as ScriptedProviderEvent;
        return;
      }
      yield { type: "text.delta", delta: "Done." } as ScriptedProviderEvent;
      yield { type: "turn.completed", replayState: null } as ScriptedProviderEvent;
    } });
    const runtime = new BackgroundRuntime(new SidebarHub(), { provider, tabControllerFactory: unsupportedPageTabControllerFactory });
    await send(runtime, { type: "run.start", prompt: "Remember my seat" });
    expect((await listMemories()).map((entry) => entry.name)).toEqual(["seat", "coffee"]);
    const [first, second] = provider.requests.map((request) => request.context);
    expect(first!.systemPrompt).not.toContain("[bside memory]");
    // The fixed policy says what memories are; the entries themselves never reach the system prompt.
    expect(first!.systemPrompt).toContain("Memories under /memory are notes you saved in earlier chats");
    expect(first!.systemPrompt).not.toContain("Usual coffee order");
    const turn = JSON.stringify(first!.messages[0]);
    expect(turn).toContain("[bside memory]");
    expect(turn).toContain("/memory/coffee.md");
    // The index is the run's snapshot: the second round does not list the memory the first round saved.
    expect(JSON.stringify(second!.messages[0])).toBe(turn);
    expect(turn).not.toContain("/memory/seat.md");

    await send(runtime, { type: "run.start", prompt: "And now?" });
    const later = provider.requests.at(-1)!.context;
    expect(later.systemPrompt).toBe(first!.systemPrompt);
    expect(later.messages[0]!.content).toBe("Remember my seat");
    expect(JSON.stringify(later.messages.at(-1))).toContain("/memory/seat.md");
    // The saved change is on the persisted program result, for the trace and Undo.
    expect((await openConversation()).items.find((item) => item.kind === "tool-result" && item.callId === "save")).toMatchObject({ memory: [{ op: "write", name: "seat", tainted: false }] });
  });

  it("undoes a run's change from the sidebar, replying only to the requesting sidebar", async () => {
    const change = await writeMemory({ name: "seat", description: "Seat", body: "Window" }, { sessionId: "s", runId: "r", tainted: true });
    const hub = new SidebarHub();
    const runtime = new BackgroundRuntime(hub, { provider: new FakeProvider(), tabControllerFactory: unsupportedPageTabControllerFactory });
    hub.delegate = runtime;
    const [asking, other] = [fakePort(), fakePort()];
    await attachView(hub, asking);
    await attachView(hub, other);
    await asking.send({ v: 1, id: "undo", type: "memory.undo", changeIds: [change.id] });
    await asking.send({ v: 1, id: "bad", type: "memory.undo", changeIds: [] });
    await vi.waitFor(() => expect(asking.received.filter((event) => event.type === "memory.undone")).toHaveLength(1));
    expect(asking.received.find((event) => event.type === "memory.undone")?.payload).toEqual({ requestId: "undo", undone: [change.id], error: null });
    expect(other.received.some((event) => event.type === "memory.undone")).toBe(false);
    expect(await listMemories()).toEqual([]);
  });

  it("reads the open session's workspace images for the requesting sidebar only", async () => {
    const hub = new SidebarHub();
    const runtime = new BackgroundRuntime(hub, { provider: new FakeProvider(), tabControllerFactory: unsupportedPageTabControllerFactory });
    hub.delegate = runtime;
    const sessionId = (await runtime.getSnapshot()).conversation.id;
    const store = workspaceStore(sessionId);
    await store.write({ slot: 0, path: "/workspace/shot.png", kind: "binary", mimeType: "image/png", data: "iVBORw0KGgo=", bytes: 8 });
    await store.write({ slot: 1, path: "/workspace/doc.pdf", kind: "binary", mimeType: "application/pdf", data: "JVBERi0=", bytes: 5 });
    await store.write({ slot: 2, path: "/workspace/notes.png.md", kind: "text", content: "hi" });
    // An image the user attached is served by its record's type, never its name.
    await store.write({ slot: 3, path: "/workspace/uploads/photo.png", kind: "upload", name: "photo.png", mimeType: "image/png", data: "iVBORw0KGgo=", bytes: 8, text: false });
    await store.write({ slot: 4, path: "/workspace/uploads/fake.png", kind: "upload", name: "fake.png", mimeType: "application/octet-stream", data: "iVBORw0KGgo=", bytes: 8, text: false });
    const image = (path: string, session = sessionId) => runtime.handleCommand({ v: 1, id: crypto.randomUUID(), type: "workspace.image", sessionId: session, path });
    expect(await image("/workspace/shot.png")).toEqual({ workspaceImage: { ok: true, mimeType: "image/png", data: "iVBORw0KGgo=" } });
    expect(await image("/workspace/gone.png")).toEqual({ workspaceImage: { ok: false, reason: "missing" } });
    expect(await image("/workspace/uploads/photo.png")).toEqual({ workspaceImage: { ok: true, mimeType: "image/png", data: "iVBORw0KGgo=" } });
    expect(await image("/workspace/uploads/fake.png")).toEqual({ workspaceImage: { ok: false, reason: "missing" } });
    expect(await image("/workspace/shot.png", "another-session")).toEqual({ workspaceImage: { ok: false, reason: "session" } });

    const [asking, other] = [fakePort(), fakePort()];
    await attachView(hub, asking);
    await attachView(hub, other);
    await asking.send({ v: 1, id: "img", type: "workspace.image", sessionId, path: "/workspace/shot.png" });
    for (const path of ["/workspace/doc.pdf", "/workspace/notes.png.md", "/workspace/../shot.png", "https://example.com/a.png"]) {
      await asking.send({ v: 1, id: path, type: "workspace.image", sessionId, path });
    }
    await vi.waitFor(() => expect(asking.received.filter((event) => event.type === "workspace.image.loaded")).toHaveLength(1));
    expect(asking.received.find((event) => event.type === "workspace.image.loaded")?.payload).toEqual({
      requestId: "img", result: { ok: true, mimeType: "image/png", data: "iVBORw0KGgo=" },
    });
    expect(other.received.some((event) => event.type === "workspace.image.loaded")).toBe(false);
  });

  it("serves the open session's workspace files of any kind to save, for the requesting sidebar only", async () => {
    const hub = new SidebarHub();
    const runtime = new BackgroundRuntime(hub, { provider: new FakeProvider(), tabControllerFactory: unsupportedPageTabControllerFactory });
    hub.delegate = runtime;
    const sessionId = (await runtime.getSnapshot()).conversation.id;
    const store = workspaceStore(sessionId);
    await store.write({ slot: 0, path: "/workspace/transcript.txt", kind: "text", content: "héllo" });
    await store.write({ slot: 1, path: "/workspace/doc.pdf", kind: "binary", mimeType: "application/pdf", data: "JVBERi0=", bytes: 5 });
    await store.write({ slot: 2, path: "/workspace/uploads/My_Report.csv", kind: "upload", name: "My Report.csv", mimeType: "text/csv", data: "YSxi", bytes: 3, text: true });
    await store.write({ slot: 3, path: "/workspace/downloads/data.json", kind: "download", name: "data (1).json", mimeType: "application/json", data: "e30=", bytes: 2, text: true, url: "https://example.com/data.json" });
    const file = (path: string, session = sessionId) => runtime.handleCommand({ v: 1, id: crypto.randomUUID(), type: "workspace.file", sessionId: session, path });
    expect(await file("/workspace/transcript.txt")).toEqual({ workspaceFile: { ok: true, name: "transcript.txt", mimeType: "text/plain;charset=utf-8", data: "aMOpbGxv" } });
    expect(await file("/workspace/doc.pdf")).toEqual({ workspaceFile: { ok: true, name: "doc.pdf", mimeType: "application/pdf", data: "JVBERi0=" } });
    expect(await file("/workspace/uploads/My_Report.csv")).toEqual({ workspaceFile: { ok: true, name: "My Report.csv", mimeType: "text/csv", data: "YSxi" } });
    expect(await file("/workspace/downloads/data.json")).toEqual({ workspaceFile: { ok: true, name: "data (1).json", mimeType: "application/json", data: "e30=" } });
    expect(await file("/workspace/gone.txt")).toEqual({ workspaceFile: { ok: false, reason: "missing" } });
    expect(await file("/workspace/transcript.txt", "another-session")).toEqual({ workspaceFile: { ok: false, reason: "session" } });

    const [asking, other] = [fakePort(), fakePort()];
    await attachView(hub, asking);
    await attachView(hub, other);
    await asking.send({ v: 1, id: "file", type: "workspace.file", sessionId, path: "/workspace/transcript.txt" });
    for (const path of ["/workspace/../transcript.txt", "/memory/a.md", "https://example.com/a.txt"]) {
      await asking.send({ v: 1, id: path, type: "workspace.file", sessionId, path });
    }
    await vi.waitFor(() => expect(asking.received.filter((event) => event.type === "workspace.file.loaded")).toHaveLength(1));
    expect(asking.received.find((event) => event.type === "workspace.file.loaded")?.payload).toEqual({
      requestId: "file", result: { ok: true, name: "transcript.txt", mimeType: "text/plain;charset=utf-8", data: "aMOpbGxv" },
    });
    expect(other.received.some((event) => event.type === "workspace.file.loaded")).toBe(false);
  });
});

class FakeProvider implements ProviderAdapter {
  readonly definition = { id: "openai" as const, name: "OpenAI", authMethods: [], models: [] };
  script: ScriptedProviderEvent[] | ((signal: AbortSignal) => AsyncIterable<ScriptedProviderEvent>) = [];
  requests: ProviderTurnRequest[] = [];

  async validateAuth(_auth: ProviderAuth, _signal: AbortSignal): Promise<void> {}

  getModel() { return TEST_MODEL; }

  streamTurn(request: ProviderTurnRequest, _auth: ProviderAuth, signal: AbortSignal) {
    this.requests.push(splitSystemMessage(request));
    const events = typeof this.script === "function" ? this.script(signal) : this.script;
    return toPiStream(events, signal);
  }
}

type FakePort = Browser.runtime.Port & { received: SidebarEvent[]; send: (msg: unknown) => Promise<void> };

function fakePort(): FakePort {
  const received: SidebarEvent[] = [];
  const listeners: Array<(msg: unknown) => unknown> = [];
  return {
    name: "agent-sidebar:v1",
    postMessage: (message: unknown) => received.push(message as SidebarEvent),
    onMessage: {
      addListener: (cb: (msg: unknown) => unknown) => listeners.push(cb),
      removeListener: (cb: (msg: unknown) => unknown) => {
        const i = listeners.indexOf(cb);
        if (i >= 0) listeners.splice(i, 1);
      },
    },
    onDisconnect: { addListener: vi.fn() },
    disconnect: vi.fn(),
    received,
    send: async (msg: unknown) => {
      await Promise.all(listeners.map((cb) => cb(msg)));
    },
  } as unknown as FakePort;
}

/**
 * Connects a sidebar Port and attaches it as the view of `windowId`, as the
 * sidebar does when it loads. Unless `fallback` is false, the view then opens
 * the fallback chat (the one commands without a Port act on), as a sidebar
 * would whose window's active tab is bound to it; most suites test one chat
 * seen from both sides.
 */
async function attachView<P extends FakePort>(hub: SidebarHub, port: P, windowId = 1, fallback = true): Promise<P> {
  hub.handleConnect(port);
  await port.send({ v: 1, id: crypto.randomUUID(), type: "view.attach", windowId });
  if (fallback) {
    // What opening it pushed (a snapshot, the session list) is not what a test observes.
    const before = port.received.length;
    await port.send({ v: 1, id: crypto.randomUUID(), type: "session.open", sessionId: await ensureOpenSession() });
    port.received.splice(before);
  }
  return port;
}

/** Yields to the microtask queue repeatedly; no real timer, no macrotask. */
async function tick(times = 20): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await Promise.resolve();
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Waits until the active run has sent `count` provider requests. Before its
 * first one a run opens the sealed credential with real WebCrypto, which
 * finishes on the thread pool, so a fixed number of ticks can lose the race
 * on a busy machine.
 */
async function untilRequested(provider: { requests: unknown[] }, count = 1): Promise<void> {
  await vi.waitFor(() => expect(provider.requests.length).toBeGreaterThanOrEqual(count));
}

/** Waits until the active run has streamed `text` (see `untilRequested`). */
async function untilPartial(runtime: BackgroundRuntime, text: string): Promise<void> {
  await vi.waitFor(async () => expect((await runtime.getSnapshot()).runs[0]?.partialAssistantText).toBe(text));
}

beforeEach(() => {
  fakeBrowser.reset();
});

describe("BackgroundRuntime: one run per session", () => {
  it("queues a second run.start as a follow-up while the run is active, without a second user message", async () => {
    await saveOpenAICredential("sk-test");
    const hub = new SidebarHub();
    const provider = new FakeProvider();
    // Never resolves on its own; only ends via explicit cancellation elsewhere.
    const gate = Promise.withResolvers<never>();
    provider.script = () => ({ [Symbol.asyncIterator]: async function* () { await gate.promise; } });
    const runtime = new BackgroundRuntime(hub, { provider, tabControllerFactory: unsupportedPageTabControllerFactory });
    hub.delegate = runtime;

    const port = fakePort();
    await attachView(hub, port);

    void port.send({ v: 1, id: "1", type: "run.start", sessionId: await fallbackId(), prompt: "Hello" });
    // Wait for the first run to reach the provider, not a fixed tick count.
    await vi.waitFor(() => expect(provider.requests).toHaveLength(1));
    await port.send({ v: 1, id: "2", type: "run.start", sessionId: await fallbackId(), prompt: "Second" });
    await vi.waitFor(() => expect(port.received.some((e) => e.type === "queue.changed")).toBe(true));

    const snapshot = await runtime.getSnapshot();
    expect(snapshot.runs).toHaveLength(1);
    expect(snapshot.conversation.items.filter((item) => item.kind === "message" && item.role === "user")).toHaveLength(1);
    expect(snapshot.queue).toEqual([{ id: expect.any(String), mode: "follow-up", text: "Second", at: expect.any(Number) }]);
    expect(port.received.find((e) => e.type === "queue.changed")).toMatchObject({ conversationId: snapshot.conversation.id, payload: { messages: snapshot.queue } });
    expect(provider.requests).toHaveLength(1);
  });

  it("never starts two runs in one session even when run.start arrives twice before credential lookup resolves; the second follows the first", async () => {
    await saveOpenAICredential("sk-test");
    const hub = new SidebarHub();
    const provider = new FakeProvider();
    provider.script = [
      { type: "text.delta", delta: "hi" },
      { type: "turn.completed", replayState: null },
    ];
    const runtime = new BackgroundRuntime(hub, { provider, tabControllerFactory: unsupportedPageTabControllerFactory });
    hub.delegate = runtime;
    const port = fakePort();
    await attachView(hub, port);

    // Fire both before yielding to the event loop at all.
    const first = runtime.handleCommand({ v: 1, id: "1", type: "run.start", sessionId: await fallbackId(), prompt: "A" });
    const second = runtime.handleCommand({ v: 1, id: "2", type: "run.start", sessionId: await fallbackId(), prompt: "B" });
    await Promise.all([first, second]);

    const snapshot = await runtime.getSnapshot();
    const userMessages = snapshot.conversation.items.filter((item) => item.kind === "message" && item.role === "user");
    expect(userMessages.map((item) => item.text)).toEqual(["A", "B"]);
    expect(provider.requests[1]?.context.messages.map((message) => message.role)).toEqual(["user", "assistant", "user"]);
    expect(snapshot.queue).toEqual([]);
  });
});

describe("BackgroundRuntime: event sequencing", () => {
  it("assigns strictly increasing seq numbers across the run lifecycle", async () => {
    await saveOpenAICredential("sk-test");
    const hub = new SidebarHub();
    const provider = new FakeProvider();
    provider.script = [
      { type: "text.delta", delta: "Hello" },
      { type: "text.delta", delta: " world" },
      { type: "turn.completed", replayState: null },
    ];
    const runtime = new BackgroundRuntime(hub, { provider, tabControllerFactory: unsupportedPageTabControllerFactory });
    hub.delegate = runtime;
    const port = fakePort();
    await attachView(hub, port);

    await runtime.handleCommand({ v: 1, id: "1", type: "run.start", sessionId: await fallbackId(), prompt: "Hi" });

    const runEvents = port.received.filter((e) => e.type !== "state.snapshot" && e.type !== "page.attached" && e.type !== "session.listed");
    const seqs = runEvents.map((e) => e.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(runEvents[0]?.type).toBe("run.started");
    expect(runEvents.at(-1)?.type).toBe("run.completed");
    const deltas = runEvents.filter((event) => event.type === "assistant.delta");
    expect(deltas.map((event) => event.payload.delta).join("")).toBe("Hello world");
  });
});

describe("BackgroundRuntime: cancellation", () => {
  it("publishes run.cancelled and clears the active run on explicit cancel", async () => {
    await saveOpenAICredential("sk-test");
    const hub = new SidebarHub();
    const provider = new FakeProvider();
    provider.script = (signal: AbortSignal) => ({
      [Symbol.asyncIterator]: async function* () {
        yield { type: "text.delta", delta: "partial" } as ScriptedProviderEvent;
        if (signal.aborted) throw new DOMException("Aborted", "AbortError");
        const { promise, reject } = Promise.withResolvers<never>();
        signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        await promise;
      },
    });
    const runtime = new BackgroundRuntime(hub, { provider, tabControllerFactory: unsupportedPageTabControllerFactory });
    hub.delegate = runtime;
    const port = fakePort();
    await attachView(hub, port);

    const runCommand = runtime.handleCommand({ v: 1, id: "1", type: "run.start", sessionId: await fallbackId(), prompt: "Hi" });
    await untilRequested(provider);

    const runningSnapshot = await runtime.getSnapshot();
    const runId = runningSnapshot.runs[0]?.runId;
    expect(runId).toBeDefined();

    await runtime.handleCommand({ v: 1, id: "2", type: "run.cancel", runId: runId as string });
    await runCommand;

    const cancelled = port.received.find((e) => e.type === "run.cancelled");
    expect(cancelled).toBeDefined();
    const finalSnapshot = await runtime.getSnapshot();
    expect(finalSnapshot.runs).toEqual([]);
  });

  it("persists cancelled partial text as a visible interrupted message matching the published event", async () => {
    await saveOpenAICredential("sk-test");
    const hub = new SidebarHub();
    const provider = new FakeProvider();
    provider.script = (signal: AbortSignal) => ({
      [Symbol.asyncIterator]: async function* () {
        yield { type: "text.delta", delta: "The page says" } as ScriptedProviderEvent;
        if (signal.aborted) throw new DOMException("Aborted", "AbortError");
        const { promise, reject } = Promise.withResolvers<never>();
        signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        await promise;
      },
    });
    const runtime = new BackgroundRuntime(hub, { provider, tabControllerFactory: unsupportedPageTabControllerFactory });
    hub.delegate = runtime;
    const port = fakePort();
    await attachView(hub, port);

    const runCommand = runtime.handleCommand({ v: 1, id: "1", type: "run.start", sessionId: await fallbackId(), prompt: "Hi" });
    await untilPartial(runtime, "The page says");
    const runId = (await runtime.getSnapshot()).runs[0]?.runId as string;

    await runtime.handleCommand({ v: 1, id: "2", type: "run.cancel", runId });
    await runCommand;

    const cancelled = port.received.find((e) => e.type === "run.cancelled");
    expect(cancelled).toBeDefined();
    if (cancelled?.type !== "run.cancelled") throw new Error("expected run.cancelled");
    expect(cancelled.payload.partialText).toBe("The page says");
    expect(cancelled.payload.messageId).not.toBeNull();

    const snapshot = await runtime.getSnapshot();
    const lastItem = snapshot.conversation.items.at(-1);
    expect(lastItem?.kind).toBe("message");
    if (lastItem?.kind !== "message") throw new Error("expected a message item");
    expect(lastItem.role).toBe("assistant");
    expect(lastItem.text).toContain("The page says");
    expect(lastItem.text).toContain("Stopped");
    // Never fed back into a future provider request: it is a persisted
    // ConversationItem, not part of any run's replay state.
    expect(lastItem.id).toBe(cancelled.payload.messageId);
  });

  it("ignores a second run.cancel for the same run without duplicating the terminal event", async () => {
    await saveOpenAICredential("sk-test");
    const hub = new SidebarHub();
    const provider = new FakeProvider();
    provider.script = (signal: AbortSignal) => ({
      [Symbol.asyncIterator]: async function* () {
        yield { type: "text.delta", delta: "partial" } as ScriptedProviderEvent;
        if (signal.aborted) throw new DOMException("Aborted", "AbortError");
        const { promise, reject } = Promise.withResolvers<never>();
        signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        await promise;
      },
    });
    const runtime = new BackgroundRuntime(hub, { provider, tabControllerFactory: unsupportedPageTabControllerFactory });
    hub.delegate = runtime;
    const port = fakePort();
    await attachView(hub, port);

    const runCommand = runtime.handleCommand({ v: 1, id: "1", type: "run.start", sessionId: await fallbackId(), prompt: "Hi" });
    await untilPartial(runtime, "partial");
    const runId = (await runtime.getSnapshot()).runs[0]?.runId as string;

    await runtime.handleCommand({ v: 1, id: "2", type: "run.cancel", runId });
    await runtime.handleCommand({ v: 1, id: "3", type: "run.cancel", runId });
    await runCommand;

    const cancelledEvents = port.received.filter((e) => e.type === "run.cancelled");
    expect(cancelledEvents).toHaveLength(1);
  });
});

describe("BackgroundRuntime: credential and settings changes from the options page", () => {
  function subscription(failing = false) {
    const auth = new ChatGPTAuth();
    vi.spyOn(auth, "status").mockResolvedValue({ connected: true, email: "user@example.test", signInAgain: false });
    vi.spyOn(auth, "models").mockResolvedValue([{ id: "account-model", name: "Account model" }]);
    vi.spyOn(auth, "getAuth").mockImplementation(async () => {
      if (failing) throw new ProviderStreamError("ChatGPT token exchange failed. Reconnect in settings.", "AUTHENTICATION");
      return { providerId: "openai", method: "chatgpt", secret: "test-subscription-token" };
    });
    return auth;
  }

  it("uses the subscription and account model while keeping tokens out of snapshots and exports", async () => {
    await saveOpenAICredential("sk-test-existing-key");
    const hub = new SidebarHub();
    const provider = new FakeProvider();
    const stream = vi.spyOn(provider, "streamTurn");
    provider.script = [{ type: "text.delta", delta: "Hello." }, { type: "turn.completed", replayState: null }];
    const runtime = new BackgroundRuntime(hub, { provider, chatgpt: subscription(), tabControllerFactory: unsupportedPageTabControllerFactory });
    hub.delegate = runtime;
    await runtime.handleCommand({ v: 1, id: "start", type: "run.start", sessionId: await fallbackId(), prompt: "Hello" });
    expect(stream.mock.calls[0]?.[1]).toMatchObject({ method: "chatgpt", secret: "test-subscription-token" });
    const snapshot = await runtime.getSnapshot();
    expect(snapshot.settings).toMatchObject({ modelId: "account-model", reasoningEffort: "none" });
    expect(snapshot.provider.models.map((model) => model.id)).toEqual(["account-model"]);
    expect(snapshot.credential).toMatchObject({ configured: true, chatgpt: { connected: true } });
    const exported = await runtime.handleCommand({ v: 1, id: "export", type: "context.export", sessionId: (await getOpenSessionId())! });
    for (const value of [JSON.stringify(snapshot), exported!.markdown]) {
      expect(value).not.toContain("test-subscription-token");
      expect(value).not.toContain("sk-test-existing-key");
    }
  });

  it("derives account models' efforts from Pi and resets only an effort the saved model does not support", async () => {
    const auth = subscription();
    vi.spyOn(auth, "models").mockResolvedValue([{ id: "gpt-6.1-sol", name: "GPT-6.1 Sol" }]);
    await saveAppSettings({ version: 1, providerId: "openai", modelId: "gpt-6.1-sol", reasoningEffort: "none" });
    const runtime = new BackgroundRuntime(new SidebarHub(), { provider: new FakeProvider(), chatgpt: auth, tabControllerFactory: unsupportedPageTabControllerFactory });
    const response = await runtime.handleSettingsRequest({ v: 1, id: "get", type: "settings.get" });
    expect(response).toMatchObject({
      ok: true,
      settings: { modelId: "gpt-6.1-sol", reasoningEffort: "medium" },
      provider: { models: [{ id: "gpt-6.1-sol", reasoningEfforts: ["low", "medium", "high", "xhigh", "max"], defaultReasoningEffort: "medium" }] },
      notice: 'GPT-6.1 Sol does not support "none" reasoning, so it was reset to "medium".',
    });
    expect(await getAppSettings()).toMatchObject({ modelId: "gpt-6.1-sol", reasoningEffort: "medium" });
  });

  it("does not fall back to the saved API key when the subscription cannot authenticate", async () => {
    await saveOpenAICredential("sk-test-existing-key");
    const hub = new SidebarHub();
    const provider = new FakeProvider();
    const runtime = new BackgroundRuntime(hub, { provider, chatgpt: subscription(true), tabControllerFactory: unsupportedPageTabControllerFactory });
    hub.delegate = runtime;
    const port = fakePort();
    await attachView(hub, port);
    await port.send({ v: 1, id: "sub", type: "state.subscribe", lastSeq: null });
    await runtime.handleCommand({ v: 1, id: "start", type: "run.start", sessionId: await fallbackId(), prompt: "Hello" });
    expect(provider.requests).toEqual([]);
    expect((await openConversation()).items).toEqual([]);
    expect(port.received.some((event) => event.type === "state.snapshot" && event.payload.notice?.includes("Reconnect in settings"))).toBe(true);
  });

  it("runs the connection test without page tools or changing the conversation", async () => {
    const hub = new SidebarHub();
    const provider = new FakeProvider();
    provider.script = [{ type: "text.delta", delta: "ChatGPT connection works." }, { type: "turn.completed", replayState: null }];
    const runtime = new BackgroundRuntime(hub, { provider, chatgpt: subscription(), tabControllerFactory: unsupportedPageTabControllerFactory });
    hub.delegate = runtime;
    const result = await runtime.handleCredentialRequest({ v: 1, id: "test", type: "credentials.chatgpt.test" });
    expect(result).toMatchObject({ ok: true, notice: expect.stringContaining("connection works") });
    expect(provider.requests[0]?.context.tools).toEqual([]);
    expect((await openConversation()).items).toEqual([]);
    expect((await runtime.getSnapshot()).runs).toEqual([]);
    expect(JSON.stringify(result)).not.toContain("test-subscription-token");
  });

  it("rejects models and reasoning efforts outside the account catalog", async () => {
    const runtime = new BackgroundRuntime(new SidebarHub(), { provider: new FakeProvider(), chatgpt: subscription() });
    const settings = { version: 1 as const, providerId: "openai" as const, modelId: "account-model", reasoningEffort: "high" as const };
    expect(await runtime.handleSettingsRequest({ v: 1, id: "effort", type: "settings.save", settings })).toMatchObject({ ok: false });
    expect(await runtime.handleSettingsRequest({ v: 1, id: "model", type: "settings.save", settings: { ...settings, modelId: "not-in-account" } })).toMatchObject({ ok: false });
  });

  it("pushes new credential state to already-connected sidebars without reconnecting", async () => {
    const hub = new SidebarHub();
    const runtime = new BackgroundRuntime(hub, { provider: new FakeProvider(), tabControllerFactory: unsupportedPageTabControllerFactory });
    hub.delegate = runtime;
    const port = fakePort();
    await attachView(hub, port);
    await port.send({ v: 1, id: "sub", type: "state.subscribe", lastSeq: null });
    const credentialStates = () => port.received.flatMap((event) => event.type === "state.snapshot" ? [event.payload.credential.configured] : []);
    expect(credentialStates()).toEqual([false]);

    expect(await runtime.handleCredentialRequest({ v: 1, id: "save", type: "credentials.openai.save", apiKey: "sk-test-1234" })).toMatchObject({ ok: true, configured: true });
    expect(credentialStates()).toEqual([false, true]);
    const latest = port.received.at(-1);
    expect(latest?.type === "state.snapshot" ? latest.payload.credential.maskedSuffix : null).toBe("1234");
    expect(JSON.stringify(port.received)).not.toContain("sk-test-1234");

    await runtime.handleCredentialRequest({ v: 1, id: "delete", type: "credentials.openai.delete" });
    expect(credentialStates()).toEqual([false, true, false]);
  });

  it("migrates legacy credentials at startup and dismisses the sign-in notice even during a run", async () => {
    await browser.storage.local.set({
      openaiCredential: { version: 1, apiKey: "sk-test-legacy-plaintext", updatedAt: 1 },
      chatgptCredential: { version: 1, salt: "A".repeat(24), iv: "B".repeat(16), ciphertext: "C".repeat(64), models: [] },
    });
    const hub = new SidebarHub();
    const runtime = new BackgroundRuntime(hub, { provider: new FakeProvider(), tabControllerFactory: unsupportedPageTabControllerFactory });
    hub.delegate = runtime;
    await runtime.initialize();
    expect(JSON.stringify(await browser.storage.local.get(null))).not.toContain("sk-test-legacy-plaintext");
    const status = await runtime.handleCredentialRequest({ v: 1, id: "status", type: "credentials.openai.status" });
    expect(status).toMatchObject({ ok: true, configured: true, maskedSuffix: "text", chatgpt: { connected: false, signInAgain: true } });
    const dismissed = await runtime.handleCredentialRequest({ v: 1, id: "dismiss", type: "credentials.chatgpt.notice.dismiss" });
    expect(dismissed).toMatchObject({ ok: true, chatgpt: { signInAgain: false } });
  });

  it("applies an options-page credential change only after the startup migration finishes", async () => {
    await browser.storage.local.set({ openaiCredential: { version: 1, apiKey: "sk-test-legacy-plaintext", updatedAt: 1 } });
    const sealing = Promise.withResolvers<void>();
    let sealWriteStarted = false;
    const set = browser.storage.local.set.bind(browser.storage.local);
    const spy = vi.spyOn(browser.storage.local, "set").mockImplementation(async (items) => {
      if ((items as { openaiCredential?: { version?: number } }).openaiCredential?.version === 2) {
        sealWriteStarted = true;
        await sealing.promise;
      }
      return set(items);
    });
    const hub = new SidebarHub();
    const runtime = new BackgroundRuntime(hub, { provider: new FakeProvider(), tabControllerFactory: unsupportedPageTabControllerFactory });
    hub.delegate = runtime;
    const started = runtime.initialize();
    await vi.waitFor(() => expect(sealWriteStarted).toBe(true));
    const deleted = runtime.handleCredentialRequest({ v: 1, id: "delete", type: "credentials.openai.delete" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    sealing.resolve();
    await started;
    expect(await deleted).toMatchObject({ ok: true, configured: false });
    spy.mockRestore();
    // The migration's sealed copy must not resurrect a key deleted while it ran.
    expect(await getOpenAICredential()).toBeNull();
    expect(await browser.storage.local.get("openaiCredential")).toEqual({});
  });

  it("does not broadcast when key validation fails", async () => {
    const hub = new SidebarHub();
    const provider = new FakeProvider();
    provider.validateAuth = async () => { throw new ProviderStreamError("The OpenAI API key was rejected.", "AUTHENTICATION", 401); };
    const runtime = new BackgroundRuntime(hub, { provider, tabControllerFactory: unsupportedPageTabControllerFactory });
    hub.delegate = runtime;
    const port = fakePort();
    await attachView(hub, port);
    expect(await runtime.handleCredentialRequest({ v: 1, id: "save", type: "credentials.openai.save", apiKey: "sk-bad" })).toMatchObject({ ok: false });
    expect(port.received.some((event) => event.type === "state.snapshot")).toBe(false);
  });

  it("pushes model changes saved from the options page to connected sidebars", async () => {
    const hub = new SidebarHub();
    const runtime = new BackgroundRuntime(hub, { provider: new FakeProvider(), tabControllerFactory: unsupportedPageTabControllerFactory });
    hub.delegate = runtime;
    const port = fakePort();
    await attachView(hub, port);
    const settings = { version: 1 as const, providerId: "openai" as const, modelId: "gpt-5.6-sol", reasoningEffort: "high" as const };
    await runtime.handleSettingsRequest({ v: 1, id: "s", type: "settings.save", settings });
    const latest = port.received.at(-1);
    expect(latest?.type === "state.snapshot" ? latest.payload.settings : null).toEqual(settings);
  });
});

describe("BackgroundRuntime: missing credential", () => {
  it("does not start a run and surfaces a notice when no key is configured", async () => {
    const hub = new SidebarHub();
    const provider = new FakeProvider();
    const runtime = new BackgroundRuntime(hub, { provider, tabControllerFactory: unsupportedPageTabControllerFactory });
    hub.delegate = runtime;
    const port = fakePort();
    await attachView(hub, port);

    await runtime.handleCommand({ v: 1, id: "1", type: "run.start", sessionId: await fallbackId(), prompt: "Hi" });

    const snapshot = await runtime.getSnapshot();
    expect(snapshot.runs).toEqual([]);
    expect(snapshot.conversation.items).toHaveLength(0);

    // The one-time notice is consumed by the broadcastSnapshot() the missing
    // credential path already triggered; assert it reached the connected port.
    const broadcast = port.received.find((e) => e.type === "state.snapshot");
    expect(broadcast?.type).toBe("state.snapshot");
    if (broadcast?.type === "state.snapshot") {
      expect(broadcast.payload.notice).toContain("API key");
    }
  });
});

describe("BackgroundRuntime: cross-run transcript (regression)", () => {
  it("does not carry a prior run's tool-call/tool-result items into a new run's transcript", async () => {
    await saveOpenAICredential("sk-test");
    const hub = new SidebarHub();
    const provider = new FakeProvider();
    // FakeProvider.streamTurn is called once per AgentLoop round; wire
    // distinct rounds via a counter. Run 1 emits a tool call (TabController
    // is unattached, so it resolves as a failed but still-persisted tool
    // result) then a final message; run 2 is plain text.
    let round = 0;
    const rounds: ScriptedProviderEvent[][] = [
      [
        { type: "tool.call", call: { id: "call_1", name: "browser_program", arguments: { source: 'return await fs.read("/tabs/1/page.md");' } } },
        { type: "turn.completed", replayState: null },
      ],
      [{ type: "text.delta", delta: "Done." }, { type: "turn.completed", replayState: null }],
      [{ type: "text.delta", delta: "Second reply." }, { type: "turn.completed", replayState: null }],
    ];
    provider.script = () => {
      const events = rounds[round] ?? [{ type: "turn.completed", replayState: null }];
      round += 1;
      return { [Symbol.asyncIterator]: async function* () { yield* events; } };
    };

    const runtime = new BackgroundRuntime(hub, { provider, tabControllerFactory: unsupportedPageTabControllerFactory });
    hub.delegate = runtime;
    const port = fakePort();
    await attachView(hub, port);

    await runtime.handleCommand({ v: 1, id: "1", type: "run.start", sessionId: await fallbackId(), prompt: "Show the guestbook" });
    const firstRunConversation = (await runtime.getSnapshot()).conversation;
    expect(firstRunConversation.items.some((item) => item.kind === "tool-call")).toBe(true);
    expect(firstRunConversation.items.some((item) => item.kind === "tool-result")).toBe(true);

    await runtime.handleCommand({ v: 1, id: "2", type: "run.start", sessionId: await fallbackId(), prompt: "Try again" });

    const secondRunRequest = provider.requests[2];
    expect(secondRunRequest).toBeDefined();
    expect(secondRunRequest?.context.messages.every((item) => item.role === "user" || item.role === "assistant")).toBe(true);
  });
});

describe("BackgroundRuntime: prompt-cache usage", () => {
  it("keys requests by the run's session and accumulates cached input tokens into the run record", async () => {
    await saveOpenAICredential("sk-test");
    const hub = new SidebarHub();
    const provider = new FakeProvider();
    let round = 0;
    provider.script = () => {
      round += 1;
      const events: ScriptedProviderEvent[] = round === 1
        ? [{ type: "tool.call", call: { id: "call_1", name: "browser_program", arguments: { source: "return 1;" } } }, { type: "turn.completed", replayState: null, usage: { input: 900, cacheRead: 0 } }]
        : [{ type: "text.delta", delta: "Done." }, { type: "turn.completed", replayState: null, usage: { input: 100, cacheRead: 896 } }];
      return { [Symbol.asyncIterator]: async function* () { yield* events; } };
    };
    const runtime = new BackgroundRuntime(hub, { provider, tabControllerFactory: unsupportedPageTabControllerFactory });
    hub.delegate = runtime;

    await runtime.handleCommand({ v: 1, id: "1", type: "run.start", sessionId: await fallbackId(), prompt: "Hello" });

    const sessionId = (await runtime.getSnapshot()).conversation.id;
    expect(sessionId).toMatch(/^[\da-f-]{36}$/);
    expect(provider.requests.map((request) => request.sessionId)).toEqual([sessionId, sessionId]);
    const exported = await runtime.handleCommand({ v: 1, id: "export", type: "context.export", sessionId: (await getOpenSessionId())! });
    expect(exported?.markdown).toContain('"providerResponses": 2');
    expect(exported?.markdown).toContain('"cacheRead": 896');
  });
});

describe("BackgroundRuntime: unsupported page permits ordinary chat (regression)", () => {
  it("completes a run with no page attachment when the active tab is unsupported", async () => {
    await saveOpenAICredential("sk-test");
    const hub = new SidebarHub();
    const provider = new FakeProvider();
    provider.script = [
      { type: "text.delta", delta: "I can still help without a page." },
      { type: "turn.completed", replayState: null },
    ];
    const runtime = new BackgroundRuntime(hub, { provider, tabControllerFactory: unsupportedPageTabControllerFactory });
    hub.delegate = runtime;
    const port = fakePort();
    await attachView(hub, port);

    await runtime.handleCommand({ v: 1, id: "1", type: "run.start", sessionId: await fallbackId(), prompt: "Hi, no page needed" });

    const snapshot = await runtime.getSnapshot();
    expect(snapshot.runs).toEqual([]);
    const userMessage = snapshot.conversation.items.find((item) => item.kind === "message" && item.role === "user");
    expect(userMessage?.kind === "message" ? userMessage.context : undefined).toBeNull();
    expect(provider.requests[0]?.context.systemPrompt).not.toContain("BEGIN_UNTRUSTED_PAGE_ARTIFACT");
    expect(port.received.some((e) => e.type === "run.completed")).toBe(true);
  });
});

describe("BackgroundRuntime: reconnect during approval (regression)", () => {
  it("reconstructs the pending approval card on a fresh port subscribe", async () => {
    await saveOpenAICredential("sk-test");
    const hub = new SidebarHub();
    const provider = new FakeProvider();
    provider.script = () => ({
      [Symbol.asyncIterator]: async function* () {
        yield { type: "tool.call", call: { id: "call_1", name: "request_action_confirmation", arguments: { title: "Submit", message: "Submit the draft?", artifact: "Draft" } } } as ScriptedProviderEvent;
        yield { type: "turn.completed", replayState: null } as ScriptedProviderEvent;
      },
    });
    const runtime = new BackgroundRuntime(hub, { provider, tabControllerFactory: supportedPageTabControllerFactory });
    hub.delegate = runtime;
    const firstPort = fakePort();
    await attachView(hub, firstPort);

    void runtime.handleCommand({ v: 1, id: "1", type: "run.start", sessionId: await fallbackId(), prompt: "Click submit" });
    await tick(200);

    const reconnectedPort = fakePort();
    await attachView(hub, reconnectedPort);
    await reconnectedPort.send({ v: 1, id: "2", type: "state.subscribe", lastSeq: null });

    const snapshotEvent = reconnectedPort.received.find((e) => e.type === "state.snapshot");
    expect(snapshotEvent).toBeDefined();
    if (snapshotEvent?.type !== "state.snapshot") throw new Error("expected state.snapshot");
    expect(snapshotEvent.payload.runs[0]?.status).toBe("awaiting-approval");
    expect(snapshotEvent.payload.runs[0]?.pendingApproval?.call.id).toBe("call_1");
  });
});

describe("BackgroundRuntime: permission mode", () => {
  it("saves the mode mid-run, broadcasts it, keeps it across restarts, and applies it at the run's next confirmation", async () => {
    await saveOpenAICredential("sk-test");
    const hub = new SidebarHub();
    const provider = new FakeProvider();
    let round = 0;
    provider.script = () => ({
      [Symbol.asyncIterator]: async function* () {
        round += 1;
        if (round <= 2) yield { type: "tool.call", call: { id: `call_${round}`, name: "request_action_confirmation", arguments: { title: "Submit", message: "Submit the draft?", artifact: "Draft" } } } as ScriptedProviderEvent;
        yield { type: "turn.completed", replayState: null } as ScriptedProviderEvent;
      },
    });
    const runtime = new BackgroundRuntime(hub, { provider, tabControllerFactory: supportedPageTabControllerFactory });
    hub.delegate = runtime;
    const port = fakePort();
    await attachView(hub, port);
    expect((await runtime.getSnapshot()).permissionMode).toBe("ask");

    const running = runtime.handleCommand({ v: 1, id: "1", type: "run.start", sessionId: await fallbackId(), prompt: "Submit it" });
    await tick(200);
    const runId = (await runtime.getSnapshot()).runs[0]!.runId;
    expect((await runtime.getSnapshot()).runs[0]?.pendingApproval?.call.id).toBe("call_1");

    await runtime.handleCommand({ v: 1, id: "2", type: "permissions.save", mode: "auto" });
    expect(port.received.find((event) => event.type === "permissions.changed")?.payload).toEqual({ mode: "auto" });
    await runtime.handleCommand({ v: 1, id: "3", type: "action.approve", runId, callId: "call_1" });
    await running;
    await tick(200);

    const approvals = port.received.filter((event) => event.type === "action.approval-required");
    expect(approvals.map((event) => event.type === "action.approval-required" && event.payload.call.id)).toEqual(["call_1"]);
    expect(port.received.some((event) => event.type === "run.completed")).toBe(true);
    const restarted = new BackgroundRuntime(new SidebarHub(), { provider: new FakeProvider(), tabControllerFactory: unsupportedPageTabControllerFactory });
    await restarted.initialize();
    expect((await restarted.getSnapshot()).permissionMode).toBe("auto");
  });
});

describe("BackgroundRuntime: retry gating on committed page effects (regression)", () => {
  it("marks a rate-limit failure non-retryable once a consequential action already succeeded this run", async () => {
    await saveOpenAICredential("sk-test");
    const hub = new SidebarHub();
    const provider = new FakeProvider();
    let round = 0;
    provider.script = () => {
      round += 1;
      if (round === 1) {
        return {
          [Symbol.asyncIterator]: async function* () {
            yield { type: "tool.call", call: { id: "call_1", name: "browser_program", arguments: { source: 'await browser.tab("/tabs/1/page.md").getByRole("button", {name: "Submit", exact: true}).click();' } } } as ScriptedProviderEvent;
            yield { type: "turn.completed", replayState: null } as ScriptedProviderEvent;
          },
        };
      }
      return {
        [Symbol.asyncIterator]: async function* () {
          throw new ProviderStreamError("Rate limited.", "RATE_LIMIT");
        },
      };
    };
    const runtime = new BackgroundRuntime(hub, { provider, tabControllerFactory: supportedPageTabControllerFactory });
    hub.delegate = runtime;
    const port = fakePort();
    await attachView(hub, port);

    const runCommand = runtime.handleCommand({ v: 1, id: "1", type: "run.start", sessionId: await fallbackId(), prompt: "Click submit" });
    await runCommand;

    const failed = port.received.find((e) => e.type === "run.failed");
    expect(failed).toBeDefined();
    if (failed?.type !== "run.failed") throw new Error("expected run.failed");
    expect(failed.payload.code).toBe("RATE_LIMIT");
    // RATE_LIMIT is retryable by provider-error type, but the click already
    // committed a real page effect this run, so retry must never be offered.
    expect(failed.payload.retryable).toBe(false);
  });

  const click = 'await browser.tab("/tabs/1/page.md").getByRole("button", {name: "Submit", exact: true}).click();';

  function refusedRetry(provider: FakeProvider, port: FakePort, requestsBefore: number) {
    expect(provider.requests).toHaveLength(requestsBefore);
    const snapshot = port.received.at(-1);
    if (snapshot?.type !== "state.snapshot") throw new Error("expected state.snapshot");
    expect(snapshot.payload.runs).toEqual([]);
    expect(snapshot.payload.notice).toContain("already changed a page or a connected account");
  }

  async function setup(provider: FakeProvider) {
    const hub = new SidebarHub();
    const runtime = new BackgroundRuntime(hub, { provider, tabControllerFactory: supportedPageTabControllerFactory });
    hub.delegate = runtime;
    const port = fakePort();
    await attachView(hub, port);
    return { runtime, port };
  }

  it("refuses run.retry after a failed attempt committed a page effect", async () => {
    await saveOpenAICredential("sk-test");
    const provider = new FakeProvider();
    let round = 0;
    provider.script = () => ({ [Symbol.asyncIterator]: async function* () {
      if (round++ > 0) throw new ProviderStreamError("Rate limited.", "RATE_LIMIT");
      yield { type: "tool.call", call: { id: "call_1", name: "browser_program", arguments: { source: click } } } as ScriptedProviderEvent;
      yield { type: "turn.completed", replayState: null } as ScriptedProviderEvent;
    } });
    const { runtime, port } = await setup(provider);
    await runtime.handleCommand({ v: 1, id: "start", type: "run.start", sessionId: await fallbackId(), prompt: "Click submit" });
    expect(port.received.some((event) => event.type === "run.failed")).toBe(true);

    await runtime.handleCommand({ v: 1, id: "retry", type: "run.retry", sessionId: await fallbackId() });
    refusedRetry(provider, port, 2);
  });

  it("refuses run.retry after a cancelled attempt committed a page effect", async () => {
    await saveOpenAICredential("sk-test");
    const provider = new FakeProvider();
    let round = 0;
    provider.script = (signal) => ({ [Symbol.asyncIterator]: async function* () {
      if (round++ === 0) {
        yield { type: "tool.call", call: { id: "call_1", name: "browser_program", arguments: { source: click } } } as ScriptedProviderEvent;
        yield { type: "turn.completed", replayState: null } as ScriptedProviderEvent;
        return;
      }
      if (round > 2) {
        yield { type: "turn.completed", replayState: null } as ScriptedProviderEvent;
        return;
      }
      const { promise, reject } = Promise.withResolvers<never>();
      signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      await promise;
    } });
    const { runtime, port } = await setup(provider);
    const run = runtime.handleCommand({ v: 1, id: "start", type: "run.start", sessionId: await fallbackId(), prompt: "Click submit" });
    await vi.waitFor(() => expect(provider.requests).toHaveLength(2));
    await runtime.handleCommand({ v: 1, id: "cancel", type: "run.cancel", runId: (await runtime.getSnapshot()).runs[0]!.runId });
    await run;
    expect(port.received.some((event) => event.type === "run.cancelled")).toBe(true);

    await runtime.handleCommand({ v: 1, id: "retry", type: "run.retry", sessionId: await fallbackId() });
    refusedRetry(provider, port, 2);
  });

  it("refuses run.retry after an interrupted attempt that had started a browser program", async () => {
    await saveOpenAICredential("sk-test");
    await seed({ id: "u1", kind: "message", role: "user", text: "Click submit", context: null, at: 1 });
    // The checkpoint does not record effects, so a program the interrupted attempt started may have committed one.
    await seed({ id: "c1", kind: "tool-call", call: { id: "call_1", name: "browser_program", arguments: { source: click } }, at: 2 });
    await saveRunCheckpoint({ version: 3, runId: "r1", sessionId: await ensureOpenSession(), status: "running", partialAssistantText: "", usage: null, lastSeq: 2, updatedAt: 1 });
    const provider = new FakeProvider();
    const { runtime, port } = await setup(provider);
    await runtime.initialize();

    await runtime.handleCommand({ v: 1, id: "retry", type: "run.retry", sessionId: await fallbackId() });
    refusedRetry(provider, port, 0);
  });

  it("offers connected accounts' tools from run start and refuses run.retry after a write to one", async () => {
    await saveOpenAICredential("sk-test");
    const fake = fakeMcpServers({ tools: { notion: [{ name: "notion-search", annotations: { readOnlyHint: true } }, { name: "notion-create-pages", annotations: { destructiveHint: false } }] } });
    const mcp = new McpConnections({ popup: approvingPopup(), fetcher: fake.fetcher });
    await mcp.connect("notion");
    await mcp.setTrust("notion", "model");
    const provider = new FakeProvider();
    let round = 0;
    provider.script = () => ({ [Symbol.asyncIterator]: async function* () {
      if (round++ > 0) throw new ProviderStreamError("Rate limited.", "RATE_LIMIT");
      yield { type: "tool.call", call: { id: "call_1", name: "mcp__notion__notion-create-pages", arguments: { title: "Plan" } } } as ScriptedProviderEvent;
      yield { type: "turn.completed", replayState: null } as ScriptedProviderEvent;
    } });
    const hub = new SidebarHub();
    const runtime = new BackgroundRuntime(hub, { provider, tabControllerFactory: supportedPageTabControllerFactory, mcp });
    hub.delegate = runtime;
    const port = fakePort();
    await attachView(hub, port);
    await runtime.handleCommand({ v: 1, id: "start", type: "run.start", sessionId: await fallbackId(), prompt: "Add a Notion page" });
    expect(provider.requests[0]!.context.tools!.map((tool) => tool.name)).toContain("mcp__notion__notion-create-pages");
    expect(fake.requests.some((request) => request.body.includes('"tools/call"') && request.body.includes("notion-create-pages"))).toBe(true);
    expect(port.received.find((event) => event.type === "run.failed")?.payload).toMatchObject({ code: "RATE_LIMIT", retryable: false });

    await runtime.handleCommand({ v: 1, id: "retry", type: "run.retry", sessionId: await fallbackId() });
    refusedRetry(provider, port, 2);
  });

  it("refuses run.retry after an interrupted attempt that had started a write to a connected account, not a read", async () => {
    await saveOpenAICredential("sk-test");
    await seed({ id: "u1", kind: "message", role: "user", text: "Add a task", context: null, at: 1 });
    await seed({ id: "c1", kind: "tool-call", call: { id: "call_1", name: "mcp__todoist__add-tasks", arguments: {}, mcp: { server: "todoist", tool: "add-tasks", readOnly: false } }, at: 2 });
    await saveRunCheckpoint({ version: 3, runId: "r1", sessionId: await ensureOpenSession(), status: "running", partialAssistantText: "", usage: null, lastSeq: 2, updatedAt: 1 });
    const provider = new FakeProvider();
    const { runtime, port } = await setup(provider);
    await runtime.initialize();
    await runtime.handleCommand({ v: 1, id: "retry", type: "run.retry", sessionId: await fallbackId() });
    refusedRetry(provider, port, 0);
  });

  it("keeps an interrupted attempt retryable when it only read from a connected account", async () => {
    await saveOpenAICredential("sk-test");
    await seed({ id: "u1", kind: "message", role: "user", text: "Find my tasks", context: null, at: 1 });
    await seed({ id: "c1", kind: "tool-call", call: { id: "call_1", name: "mcp__todoist__find-tasks", arguments: {}, mcp: { server: "todoist", tool: "find-tasks", readOnly: true } }, at: 2 });
    await saveRunCheckpoint({ version: 3, runId: "r1", sessionId: await ensureOpenSession(), status: "running", partialAssistantText: "", usage: null, lastSeq: 2, updatedAt: 1 });
    const provider = new FakeProvider();
    const { runtime } = await setup(provider);
    await runtime.initialize();
    await runtime.handleCommand({ v: 1, id: "retry", type: "run.retry", sessionId: await fallbackId() });
    expect(provider.requests).toHaveLength(1);
  });

  it("keeps a turn retryable across a failed retry that committed no page effect", async () => {
    await saveOpenAICredential("sk-test");
    await seed({ id: "u1", kind: "message", role: "user", text: "Read it", context: null, at: 1 });
    await saveRunCheckpoint({ version: 3, runId: "r1", sessionId: await ensureOpenSession(), status: "running", partialAssistantText: "", usage: null, lastSeq: 2, updatedAt: 1 });
    const provider = new FakeProvider();
    let round = 0;
    provider.script = () => ({ [Symbol.asyncIterator]: async function* () {
      if (round++ === 0) throw new ProviderStreamError("Rate limited.", "RATE_LIMIT");
      yield { type: "text.delta", delta: "Done." } as ScriptedProviderEvent;
      yield { type: "turn.completed", replayState: null } as ScriptedProviderEvent;
    } });
    const { runtime } = await setup(provider);
    await runtime.initialize();

    await runtime.handleCommand({ v: 1, id: "retry", type: "run.retry", sessionId: await fallbackId() });
    await runtime.handleCommand({ v: 1, id: "retry-again", type: "run.retry", sessionId: await fallbackId() });
    expect(provider.requests).toHaveLength(2);
    expect((await openConversation()).items.at(-1)).toMatchObject({ role: "assistant", text: "Done." });
  });

  it("recovers every interrupted run at startup in its own session, deciding retry per session", async () => {
    await saveOpenAICredential("sk-test");
    const clicked = await seed({ id: "u1", kind: "message", role: "user", text: "Click submit", context: null, at: 1 });
    await seed({ id: "c1", kind: "tool-call", call: { id: "call_1", name: "browser_program", arguments: { source: click } }, at: 2 });
    const read = (await createSession()).id;
    await appendConversationItem(read, { id: "u2", kind: "message", role: "user", text: "Find my tasks", context: null, at: 1 });
    await appendConversationItem(read, { id: "c2", kind: "tool-call", call: { id: "call_2", name: "mcp__todoist__find-tasks", arguments: {}, mcp: { server: "todoist", tool: "find-tasks", readOnly: true } }, at: 2 });
    const usage = { version: 1 as const, runId: "r2", billing: "api-key" as const, modelId: "gpt-5.6-terra", responses: 1, input: 90, cacheRead: 0, cacheWrite: 0, output: 9, reasoning: 0, costUsd: 0.001 };
    await saveRunCheckpoint({ version: 3, runId: "r1", sessionId: clicked, status: "running", partialAssistantText: "Clicking", usage: null, lastSeq: 2, updatedAt: 1 });
    await saveRunCheckpoint({ version: 3, runId: "r2", sessionId: read, status: "awaiting-help", partialAssistantText: "", usage, lastSeq: 3, updatedAt: 1 });
    const provider = new FakeProvider();
    const { runtime, port } = await setup(provider);
    await runtime.initialize();

    expect((await getConversation(clicked))?.items.map((item) => item.id)).toEqual(["u1", "c1", "interrupted-r1", "digest-r1"]);
    expect((await getConversation(read))?.items.map((item) => item.id)).toEqual(["u2", "c2", "interrupted-r2", "digest-r2", "usage-r2"]);
    expect((await listSessions()).find((session) => session.id === read)?.usage).toMatchObject({ input: 90, output: 9 });
    expect(await listRunCheckpoints()).toEqual([]);

    // The open session's attempt may have clicked, so it is not retried; the other only read, so it is.
    await runtime.handleCommand({ v: 1, id: "retry", type: "run.retry", sessionId: await fallbackId() });
    refusedRetry(provider, port, 0);
    await runtime.handleCommand({ v: 1, id: "open", type: "session.open", sessionId: read });
    await runtime.handleCommand({ v: 1, id: "retry-read", type: "run.retry", sessionId: await fallbackId() });
    expect(provider.requests).toHaveLength(1);
  });
});

describe("BackgroundRuntime: a run that throws outside its agent loop", () => {
  it("still ends: releases its slot, clears its checkpoint, records a failed digest, and lets the session run again", async () => {
    await saveOpenAICredential("sk-test");
    const provider = new FakeProvider();
    provider.script = [{ type: "text.delta", delta: "Done." }, { type: "turn.completed", replayState: null }];
    const hub = new SidebarHub();
    const runtime = new BackgroundRuntime(hub, { provider, tabControllerFactory: unsupportedPageTabControllerFactory });
    hub.delegate = runtime;
    const port = fakePort();
    await attachView(hub, port);
    await runtime.initialize();

    // The run's settings read (in #runAgentLoop, after the user message and checkpoint) fails once.
    const get = browser.storage.local.get.bind(browser.storage.local);
    let failed = false;
    const spy = vi.spyOn(browser.storage.local, "get").mockImplementation(async (keys) => {
      const wanted = typeof keys === "string" ? [keys] : Array.isArray(keys) ? keys : [];
      if (!failed && wanted.includes("appSettings")) {
        failed = true;
        throw new Error("storage unavailable");
      }
      return get(keys as never);
    });
    await runtime.handleCommand({ v: 1, id: "first", type: "run.start", sessionId: await fallbackId(), prompt: "First" });
    await vi.waitFor(() => expect(failed).toBe(true));
    spy.mockRestore();

    await vi.waitFor(async () => expect((await runtime.getSnapshot()).runs).toEqual([]));
    expect(provider.requests).toHaveLength(0);
    expect(port.received.filter((event) => event.type === "run.failed")).toHaveLength(1);
    expect(port.received.find((event) => event.type === "run.failed")?.payload).toMatchObject({ code: "PROTOCOL_ERROR", retryable: false });
    expect(await listRunCheckpoints()).toEqual([]);
    expect((await openConversation()).items.map((item) => item.kind === "run-digest" ? `digest:${item.digest.status}` : item.id).at(-1)).toBe("digest:failed");

    // The session is free again.
    await runtime.handleCommand({ v: 1, id: "second", type: "run.start", sessionId: await fallbackId(), prompt: "Second" });
    expect(provider.requests).toHaveLength(1);
    expect((await openConversation()).items.at(-1)).toMatchObject({ role: "assistant", text: "Done." });
  });

  it("registers a run that failed before it was announced, so the sidebar still sees its run.failed", async () => {
    await saveOpenAICredential("sk-test");
    const provider = new FakeProvider();
    const hub = new SidebarHub();
    const runtime = new BackgroundRuntime(hub, { provider, tabControllerFactory: unsupportedPageTabControllerFactory });
    hub.delegate = runtime;
    const port = fakePort();
    await attachView(hub, port);
    await runtime.initialize();

    // The run's slot is claimed, but announcing it to the hub throws: #abandonRun must register it before publishing.
    const startRun = hub.startRun.bind(hub);
    const spy = vi.spyOn(hub, "startRun").mockImplementationOnce(() => { throw new Error("hub unavailable"); });
    spy.mockImplementation(startRun);
    await runtime.handleCommand({ v: 1, id: "first", type: "run.start", sessionId: await fallbackId(), prompt: "First" });
    await vi.waitFor(async () => expect((await runtime.getSnapshot()).runs).toEqual([]));

    const runEvents = port.received.filter((event) => event.runId !== null);
    expect(runEvents.map((event) => [event.type, event.seq])).toEqual([["run.failed", 1]]);
    expect(runEvents[0]).toMatchObject({ conversationId: await ensureOpenSession(), payload: { code: "PROTOCOL_ERROR", retryable: false } });
    expect(spy).toHaveBeenCalledTimes(2);
    expect(provider.requests).toHaveLength(0);
  });
});

describe("BackgroundRuntime: approval badge", () => {
  function fakeBadge() {
    const texts: string[] = [];
    const colors: string[] = [];
    const badge = new ApprovalBadge({
      setBadgeText: async ({ text }) => { texts.push(text); },
      setBadgeBackgroundColor: async ({ color }) => { colors.push(color); },
    });
    return { badge, texts, colors };
  }

  /** Round 1 asks for confirmation; later rounds answer, or wait for cancellation. */
  function confirmationProvider(): FakeProvider {
    const provider = new FakeProvider();
    let round = 0;
    provider.script = () => {
      round += 1;
      const events: ScriptedProviderEvent[] = round === 1
        ? [{ type: "tool.call", call: { id: "call_1", name: "request_action_confirmation", arguments: { title: "Submit", message: "Submit the draft?", artifact: "Draft" } } }, { type: "turn.completed", replayState: null }]
        : [{ type: "text.delta", delta: "Done." }, { type: "turn.completed", replayState: null }];
      return { [Symbol.asyncIterator]: async function* () { yield* events; } };
    };
    return provider;
  }

  async function startAwaitingApproval(badge: ApprovalBadge) {
    await saveOpenAICredential("sk-test");
    const hub = new SidebarHub();
    const runtime = new BackgroundRuntime(hub, { provider: confirmationProvider(), tabControllerFactory: supportedPageTabControllerFactory, approvalBadge: badge,
      windows: { getLastFocused: async () => ({ id: 1 }) } });
    hub.delegate = runtime;
    const run = runtime.handleCommand({ v: 1, id: "start", type: "run.start", sessionId: await fallbackId(), prompt: "Submit it" });
    await tick(200);
    const snapshot = await runtime.getSnapshot();
    expect(snapshot.runs[0]?.status).toBe("awaiting-approval");
    return { runtime, hub, run, runId: snapshot.runs[0]!.runId };
  }

  it("sets the badge while awaiting approval and clears it when approved and the run completes", async () => {
    const { badge, texts, colors } = fakeBadge();
    const { runtime, run, runId } = await startAwaitingApproval(badge);
    expect(texts.at(-1)).toBe("!");
    expect(colors).toHaveLength(1);
    expect(badge.pending).toBe(true);

    await runtime.handleCommand({ v: 1, id: "approve", type: "action.approve", runId, callId: "call_1" });
    await run;
    expect((await runtime.getSnapshot()).runs).toEqual([]);
    expect(texts.at(-1)).toBe("");
    expect(badge.pending).toBe(false);
  });

  it("clears the badge when the approval is denied", async () => {
    const { badge, texts } = fakeBadge();
    const { runtime, run, runId } = await startAwaitingApproval(badge);
    await runtime.handleCommand({ v: 1, id: "deny", type: "action.deny", runId, callId: "call_1" });
    await tick();
    expect(texts.at(-1)).toBe("");
    await run;
    expect(texts.at(-1)).toBe("");
  });

  it("clears the badge when the run is cancelled while awaiting approval", async () => {
    const { badge, texts } = fakeBadge();
    const { runtime, run, runId } = await startAwaitingApproval(badge);
    await runtime.handleCommand({ v: 1, id: "cancel", type: "run.cancel", runId });
    await run;
    expect((await runtime.getSnapshot()).runs).toEqual([]);
    expect(texts.at(-1)).toBe("");
    expect(badge.pending).toBe(false);
  });

  it("clears the badge on every terminal transition, including a failed run", async () => {
    await saveOpenAICredential("sk-test");
    const { badge, texts } = fakeBadge();
    const provider = new FakeProvider();
    provider.script = () => ({ [Symbol.asyncIterator]: async function* () { throw new ProviderStreamError("Rate limited.", "RATE_LIMIT"); } });
    const hub = new SidebarHub();
    const runtime = new BackgroundRuntime(hub, { provider, tabControllerFactory: unsupportedPageTabControllerFactory, approvalBadge: badge });
    hub.delegate = runtime;
    await runtime.handleCommand({ v: 1, id: "start", type: "run.start", sessionId: await fallbackId(), prompt: "Hi" });
    await tick();
    expect(texts).toEqual([""]);
  });

  it("recovers a run interrupted while waiting for the user's help as interrupted and retryable, with a cleared badge", async () => {
    await saveOpenAICredential("sk-test");
    const sessionId = await ensureOpenSession();
    await appendConversationItem(sessionId, { id: "u1", kind: "message", role: "user", text: "Order my groceries", context: null, at: 1 });
    await appendConversationItem(sessionId, { id: "c1", kind: "tool-call", call: { id: "help_1", name: "request_user_help", arguments: { tab: "/agent-tabs/5/page.md", kind: "login", reason: "Sign in." } }, at: 2 });
    await saveRunCheckpoint({ version: 3, runId: "r1", sessionId, status: "awaiting-help", partialAssistantText: "", usage: null, lastSeq: 3, updatedAt: 1 });
    const { badge, texts } = fakeBadge();
    const provider = new FakeProvider();
    provider.script = [{ type: "text.delta", delta: "Retried." }, { type: "turn.completed", replayState: null }];
    const runtime = new BackgroundRuntime(new SidebarHub(), { provider, tabControllerFactory: unsupportedPageTabControllerFactory, approvalBadge: badge });
    await runtime.initialize();
    expect(texts).toEqual([""]);
    const items = (await openConversation()).items;
    expect(items.find((item) => item.id === "interrupted-r1")).toMatchObject({ role: "assistant" });
    expect(items.find((item) => item.id === "digest-r1")).toMatchObject({ digest: { status: "interrupted", entries: [{ type: "help", kind: "login", reason: "Sign in.", outcome: null }] } });
    // Asking for help is not a page effect, so the turn can be retried.
    await runtime.handleCommand({ v: 1, id: "retry", type: "run.retry", sessionId: await fallbackId() });
    expect(provider.requests).toHaveLength(1);
  });

  it("routes the toolbar click to the waiting run's chat from another chat, and to nothing once it ends", async () => {
    const { badge } = fakeBadge();
    const { runtime, hub, run, runId } = await startAwaitingApproval(badge);
    const waitingSession = (await getOpenSessionId())!;
    // The focused window's sidebar shows another chat.
    const port = await attachView(hub, fakePort(), 1, false);
    const other = hub.viewOf(port)!.sessionId;
    expect(other).not.toBe(waitingSession);
    // Named, so leaving it does not delete it as an untouched new chat.
    await runtime.handleCommand({ v: 1, id: "name", type: "session.rename", sessionId: other, title: "Other" });
    expect(badge.waitingRuns()).toEqual([runId]);
    await runtime.openAttentionSession();
    expect(hub.viewOf(port)!.sessionId).toBe(waitingSession);

    await runtime.handleCommand({ v: 1, id: "approve", type: "action.approve", runId, callId: "call_1" });
    await run;
    expect(badge.attention).toBe(false);
    await port.send({ v: 1, id: "open", type: "session.open", sessionId: other });
    await runtime.openAttentionSession();
    expect(hub.viewOf(port)!.sessionId).toBe(other);
  });

  it("saves model settings while a run waits, but refuses credential changes", async () => {
    const { badge } = fakeBadge();
    const { runtime, run, runId } = await startAwaitingApproval(badge);
    const { settings, provider } = await runtime.handleSettingsRequest({ v: 1, id: "get", type: "settings.get" }) as Extract<Awaited<ReturnType<BackgroundRuntime["handleSettingsRequest"]>>, { ok: true }>;
    const model = provider.models.find((candidate) => candidate.reasoningEfforts.some((effort) => effort !== settings.reasoningEffort))!;
    const next = { ...settings, modelId: model.id, reasoningEffort: model.reasoningEfforts.find((effort) => effort !== settings.reasoningEffort)! };
    expect(await runtime.handleSettingsRequest({ v: 1, id: "save", type: "settings.save", settings: next })).toMatchObject({ ok: true, settings: next });
    expect((await runtime.getSnapshot()).settings).toEqual(next);
    expect(await runtime.handleCredentialRequest({ v: 1, id: "key", type: "credentials.openai.save", apiKey: "sk-test-other" }))
      .toMatchObject({ ok: false, error: { message: expect.stringContaining("Wait for active runs") } });
    expect((await getOpenAICredential())?.apiKey).toBe("sk-test");
    await runtime.handleCommand({ v: 1, id: "approve", type: "action.approve", runId, callId: "call_1" });
    await run;
  });

  it("clears a stale badge at startup while recovering an interrupted approval", async () => {
    await saveRunCheckpoint({ version: 3, runId: "r1", sessionId: await ensureOpenSession(), status: "awaiting-approval", partialAssistantText: "", usage: null, lastSeq: 3, updatedAt: 1 });
    const { badge, texts } = fakeBadge();
    const runtime = new BackgroundRuntime(new SidebarHub(), { provider: new FakeProvider(), approvalBadge: badge });
    await runtime.initialize();
    await tick();
    expect(texts).toEqual([""]);
    expect((await openConversation()).items.at(-1)).toMatchObject({ id: "interrupted-r1", role: "assistant" });
  });
});

describe("BackgroundRuntime: run.retry", () => {
  const userTexts = async () => (await openConversation()).items.flatMap((item) => item.kind === "message" && item.role === "user" ? [item.text] : []);
  const answer = (text: string): ScriptedProviderEvent[] => [{ type: "text.delta", delta: text }, { type: "turn.completed", replayState: null }];

  function scriptedRounds(provider: FakeProvider, rounds: Array<ScriptedProviderEvent[] | Error>): void {
    let round = 0;
    provider.script = (signal) => {
      const next = rounds[round++] ?? answer("Extra.");
      return { [Symbol.asyncIterator]: async function* () {
        if (next instanceof Error) throw next;
        yield* next;
        if (next.at(-1)?.type === "turn.completed") return;
        const { promise, reject } = Promise.withResolvers<never>();
        signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        await promise;
      } };
    };
  }

  async function setup(provider: FakeProvider) {
    const hub = new SidebarHub();
    const runtime = new BackgroundRuntime(hub, { provider, tabControllerFactory: unsupportedPageTabControllerFactory });
    hub.delegate = runtime;
    const port = fakePort();
    await attachView(hub, port);
    return { runtime, port };
  }

  it("re-runs a failed turn without a second user message; the model sees history through the original prompt, not the failed attempt's interim text", async () => {
    await saveOpenAICredential("sk-test");
    await seed({ id: "u0", kind: "message", role: "user", text: "Earlier", context: null, at: 1 });
    await seed({ id: "a0", kind: "message", role: "assistant", text: "Earlier answer.", at: 2 });
    const provider = new FakeProvider();
    scriptedRounds(provider, [
      [{ type: "text.delta", delta: "Let me look." }, { type: "tool.call", call: { id: "call_1", name: "browser_program", arguments: { source: 'return await fs.read("/tabs/1/page.md");' } } }, { type: "turn.completed", replayState: null }],
      new ProviderStreamError("Rate limited.", "RATE_LIMIT"),
      answer("Found it."),
    ]);
    const { runtime, port } = await setup(provider);

    await runtime.handleCommand({ v: 1, id: "start", type: "run.start", sessionId: await fallbackId(), prompt: "Find it" });
    expect(port.received.find((event) => event.type === "run.failed")?.payload).toMatchObject({ code: "RATE_LIMIT", retryable: true });

    await runtime.handleCommand({ v: 1, id: "retry", type: "run.retry", sessionId: await fallbackId() });
    const started = port.received.filter((event) => event.type === "run.started").at(-1);
    expect(started?.payload).toMatchObject({ prompt: "Find it", retry: true });
    expect(port.received.filter((event) => event.type !== "session.listed").at(-1)?.type).toBe("run.completed");
    expect(await userTexts()).toEqual(["Earlier", "Find it"]);
    expect(provider.requests[2]?.context.messages.map((message) => [message.role, JSON.stringify(message.content)])).toEqual([
      ["user", JSON.stringify("Earlier")],
      ["assistant", JSON.stringify([{ type: "text", text: "Earlier answer." }])],
      ["user", JSON.stringify("Find it")],
    ]);
    // The failed attempt stays visible in the same turn, followed by the retried answer.
    const items = (await openConversation()).items;
    expect(items.some((item) => item.kind === "message" && item.text === "Let me look.")).toBe(true);
    expect(items.at(-1)).toMatchObject({ role: "assistant", text: "Found it." });
  });

  it("re-runs a cancelled turn, keeping its stopped partial text visible but out of the retried request", async () => {
    await saveOpenAICredential("sk-test");
    const provider = new FakeProvider();
    scriptedRounds(provider, [[{ type: "text.delta", delta: "The page says" }], answer("Done.")]);
    const { runtime } = await setup(provider);

    const run = runtime.handleCommand({ v: 1, id: "start", type: "run.start", sessionId: await fallbackId(), prompt: "Read it" });
    await untilPartial(runtime, "The page says");
    await runtime.handleCommand({ v: 1, id: "cancel", type: "run.cancel", runId: (await runtime.getSnapshot()).runs[0]!.runId });
    await run;

    await runtime.handleCommand({ v: 1, id: "retry", type: "run.retry", sessionId: await fallbackId() });
    expect(await userTexts()).toEqual(["Read it"]);
    expect(provider.requests[1]?.context.messages.map((message) => message.role)).toEqual(["user"]);
    const texts = (await openConversation()).items.flatMap((item) => item.kind === "message" && item.role === "assistant" ? [item.text] : []);
    expect(texts).toEqual([expect.stringContaining("Stopped"), "Done."]);
  });

  it("re-runs a turn interrupted by a background restart", async () => {
    await saveOpenAICredential("sk-test");
    await seed({ id: "u1", kind: "message", role: "user", text: "Before restart", context: null, at: 1 });
    await saveRunCheckpoint({ version: 3, runId: "r1", sessionId: await ensureOpenSession(), status: "running", partialAssistantText: "Half", usage: null, lastSeq: 2, updatedAt: 1 });
    const provider = new FakeProvider();
    scriptedRounds(provider, [answer("After restart.")]);
    const { runtime } = await setup(provider);
    await runtime.initialize();

    await runtime.handleCommand({ v: 1, id: "retry", type: "run.retry", sessionId: await fallbackId() });
    expect(await userTexts()).toEqual(["Before restart"]);
    expect(provider.requests[0]?.context.messages.map((message) => message.role)).toEqual(["user"]);
    expect((await openConversation()).items.at(-1)).toMatchObject({ role: "assistant", text: "After restart." });
  });

  it("drops a retry after a completed turn, a successful retry, a new chat, or with no history", async () => {
    await saveOpenAICredential("sk-test");
    const provider = new FakeProvider();
    scriptedRounds(provider, [answer("One."), new ProviderStreamError("Rate limited.", "RATE_LIMIT"), answer("Two.")]);
    const { runtime, port } = await setup(provider);

    await runtime.handleCommand({ v: 1, id: "none", type: "run.retry", sessionId: await fallbackId() });
    expect(provider.requests).toHaveLength(0);
    expect(port.received.at(-1)?.type).toBe("state.snapshot");

    await runtime.handleCommand({ v: 1, id: "start", type: "run.start", sessionId: await fallbackId(), prompt: "First" });
    await runtime.handleCommand({ v: 1, id: "after-complete", type: "run.retry", sessionId: await fallbackId() });
    expect(provider.requests).toHaveLength(1);

    await runtime.handleCommand({ v: 1, id: "start2", type: "run.start", sessionId: await fallbackId(), prompt: "Second" });
    await runtime.handleCommand({ v: 1, id: "retry", type: "run.retry", sessionId: await fallbackId() });
    await runtime.handleCommand({ v: 1, id: "retry-again", type: "run.retry", sessionId: await fallbackId() });
    expect(provider.requests).toHaveLength(3);
    expect(await userTexts()).toEqual(["First", "Second"]);

    scriptedRounds(provider, [new ProviderStreamError("Rate limited.", "RATE_LIMIT")]);
    await runtime.handleCommand({ v: 1, id: "start3", type: "run.start", sessionId: await fallbackId(), prompt: "Third" });
    await runtime.handleCommand({ v: 1, id: "reset", type: "session.create" });
    await runtime.handleCommand({ v: 1, id: "after-reset", type: "run.retry", sessionId: await fallbackId() });
    expect(provider.requests).toHaveLength(4);
    expect((await openConversation()).items).toEqual([]);
  });

  it("drops a retry while a run is active", async () => {
    await saveOpenAICredential("sk-test");
    const provider = new FakeProvider();
    scriptedRounds(provider, [new ProviderStreamError("Rate limited.", "RATE_LIMIT"), [{ type: "text.delta", delta: "Working" }]]);
    const { runtime } = await setup(provider);
    await runtime.handleCommand({ v: 1, id: "start", type: "run.start", sessionId: await fallbackId(), prompt: "Go" });

    const retry = runtime.handleCommand({ v: 1, id: "retry", type: "run.retry", sessionId: await fallbackId() });
    await untilPartial(runtime, "Working");
    await runtime.handleCommand({ v: 1, id: "retry-again", type: "run.retry", sessionId: await fallbackId() });
    expect(provider.requests).toHaveLength(2);
    await runtime.handleCommand({ v: 1, id: "cancel", type: "run.cancel", runId: (await runtime.getSnapshot()).runs[0]!.runId });
    await retry;
    expect(await userTexts()).toEqual(["Go"]);
  });
});

type FakeTab = { id: number; url: string; title: string; hidden: boolean };
type TagRole = "agent" | "search";

/** The open session at the start of each agent-tab test; tags name it as their owner unless a test says otherwise. */
let owner = "";
const tag = (lastUsedAt: number, role: TagRole = "agent", sessionId = owner) => ({ v: 2, role, sessionId, lastUsedAt });
/** Agent tabs per session, as counts. */
const tabCounts = (state: AgentTabsState) => Object.fromEntries(Object.entries(state.bySession).map(([id, tabs]) => [id, tabs.length]));
/** Opens an owner session before the runtime starts, so runs and tags share it. */
const openOwnerSession = async () => { owner = await ensureOpenSession(); };

/**
 * A tabs + sessions API over a mutable tab list: enough for agent-tab
 * bookkeeping and browser.open(). `tags` holds each tab's agent session value,
 * which Firefox keeps with the tab whatever ID it has.
 */
function fakeTabsApi(tabs: FakeTab[], tags = new Map<number, unknown>()) {
  let nextId = 100;
  const open = (tabId: number) => { if (!tabs.some((tab) => tab.id === tabId)) throw new Error("Invalid tab ID"); };
  const api = {
    tabs: {
      query: vi.fn(async () => tabs.map((tab) => ({ ...tab }))),
      create: vi.fn(async ({ url }: { url: string }) => {
        const tab = { id: nextId++, url, title: "", hidden: false };
        tabs.push(tab);
        return { ...tab };
      }),
      hide: vi.fn(async (tabId: number) => { tabs.find((tab) => tab.id === tabId)!.hidden = true; return [tabId]; }),
      show: vi.fn(async (tabId: number) => { tabs.find((tab) => tab.id === tabId)!.hidden = false; }),
      remove: vi.fn(async (tabId: number) => {
        const index = tabs.findIndex((tab) => tab.id === tabId);
        if (index < 0) throw new Error("Invalid tab ID");
        tabs.splice(index, 1);
        tags.delete(tabId);
      }),
      update: vi.fn(async () => {}),
      goBack: vi.fn(async () => {}),
      sendMessage: vi.fn(async (_tabId: number, message: unknown) => {
        const request = message as { id: string; type: string };
        if (request.type === "page.health") return { v: 1, id: request.id, ok: true, type: "page.health", url: "https://example.test/" };
        throw new Error("no content script");
      }),
      onUpdated: { addListener: vi.fn(), removeListener: vi.fn() },
    },
    sessions: {
      getTabValue: vi.fn(async (tabId: number, key: string): Promise<unknown> => { open(tabId); return key === AGENT_TAB_TAG_KEY ? structuredClone(tags.get(tabId)) : undefined; }),
      setTabValue: vi.fn(async (tabId: number, key: string, value: unknown) => { open(tabId); if (key === AGENT_TAB_TAG_KEY) tags.set(tabId, structuredClone(value)); }),
      removeTabValue: vi.fn(async (tabId: number, key: string) => { open(tabId); if (key === AGENT_TAB_TAG_KEY) tags.delete(tabId); }),
    },
  } satisfies TabControllerBrowserApi;
  return { api, tags, factory: () => new TabController(api) };
}

function programRound(source: string): ScriptedProviderEvent[][] {
  return [
    [{ type: "tool.call", call: { id: "program", name: "browser_program", arguments: { source } } }, { type: "turn.completed", replayState: null }],
    [{ type: "text.delta", delta: "Done." }, { type: "turn.completed", replayState: null }],
  ];
}

function scripted(provider: FakeProvider, rounds: ScriptedProviderEvent[][]): void {
  let round = 0;
  provider.script = () => {
    const events = rounds[round++] ?? [{ type: "turn.completed", replayState: null }];
    return { [Symbol.asyncIterator]: async function* () { yield* events; } };
  };
}

/** What the model was shown after the scripted program ran. */
function modelInput(provider: FakeProvider): string {
  return JSON.stringify(provider.requests.at(-1)?.context.messages);
}

/** The mount path the sidebar's tab list reports for each tab. */
async function tabPaths(runtime: BackgroundRuntime): Promise<Record<number, string>> {
  const listed = await runtime.handleCommand({ v: 1, id: "tabs", type: "tabs.list" });
  return Object.fromEntries((listed && "tabs" in listed ? listed.tabs : []).map((tab) => [tab.id, tab.path]));
}

describe("BackgroundRuntime: agent-tab ownership across restarts", () => {
  const userTab = { id: 1, url: "https://user.test/", title: "User", hidden: false };
  beforeEach(openOwnerSession);

  it("tags a tab a program opens and untags it when the program closes it", async () => {
    const { clock } = manualClock();
    const tabs = [userTab];
    const { api, tags, factory } = fakeTabsApi(tabs);
    await saveOpenAICredential("sk-test");
    const hub = new SidebarHub();
    const provider = new FakeProvider();
    scripted(provider, programRound('const page = await browser.open("https://example.test/"); return page.path();'));
    const runtime = new BackgroundRuntime(hub, { provider, tabControllerFactory: factory, clock });
    hub.delegate = runtime;
    await runtime.initialize();

    await runtime.handleCommand({ v: 1, id: "open", type: "run.start", sessionId: await fallbackId(), prompt: "Open example" });
    await vi.waitFor(() => expect([...tags]).toEqual([[100, tag(clock.now())]]));

    scripted(provider, programRound('return fs.remove("/agent-tabs/100/page.md");'));
    await runtime.handleCommand({ v: 1, id: "close", type: "run.start", sessionId: await fallbackId(), prompt: "Close it" });
    expect(tabs.map((tab) => tab.id)).toEqual([1]);
    expect(api.sessions.removeTabValue).toHaveBeenCalledWith(100, AGENT_TAB_TAG_KEY);
    expect(api.sessions.removeTabValue.mock.invocationCallOrder[0]).toBeLessThan(api.tabs.remove.mock.invocationCallOrder[0]!);
    expect(tags.size).toBe(0);
  });

  it("untags a tab moved to /tabs and tags a tab moved to /agent-tabs", async () => {
    const { clock } = manualClock();
    const tabs = [userTab, { id: 5, url: "https://agent-5.test/", title: "", hidden: true }];
    const { tags, factory } = fakeTabsApi(tabs, new Map([[5, tag(clock.now() - 1)]]));
    await saveOpenAICredential("sk-test");
    const hub = new SidebarHub();
    const provider = new FakeProvider();
    scripted(provider, programRound('await fs.move("/agent-tabs/5/page.md", "/tabs/5/page.md"); return fs.move("/tabs/1/page.md", "/agent-tabs/1/page.md");'));
    const runtime = new BackgroundRuntime(hub, { provider, tabControllerFactory: factory, clock });
    hub.delegate = runtime;
    await runtime.initialize();

    await runtime.handleCommand({ v: 1, id: "move", type: "run.start", sessionId: await fallbackId(), prompt: "Swap tabs" });
    await vi.waitFor(() => expect([...tags]).toEqual([[1, tag(clock.now())]]));
    expect(tabs.map((tab) => [tab.id, tab.hidden])).toEqual([[1, true], [5, false]]);
    expect(await tabPaths(runtime)).toEqual({ 1: "/agent-tabs/1/page.md", 5: "/tabs/5/page.md" });
  });

  it("restores ownership after a browser restart reassigns tab IDs, from session tags alone", async () => {
    const { clock } = manualClock();
    const before = [userTab];
    const first = fakeTabsApi(before);
    await saveOpenAICredential("sk-test");
    const provider = new FakeProvider();
    scripted(provider, programRound('const a = await browser.open("https://a.test/"); const b = await browser.open("https://b.test/"); return [a.path(), b.path()];'));
    const hub = new SidebarHub();
    const runtime = new BackgroundRuntime(hub, { provider, tabControllerFactory: first.factory, clock });
    hub.delegate = runtime;
    await runtime.initialize();
    await runtime.handleCommand({ v: 1, id: "open", type: "run.start", sessionId: await fallbackId(), prompt: "Open two tabs" });
    await vi.waitFor(() => expect([...first.tags.keys()]).toEqual([100, 101]));

    // Firefox restarts: the session values follow the tabs to new IDs, and the
    // old IDs now name a user tab and an untagged hidden tab showing an agent tab's URL.
    const after = [
      { id: 100, url: "https://user-2.test/", title: "User 2", hidden: false },
      { id: 101, url: "https://b.test/", title: "", hidden: true },
      { id: 7, url: "https://a.test/navigated", title: "", hidden: true },
      { id: 8, url: "https://b.test/", title: "", hidden: true },
    ];
    const second = fakeTabsApi(after, new Map([[7, first.tags.get(100)], [8, first.tags.get(101)]]));
    const restarted = new BackgroundRuntime(new SidebarHub(), { provider: new FakeProvider(), tabControllerFactory: second.factory, clock });
    await restarted.initialize();

    expect(tabCounts((await restarted.getSnapshot()).agentTabs)).toEqual({ [owner]: 2 });
    expect(await tabPaths(restarted)).toEqual({ 100: "/tabs/100/page.md", 101: "/tabs/101/page.md", 7: "/agent-tabs/7/page.md", 8: "/agent-tabs/8/page.md" });
    // Restored tags are current, so they are not rewritten, and untagged tabs stay untagged.
    expect(second.api.sessions.setTabValue).not.toHaveBeenCalled();
    expect([...second.tags.keys()]).toEqual([7, 8]);
  });

  it("restores the search tab's role", async () => {
    const { clock } = manualClock();
    const tabs = [userTab, { id: 5, url: "https://search.test/", title: "", hidden: true }, { id: 6, url: "https://agent-6.test/", title: "", hidden: true }];
    const { api, tags, factory } = fakeTabsApi(tabs, new Map([[5, tag(1, "search")], [6, tag(1)]]));
    await saveOpenAICredential("sk-test");
    const hub = new SidebarHub();
    const provider = new FakeProvider();
    scripted(provider, programRound('return fs.remove("/agent-tabs/6/page.md");'));
    const runtime = new BackgroundRuntime(hub, { provider, tabControllerFactory: factory, clock });
    hub.delegate = runtime;
    await runtime.initialize();

    // Releasing tab 6 resyncs ownership; a lost search role would rewrite tab 5's tag.
    await runtime.handleCommand({ v: 1, id: "run", type: "run.start", sessionId: await fallbackId(), prompt: "Close tab 6" });
    await vi.waitFor(() => expect([...tags]).toEqual([[5, tag(1, "search")]]));
    expect(api.sessions.setTabValue).not.toHaveBeenCalled();
  });

  it("releases and untags a tagged tab Firefox restored as visible, without hiding it", async () => {
    const tabs = [userTab, { id: 5, url: "https://agent-5.test/", title: "", hidden: false }];
    const { api, tags, factory } = fakeTabsApi(tabs, new Map([[5, tag(1)]]));
    const runtime = new BackgroundRuntime(new SidebarHub(), { provider: new FakeProvider(), tabControllerFactory: factory });
    await runtime.initialize();

    expect(tabCounts((await runtime.getSnapshot()).agentTabs)).toEqual({});
    expect(await tabPaths(runtime)).toEqual({ 1: "/tabs/1/page.md", 5: "/tabs/5/page.md" });
    expect(tags.size).toBe(0);
    expect(api.tabs.hide).not.toHaveBeenCalled();
    expect(tabs.map((tab) => tab.id)).toEqual([1, 5]);
  });

  it("adopts a tagged hidden tab that session restore creates after startup, and only that one", async () => {
    const tabs: FakeTab[] = [userTab];
    const { tags, factory } = fakeTabsApi(tabs);
    const hub = new SidebarHub();
    const runtime = new BackgroundRuntime(hub, { provider: new FakeProvider(), tabControllerFactory: factory });
    hub.delegate = runtime;
    const port = fakePort();
    await attachView(hub, port);
    await runtime.initialize();

    tabs.push(
      { id: 20, url: "https://agent-20.test/", title: "", hidden: true },
      { id: 21, url: "https://agent-21.test/", title: "", hidden: true },
      { id: 22, url: "https://agent-22.test/", title: "", hidden: false },
    );
    tags.set(20, tag(1)).set(22, tag(1));
    await Promise.all([20, 21, 22].map((id) => runtime.handleTabCreated(id)));

    await vi.waitFor(async () => expect(tabCounts((await runtime.getSnapshot()).agentTabs)).toEqual({ [owner]: 1 }));
    expect(await tabPaths(runtime)).toMatchObject({ 20: "/agent-tabs/20/page.md", 21: "/tabs/21/page.md", 22: "/tabs/22/page.md" });
    expect([...tags.keys()]).toEqual([20]);
    expect(port.received.flatMap((event) => event.type === "agent-tabs.changed" ? [tabCounts(event.payload)] : [])).toEqual([{ [owner]: 1 }]);
  });

  it("keeps a tab it is opening when tabs.onCreated reports it before it is hidden", async () => {
    const tabs = [userTab];
    const { api, tags, factory } = fakeTabsApi(tabs);
    await saveOpenAICredential("sk-test");
    const hub = new SidebarHub();
    const provider = new FakeProvider();
    scripted(provider, programRound('const page = await browser.open("https://example.test/"); return page.path();'));
    const runtime = new BackgroundRuntime(hub, { provider, tabControllerFactory: factory });
    hub.delegate = runtime;
    await runtime.initialize();
    const create = api.tabs.create.getMockImplementation()!;
    const created: Promise<void>[] = [];
    api.tabs.create.mockImplementation(async (properties) => {
      const tab = await create(properties);
      created.push(runtime.handleTabCreated(tab.id));
      return tab;
    });

    await runtime.handleCommand({ v: 1, id: "open", type: "run.start", sessionId: await fallbackId(), prompt: "Open example" });
    await Promise.all(created);
    await vi.waitFor(() => expect([...tags.keys()]).toEqual([100]));
    expect(await tabPaths(runtime)).toMatchObject({ 100: "/agent-tabs/100/page.md" });
    expect(tabs.find((tab) => tab.id === 100)?.hidden).toBe(true);
  });

  it("holds sidebar commands until startup restoration finishes", async () => {
    const { api, factory } = fakeTabsApi([userTab, { id: 5, url: "https://kept.test/", title: "Kept", hidden: true }], new Map([[5, tag(100)]]));
    const gate = Promise.withResolvers<void>();
    const getTabValue = api.sessions.getTabValue.getMockImplementation()!;
    api.sessions.getTabValue.mockImplementation(async (tabId, key) => { await gate.promise; return getTabValue(tabId, key); });
    const runtime = new BackgroundRuntime(new SidebarHub(), { provider: new FakeProvider(), tabControllerFactory: factory });

    const startup = runtime.initialize();
    let paths: Record<number, string> | undefined;
    const listed = tabPaths(runtime).then((result) => { paths = result; });
    await tick();
    expect(paths).toBeUndefined();
    gate.resolve();
    await Promise.all([startup, listed]);
    expect(paths?.[5]).toBe("/agent-tabs/5/page.md");
  });
});

/** A manual clock: `sweep()` fires the runtime's idle timer and waits for it to settle. */
function manualClock(start = 10_000_000) {
  let time = start;
  let timer: (() => void) | null = null;
  const clock: RuntimeClock = { now: () => time, setInterval: (callback) => { timer = callback; return 1; } };
  return {
    clock,
    advance(ms: number) { time += ms; },
    async sweep() { timer!(); await tick(); },
  };
}

/** A provider whose single round blocks until `release()`, keeping a run active. */
function blockingProvider(): { provider: FakeProvider; release: () => void } {
  const provider = new FakeProvider();
  const gate = Promise.withResolvers<void>();
  provider.script = () => ({ [Symbol.asyncIterator]: async function* () {
    await gate.promise;
    yield { type: "turn.completed", replayState: null } as ScriptedProviderEvent;
  } });
  return { provider, release: () => gate.resolve() };
}

describe("BackgroundRuntime: closing agent tabs", () => {
  beforeEach(openOwnerSession);
  const minute = 60_000;
  const userTab = { id: 1, url: "https://user.test/", title: "User", hidden: false };
  const agentTab = (id: number) => ({ id, url: `https://agent-${id}.test/`, title: "", hidden: true });
  /** Session tags of agent tabs restored at startup, each idle for the given time; the first is the search tab. */
  const owned = (now: number, ...entries: [number, number][]) =>
    new Map<number, unknown>(entries.map(([id, idleMs], index) => [id, tag(now - idleMs, index === 0 ? "search" : "agent")]));

  it("closes the chat's agent tabs, including its search tab, on request and leaves user tabs alone", async () => {
    const { clock } = manualClock();
    const tabs = [userTab, agentTab(5), agentTab(6)];
    const { tags, factory } = fakeTabsApi(tabs, owned(clock.now(), [5, 0], [6, 0]));
    const hub = new SidebarHub();
    const runtime = new BackgroundRuntime(hub, { provider: new FakeProvider(), tabControllerFactory: factory, clock });
    hub.delegate = runtime;
    const port = fakePort();
    await attachView(hub, port);
    await runtime.initialize();
    expect(tabCounts((await runtime.getSnapshot()).agentTabs)).toEqual({ [owner]: 2 });

    await port.send({ v: 1, id: "close", type: "tabs.closeAgentTabs", sessionId: owner });
    expect(tabs.map((tab) => tab.id)).toEqual([1]);
    expect(tags.size).toBe(0);
    expect(tabCounts((await runtime.getSnapshot()).agentTabs)).toEqual({});
    const counts = port.received.flatMap((event) => event.type === "agent-tabs.changed" ? [tabCounts(event.payload)] : []);
    expect([counts[0], counts.at(-1)]).toEqual([{ [owner]: 2 }, {}]);
  });

  it("refuses to close agent tabs while a run is active", async () => {
    const { clock } = manualClock();
    const tabs = [userTab, agentTab(5)];
    const { factory } = fakeTabsApi(tabs, owned(clock.now(), [5, 0]));
    await saveOpenAICredential("sk-test");
    const hub = new SidebarHub();
    const { provider, release } = blockingProvider();
    const runtime = new BackgroundRuntime(hub, { provider, tabControllerFactory: factory, clock });
    hub.delegate = runtime;
    await runtime.initialize();

    const run = runtime.handleCommand({ v: 1, id: "run", type: "run.start", sessionId: await fallbackId(), prompt: "Wait" });
    await untilRequested(provider);
    expect((await runtime.getSnapshot()).runs).toHaveLength(1);
    await runtime.handleCommand({ v: 1, id: "close", type: "tabs.closeAgentTabs", sessionId: owner });
    expect(tabs.map((tab) => tab.id)).toEqual([1, 5]);
    release();
    await run;
    await runtime.handleCommand({ v: 1, id: "close", type: "tabs.closeAgentTabs", sessionId: owner });
    expect(tabs.map((tab) => tab.id)).toEqual([1]);
  });

  it("closes another chat's agent tabs while a run is active, refusing only the running chat's", async () => {
    const { clock } = manualClock();
    const other = (await createSession()).id;
    const tabs = [userTab, agentTab(5), agentTab(6)];
    const { factory } = fakeTabsApi(tabs, new Map<number, unknown>([[5, tag(clock.now())], [6, tag(clock.now(), "agent", other)]]));
    await saveOpenAICredential("sk-test");
    const hub = new SidebarHub();
    const { provider, release } = blockingProvider();
    const runtime = new BackgroundRuntime(hub, { provider, tabControllerFactory: factory, clock });
    hub.delegate = runtime;
    await runtime.initialize();

    const run = runtime.handleCommand({ v: 1, id: "run", type: "run.start", sessionId: await fallbackId(), prompt: "Wait" });
    await untilRequested(provider);
    await runtime.handleCommand({ v: 1, id: "close", type: "tabs.closeAgentTabs", sessionId: owner });
    expect(tabs.map((tab) => tab.id)).toEqual([1, 5, 6]);
    await runtime.handleCommand({ v: 1, id: "close", type: "tabs.closeAgentTabs", sessionId: other });
    expect(tabs.map((tab) => tab.id)).toEqual([1, 5]);
    release();
    await run;
  });

  it("auto-closes idle tabs of chats without a run while another chat's run is active", async () => {
    const { clock, advance, sweep } = manualClock();
    const other = (await createSession()).id;
    const tabs = [userTab, agentTab(5), agentTab(6)];
    // Last used before the run started, so the run's end does not restart its idle period.
    const { factory } = fakeTabsApi(tabs, new Map<number, unknown>([[5, tag(clock.now() - minute)], [6, tag(clock.now(), "agent", other)]]));
    await saveOpenAICredential("sk-test");
    const hub = new SidebarHub();
    const { provider, release } = blockingProvider();
    const runtime = new BackgroundRuntime(hub, { provider, tabControllerFactory: factory, clock });
    hub.delegate = runtime;
    await runtime.initialize();

    const run = runtime.handleCommand({ v: 1, id: "run", type: "run.start", sessionId: await fallbackId(), prompt: "Wait" });
    await untilRequested(provider);
    advance(AGENT_TAB_IDLE_MS + minute);
    await sweep();
    // Both are idle; only the running chat's tab is spared.
    expect(tabs.map((tab) => tab.id)).toEqual([1, 5]);
    release();
    await run;
    await sweep();
    expect(tabs.map((tab) => tab.id)).toEqual([1]);
  });

  it("auto-closes restored agent tabs once their tagged last use is older than the idle period", async () => {
    const { clock, advance, sweep } = manualClock();
    const tabs = [userTab, agentTab(5), agentTab(6)];
    const { tags, factory } = fakeTabsApi(tabs, owned(clock.now(), [5, AGENT_TAB_IDLE_MS + minute], [6, 5 * minute]));
    const runtime = new BackgroundRuntime(new SidebarHub(), { provider: new FakeProvider(), tabControllerFactory: factory, clock });
    await runtime.initialize();

    await sweep();
    expect(tabs.map((tab) => tab.id)).toEqual([1, 6]);
    expect([...tags]).toEqual([[6, tag(clock.now() - 5 * minute)]]);

    advance(AGENT_TAB_IDLE_MS - 6 * minute);
    await sweep();
    expect(tabs.map((tab) => tab.id)).toEqual([1, 6]);
    advance(2 * minute);
    await sweep();
    expect(tabs.map((tab) => tab.id)).toEqual([1]);
  });

  it("never auto-closes while a run is active, and restarts the idle period of tabs the run used", async () => {
    const { clock, advance, sweep } = manualClock();
    const tabs = [userTab, agentTab(5)];
    const { tags, factory } = fakeTabsApi(tabs, owned(clock.now(), [5, minute]));
    await saveOpenAICredential("sk-test");
    const hub = new SidebarHub();
    const provider = new FakeProvider();
    const gate = Promise.withResolvers<void>();
    let round = 0;
    provider.script = () => ({ [Symbol.asyncIterator]: async function* () {
      if (round++ === 0) {
        yield { type: "tool.call", call: { id: "open", name: "browser_program", arguments: { source: 'const page = await browser.open("https://example.test/"); return page.path();' } } } as ScriptedProviderEvent;
      } else await gate.promise;
      yield { type: "turn.completed", replayState: null } as ScriptedProviderEvent;
    } });
    const runtime = new BackgroundRuntime(hub, { provider, tabControllerFactory: factory, clock });
    hub.delegate = runtime;
    await runtime.initialize();

    const run = runtime.handleCommand({ v: 1, id: "run", type: "run.start", sessionId: await fallbackId(), prompt: "Open example and think for a long time" });
    await vi.waitFor(() => expect(tabs.map((tab) => tab.id)).toEqual([1, 5, 100]));
    advance(AGENT_TAB_IDLE_MS + 10 * minute);
    await sweep();
    // Tab 5 is idle and tab 100 was opened long ago, but a run is active.
    expect(tabs.map((tab) => tab.id)).toEqual([1, 5, 100]);

    gate.resolve();
    await run;
    await sweep();
    expect(tabs.map((tab) => tab.id)).toEqual([1, 100]);
    // The restarted idle period is written to the tag, so it survives a restart too.
    expect([...tags]).toEqual([[100, tag(clock.now())]]);
    advance(AGENT_TAB_IDLE_MS + minute);
    await sweep();
    expect(tabs.map((tab) => tab.id)).toEqual([1]);
  });
});

describe("BackgroundRuntime: Phase 0 integration (regression)", () => {
  const userTab = { id: 1, url: "https://user.test/", title: "User", hidden: false };
  beforeEach(openOwnerSession);

  it("finishes interrupted-run recovery and starts the idle sweep even when agent-tab restoration fails", async () => {
    await saveOpenAICredential("sk-test");
    await seed({ id: "u1", kind: "message", role: "user", text: "Before restart", context: null, at: 1 });
    await saveRunCheckpoint({ version: 3, runId: "r1", sessionId: await ensureOpenSession(), status: "running", partialAssistantText: "", usage: null, lastSeq: 2, updatedAt: 1 });
    const { api, factory } = fakeTabsApi([userTab]);
    api.tabs.query.mockRejectedValueOnce(new Error("Tabs unavailable."));
    const { clock, sweep } = manualClock();
    const provider = new FakeProvider();
    scripted(provider, [[{ type: "text.delta", delta: "After restart." }, { type: "turn.completed", replayState: null }]]);
    const hub = new SidebarHub();
    const runtime = new BackgroundRuntime(hub, { provider, tabControllerFactory: factory, clock });
    hub.delegate = runtime;

    await runtime.initialize();
    await sweep();
    await runtime.handleCommand({ v: 1, id: "retry", type: "run.retry", sessionId: await fallbackId() });
    expect(provider.requests).toHaveLength(1);
    expect((await openConversation()).items.at(-1)).toMatchObject({ role: "assistant", text: "After restart." });
  });

  it("keeps a tab adopted while an earlier ownership write is still reading the tab list", async () => {
    const tabs = [userTab, { id: 5, url: "https://agent-5.test/", title: "", hidden: true }];
    const { api, tags, factory } = fakeTabsApi(tabs, new Map([[5, tag(1)]]));
    // Hold the tab-list read that releasing tab 5 starts until the next tab is created and hidden.
    const query = api.tabs.query.getMockImplementation()!;
    const remove = api.tabs.remove.getMockImplementation()!;
    const hide = api.tabs.hide.getMockImplementation()!;
    const gate = Promise.withResolvers<void>();
    let stallNext = false;
    api.tabs.query.mockImplementation(async () => {
      const listed = await query();
      if (stallNext) { stallNext = false; await gate.promise; }
      return listed;
    });
    api.tabs.remove.mockImplementation(async (tabId: number) => { await remove(tabId); stallNext = true; });
    api.tabs.hide.mockImplementation(async (tabId: number) => { const hidden = await hide(tabId); gate.resolve(); return hidden; });
    await saveOpenAICredential("sk-test");
    const hub = new SidebarHub();
    const provider = new FakeProvider();
    scripted(provider, programRound('await fs.remove("/agent-tabs/5/page.md"); const page = await browser.open("https://example.test/"); return page.path();'));
    const runtime = new BackgroundRuntime(hub, { provider, tabControllerFactory: factory });
    hub.delegate = runtime;
    await runtime.initialize();

    await runtime.handleCommand({ v: 1, id: "run", type: "run.start", sessionId: await fallbackId(), prompt: "Swap tabs" });
    expect(modelInput(provider)).toContain("/agent-tabs/100/page.md");
    await vi.waitFor(() => expect([...tags.keys()]).toEqual([100]));
    expect(tabCounts((await runtime.getSnapshot()).agentTabs)).toEqual({ [owner]: 1 });
  });

  it("retries an untag that failed on a later ownership change", async () => {
    const tabs = [userTab, { id: 5, url: "https://agent-5.test/", title: "", hidden: true }, { id: 6, url: "https://agent-6.test/", title: "", hidden: true }];
    const { api, tags, factory } = fakeTabsApi(tabs, new Map([[5, tag(1)], [6, tag(1)]]));
    await saveOpenAICredential("sk-test");
    const hub = new SidebarHub();
    const provider = new FakeProvider();
    scripted(provider, programRound('return fs.move("/agent-tabs/5/page.md", "/tabs/5/page.md");'));
    const runtime = new BackgroundRuntime(hub, { provider, tabControllerFactory: factory });
    hub.delegate = runtime;
    await runtime.initialize();
    api.sessions.removeTabValue.mockRejectedValue(new Error("Session store busy."));

    await runtime.handleCommand({ v: 1, id: "move", type: "run.start", sessionId: await fallbackId(), prompt: "Show tab 5" });
    await tick();
    expect([...tags.keys()]).toEqual([5, 6]);
    api.sessions.removeTabValue.mockReset();
    scripted(provider, programRound('return fs.remove("/agent-tabs/6/page.md");'));
    await runtime.handleCommand({ v: 1, id: "close", type: "run.start", sessionId: await fallbackId(), prompt: "Close tab 6" });
    await vi.waitFor(() => expect(tags.size).toBe(0));
    expect(tabs.map((tab) => [tab.id, tab.hidden])).toEqual([[1, false], [5, false]]);
  });
});

describe("BackgroundRuntime: session-scoped workspace and agent tabs", () => {
  const userTab = () => ({ id: 1, url: "https://user.test/", title: "User", hidden: false });
  const agentTab = (id: number) => ({ id, url: `https://agent-${id}.test/`, title: "", hidden: true });
  beforeEach(openOwnerSession);

  async function setup(tabs: FakeTab[] = [userTab()], tags = new Map<number, unknown>(), clock?: RuntimeClock) {
    await saveOpenAICredential("sk-test");
    const fake = fakeTabsApi(tabs, tags);
    const hub = new SidebarHub();
    const provider = new FakeProvider();
    const runtime = new BackgroundRuntime(hub, { provider, tabControllerFactory: fake.factory, clock });
    hub.delegate = runtime;
    await runtime.initialize();
    const send = async (command: Record<string, unknown>) => runtime.handleCommand({ v: 1, id: crypto.randomUUID(), ...await inOpenChat(command) } as SidebarCommand);
    const program = (source: string, prompt = "Run a program") => { scripted(provider, programRound(source)); return send({ type: "run.start", prompt }); };
    const exported = async (sessionId: string) => (await send({ type: "context.export", sessionId }) as { markdown: string }).markdown.split("## Scratch files")[1];
    return { ...fake, tabs, hub, provider, runtime, send, program, exported };
  }
  const workspaceKeys = async (sessionId: string) => Object.keys(await browser.storage.local.get(null)).filter((key) => key.startsWith(`workspace:${sessionId}:`));

  it("persists each chat's /workspace across a restart, keeps chats apart, exports it, and deletes it with the chat", async () => {
    const { runtime, provider, send, program, exported, factory } = await setup();
    await program('return fs.write("/workspace/notes.md", "Alpha notes");');
    const alpha = owner;
    await send({ type: "session.create" });
    const beta = (await runtime.getSnapshot()).conversation.id;
    await program('return [fs.list("/workspace"), fs.write("/workspace/notes.md", "Beta notes")];');
    expect(modelInput(provider)).toContain("[[],");

    expect(await exported(alpha)).toContain("Alpha notes");
    expect(await exported(alpha)).not.toContain("Beta notes");
    expect(await exported(beta)).toContain("Beta notes");

    const restartedProvider = new FakeProvider();
    const restarted = new BackgroundRuntime(new SidebarHub(), { provider: restartedProvider, tabControllerFactory: factory });
    await restarted.initialize();
    await restarted.handleCommand({ v: 1, id: "open", type: "session.open", sessionId: alpha });
    scripted(restartedProvider, programRound('return fs.read("/workspace/notes.md");'));
    await restarted.handleCommand({ v: 1, id: "run", type: "run.start", sessionId: await fallbackId(), prompt: "Read my notes" });
    expect(modelInput(restartedProvider)).toContain("Alpha notes");

    expect(await workspaceKeys(alpha)).toHaveLength(1);
    await restarted.handleCommand({ v: 1, id: "delete", type: "session.delete", sessionId: alpha, closeAgentTabs: true });
    expect(await workspaceKeys(alpha)).toEqual([]);
    expect(await workspaceKeys(beta)).toHaveLength(1);
  });

  const attachment = (name: string, text = name) => ({ name, mimeType: "text/plain", data: btoa(text), bytes: text.length, text: true });

  it("shares one /workspace per chat between its run and the user's attachments, then loads it afresh once neither holds it", async () => {
    const { runtime, provider, send, exported } = await setup();
    const attached = Promise.withResolvers<void>();
    const waiting = Promise.withResolvers<void>();
    let round = 0;
    provider.script = () => {
      const current = round++;
      return { [Symbol.asyncIterator]: async function* () {
        if (current === 0) {
          // Loads the run's view of the workspace before anything is attached.
          yield { type: "tool.call", call: { id: "list", name: "browser_program", arguments: { source: 'return fs.list("/workspace");' } } } as ScriptedProviderEvent;
        } else if (current === 1) {
          waiting.resolve();
          await attached.promise;
          yield { type: "tool.call", call: { id: "write", name: "browser_program", arguments: { source: 'await fs.write("/workspace/notes.md", "n"); return fs.list("/workspace");' } } } as ScriptedProviderEvent;
        } else {
          yield { type: "text.delta", delta: "Done." } as ScriptedProviderEvent;
        }
        yield { type: "turn.completed", replayState: null } as ScriptedProviderEvent;
      } };
    };
    const started = send({ type: "run.start", prompt: "Work" });
    await waiting.promise;
    expect(await runtime.withScratchFiles(owner, (files) => files.attach([attachment("cv.txt", "cv")]))).toEqual(["/workspace/uploads/cv.txt"]);
    attached.resolve();
    await started;
    // The run saw the attachment, and its own write took the next slot instead of overwriting it.
    expect(modelInput(provider)).toContain("/workspace/uploads/cv.txt");
    expect((await loadWorkspaceFiles(owner)).map((file) => [file.slot, file.path])).toEqual([[0, "/workspace/uploads/cv.txt"], [1, "/workspace/notes.md"]]);
    // Exported by name, type, and size only.
    expect(await exported(owner)).toContain('"/workspace/uploads/cv.txt": "[attached \\"cv.txt\\", text/plain, 2 bytes]"');
    expect(await exported(owner)).not.toContain(btoa("cv"));

    // Nobody holds it now, so the next holder reads storage again.
    await workspaceStore(owner).write({ slot: 5, path: "/workspace/uploads/late.txt", kind: "upload", ...attachment("late.txt") });
    await tick();
    expect(await runtime.withScratchFiles(owner, (files) => files.attach([attachment("late.txt")]))).toEqual(["/workspace/uploads/late-2.txt"]);
  });

  it("closes a deleted chat's /workspace so an attachment in progress writes nothing after the deletion", async () => {
    const { runtime, send } = await setup();
    const doomed = (await createSession()).id;
    const deleted = Promise.withResolvers<void>();
    const pending = runtime.withScratchFiles(doomed, async (files) => {
      await files.attach([attachment("first.txt")]);
      await deleted.promise;
      return files.attach([attachment("second.txt")]);
    });
    await vi.waitFor(async () => expect(await workspaceKeys(doomed)).toHaveLength(1));
    await send({ type: "session.delete", sessionId: doomed, closeAgentTabs: true });
    deleted.resolve();
    await expect(pending).rejects.toMatchObject({ code: "CLOSED" });
    expect(await workspaceKeys(doomed)).toEqual([]);
  });

  it("tags tabs with their chat; other chats neither list nor reach them, and switching chats leaves them alone", async () => {
    const { runtime, provider, send, program, tags, tabs } = await setup();
    await program('const page = await browser.open("https://a.test/"); return page.path();');
    await vi.waitFor(() => expect(tags.get(100)).toMatchObject({ v: 2, role: "agent", sessionId: owner }));

    await send({ type: "session.create" });
    const beta = (await runtime.getSnapshot()).conversation.id;
    expect(tabs.find((tab) => tab.id === 100)?.hidden).toBe(true);
    expect(tabCounts((await runtime.getSnapshot()).agentTabs)).toEqual({ [owner]: 1 });
    expect(await tabPaths(runtime)).toEqual({ 1: "/tabs/1/page.md" });

    await program('return [fs.list("/tabs"), fs.list("/agent-tabs")];');
    expect(modelInput(provider)).toContain("/tabs/1/page.md");
    expect(modelInput(provider)).not.toContain("/100/page.md");
    await program('return fs.read("/agent-tabs/100/page.md");');
    expect(modelInput(provider)).toContain("closed or unsupported");

    await program('return fs.move("/tabs/1/page.md", "/agent-tabs/1/page.md");');
    await vi.waitFor(() => expect(tags.get(1)).toMatchObject({ v: 2, role: "agent", sessionId: beta }));
    expect(tabCounts((await runtime.getSnapshot()).agentTabs)).toEqual({ [owner]: 1, [beta]: 1 });
    await send({ type: "session.open", sessionId: owner });
    expect(await tabPaths(runtime)).toEqual({ 100: "/agent-tabs/100/page.md" });
  });

  it("deleting a chat closes its agent tabs, or with closeAgentTabs false shows and untags them", async () => {
    const kept = await createSessionWith(prompt("u1", "Kept tabs"));
    const closed = await createSessionWith(prompt("u2", "Closed tabs"));
    const tabs = [userTab(), agentTab(5), agentTab(6), agentTab(7), agentTab(8)];
    const { runtime, send, tags } = await setup(tabs, new Map([[5, tag(1, "agent", kept)], [6, tag(1, "search", kept)], [7, tag(1, "agent", closed)], [8, tag(1)]]));
    expect(tabCounts((await runtime.getSnapshot()).agentTabs)).toEqual({ [kept]: 2, [closed]: 1, [owner]: 1 });

    await send({ type: "session.delete", sessionId: kept, closeAgentTabs: false });
    expect(tabs.map((tab) => [tab.id, tab.hidden])).toEqual([[1, false], [5, false], [6, false], [7, true], [8, true]]);
    await vi.waitFor(() => expect([...tags.keys()]).toEqual([7, 8]));
    expect(await tabPaths(runtime)).toMatchObject({ 5: "/tabs/5/page.md", 6: "/tabs/6/page.md" });

    await send({ type: "session.delete", sessionId: closed, closeAgentTabs: true });
    expect(tabs.map((tab) => tab.id)).toEqual([1, 5, 6, 8]);
    expect(tabCounts((await runtime.getSnapshot()).agentTabs)).toEqual({ [owner]: 1 });
  });

  it("closes the agent tabs of chats removed by retention or Delete all history, and of chats that no longer exist", async () => {
    const DAY = 24 * 60 * 60_000;
    const old = await createSessionWith(prompt("u1", "Old"));
    const other = await createSessionWith(prompt("u2", "Other"));
    await setOpenSessionId(owner);
    await saveHistorySettings({ version: 1, retention: "7d" });
    const { clock } = manualClock(Date.now() + 30 * DAY);
    const tabs = [userTab(), agentTab(5), agentTab(6), agentTab(7), agentTab(8)];
    const tags = new Map<number, unknown>([[5, tag(clock.now(), "agent", old)], [6, tag(clock.now(), "agent", "deleted-elsewhere")], [7, tag(clock.now(), "agent", other)], [8, tag(clock.now())]]);
    await updateSession(other, { pinned: true });
    const { runtime } = await setup(tabs, tags, clock);
    expect(await getConversation(old)).toBeNull();
    // No sidebar shows the owner chat yet, so retention pruned it too.
    expect(await getConversation(owner)).toBeNull();
    expect(tabs.map((tab) => tab.id)).toEqual([1, 7]);

    await runtime.handleHistoryRequest({ v: 1, id: "all", type: "history.deleteAll" });
    expect(tabs.map((tab) => tab.id)).toEqual([1]);
    expect(tags.size).toBe(0);
  });

  it("hands back a hidden tab with a pre-session v1 tag instead of adopting it, and untags a visible one", async () => {
    const tabs = [userTab(), agentTab(5), { ...agentTab(6), hidden: false }, agentTab(7)];
    const { api, runtime, tags } = await setup(tabs, new Map<number, unknown>([[5, { v: 1, role: "agent", lastUsedAt: 1 }], [6, { v: 1, role: "search", lastUsedAt: 1 }], [7, tag(1)]]));
    expect(tabCounts((await runtime.getSnapshot()).agentTabs)).toEqual({ [owner]: 1 });
    expect(tabs.map((tab) => [tab.id, tab.hidden])).toEqual([[1, false], [5, false], [6, false], [7, true]]);
    expect([...tags.keys()]).toEqual([7]);
    expect(await tabPaths(runtime)).toMatchObject({ 5: "/tabs/5/page.md", 6: "/tabs/6/page.md", 7: "/agent-tabs/7/page.md" });
    expect(api.tabs.remove).not.toHaveBeenCalled();
  });

  it("keeps a legacy tag for the next startup when Firefox cannot show its tab", async () => {
    const tabs = [userTab(), agentTab(5)];
    const { api, factory, tags } = fakeTabsApi(tabs, new Map<number, unknown>([[5, { v: 1, role: "agent", lastUsedAt: 1 }]]));
    api.tabs.show.mockRejectedValueOnce(new Error("Cannot show"));
    const runtime = new BackgroundRuntime(new SidebarHub(), { provider: new FakeProvider(), tabControllerFactory: factory });
    await runtime.initialize();
    expect(tabCounts((await runtime.getSnapshot()).agentTabs)).toEqual({});
    expect([...tags.keys()]).toEqual([5]);
  });
});

describe("BackgroundRuntime: watching an agent tab", () => {
  type WindowTab = FakeTab & { windowId: number; index: number; active: boolean };
  beforeEach(openOwnerSession);

  /**
   * Tabs in windows, each with one active tab, where window 1 is focused.
   * Like Firefox, switching to a hidden tab shows it, and an active tab cannot be hidden.
   */
  async function setup(extra: WindowTab[] = [], extraTags: [number, unknown][] = [], clock?: RuntimeClock, approvalBadge?: ApprovalBadge) {
    const tabs: WindowTab[] = [
      { id: 1, url: "https://user.test/", title: "User", hidden: false, windowId: 1, index: 0, active: true },
      { id: 2, url: "https://other.test/", title: "Other", hidden: false, windowId: 1, index: 1, active: false },
      { id: 5, url: "https://agent-5.test/", title: "Agent five", hidden: true, windowId: 1, index: 2, active: false },
      { id: 6, url: "https://agent-6.test/", title: "Agent six", hidden: true, windowId: 1, index: 3, active: false },
      ...extra,
    ];
    const fake = fakeTabsApi(tabs, new Map<number, unknown>([[5, tag(clock?.now() ?? 1)], [6, tag(clock?.now() ?? 1)], ...extraTags]));
    const activate = (tabId: number) => {
      const tab = tabs.find((candidate) => candidate.id === tabId)!;
      for (const other of tabs) if (other.windowId === tab.windowId) other.active = other === tab;
      tab.hidden = false;
    };
    const api = Object.assign(fake.api.tabs, {
      query: vi.fn(async (query: { active?: boolean; lastFocusedWindow?: boolean } = {}) => tabs
        .filter((tab) => (query.active === undefined || tab.active === query.active) && (!query.lastFocusedWindow || tab.windowId === 1))
        .map((tab) => ({ ...tab }))),
      update: vi.fn(async (tabId: number, properties: { active?: true; url?: string }) => { if (properties.active) activate(tabId); }),
      // Firefox reports only the tabs it hid: not an active one, nor one already hidden.
      hide: vi.fn(async (tabId: number) => {
        const tab = tabs.find((candidate) => candidate.id === tabId)!;
        if (tab.active || tab.hidden) return [];
        tab.hidden = true;
        return [tabId];
      }),
      move: vi.fn(async (tabId: number, { windowId, index }: { windowId: number; index: number }) => {
        Object.assign(tabs.find((candidate) => candidate.id === tabId)!, { windowId, index });
      }),
    });
    await saveOpenAICredential("sk-test");
    const hub = new SidebarHub();
    const port = fakePort();
    await attachView(hub, port);
    const provider = new FakeProvider();
    const runtime = new BackgroundRuntime(hub, { provider, tabControllerFactory: fake.factory, clock, approvalBadge, windows: { getLastFocused: async () => ({ id: 1 }) } });
    hub.delegate = runtime;
    await runtime.initialize();
    const send = async (command: Record<string, unknown>) => runtime.handleCommand({ v: 1, id: crypto.randomUUID(), ...await inOpenChat(command) } as SidebarCommand);
    /** The user clicks a tab in the tab strip. */
    const switchTo = async (tabId: number) => { activate(tabId); await runtime.handleTabActivated(tabId); };
    const state = (id: number) => { const tab = tabs.find((candidate) => candidate.id === id)!; return { hidden: tab.hidden, active: tab.active }; };
    const watching = async () => (await runtime.getSnapshot()).agentTabs.watching;
    return { ...fake, api, tabs, hub, port, provider, runtime, send, switchTo, state, watching };
  }

  it("shows the chat's agent tab beside the active tab, switches to it, and hides it again once the user switches away", async () => {
    const { api, tags, port, send, switchTo, state, watching, runtime } = await setup();
    await send({ type: "tabs.watch", tabId: 5 });
    expect(api.move).toHaveBeenCalledWith(5, { windowId: 1, index: 1 });
    expect(state(5)).toEqual({ hidden: false, active: true });
    expect(await watching()).toBe(5);
    expect(port.received.filter((event) => event.type === "agent-tabs.changed").at(-1)?.payload).toMatchObject({ watching: 5 });

    // Switching to the watched tab itself, or a tab in another window, is not leaving it.
    await runtime.handleTabActivated(5);
    expect(state(5)).toEqual({ hidden: false, active: true });

    await switchTo(2);
    expect(state(5)).toEqual({ hidden: true, active: false });
    expect(await watching()).toBeNull();
    // bside keeps the tab.
    expect(tags.get(5)).toMatchObject({ v: 2, sessionId: owner });
    expect(await tabPaths(runtime)).toMatchObject({ 5: "/agent-tabs/5/page.md" });
  });

  it("leaves the watched tab on screen when a tab in another window is activated", async () => {
    const { switchTo, send, state, watching } = await setup([{ id: 9, url: "https://window-2.test/", title: "", hidden: false, windowId: 2, index: 0, active: false }]);
    await send({ type: "tabs.watch", tabId: 5 });
    await switchTo(9);
    expect(state(5)).toEqual({ hidden: false, active: true });
    expect(await watching()).toBe(5);
  });

  it("goes back to the tab watched from, and watching another tab hides the first", async () => {
    const { send, state, watching } = await setup();
    await send({ type: "tabs.watch", tabId: 5 });
    await send({ type: "tabs.watch", tabId: 6 });
    expect(state(5)).toEqual({ hidden: true, active: false });
    expect(state(6)).toEqual({ hidden: false, active: true });
    expect(await watching()).toBe(6);

    await send({ type: "tabs.unwatch" });
    expect(state(1)).toEqual({ hidden: false, active: true });
    expect(state(6)).toEqual({ hidden: true, active: false });
    expect(await watching()).toBeNull();
  });

  it("goes back to the nearest visible tab when the tab watched from was closed", async () => {
    const { send, state, tabs } = await setup();
    await send({ type: "tabs.watch", tabId: 5 });
    tabs.splice(tabs.findIndex((tab) => tab.id === 1), 1);
    await send({ type: "tabs.unwatch" });
    expect(state(2)).toEqual({ hidden: false, active: true });
    expect(state(5)).toEqual({ hidden: true, active: false });
  });

  it("refuses another chat's agent tab and an ordinary tab", async () => {
    const other = await createSessionWith(prompt("u1", "Other chat"));
    await setOpenSessionId(owner);
    const { api, send, watching } = await setup(
      [{ id: 7, url: "https://agent-7.test/", title: "", hidden: true, windowId: 1, index: 4, active: false }],
      [[7, tag(1, "agent", other)]],
    );
    await send({ type: "tabs.watch", tabId: 7 });
    await send({ type: "tabs.watch", tabId: 2 });
    expect(api.show).not.toHaveBeenCalled();
    expect(await watching()).toBeNull();
  });

  it("hands the user a watched tab Firefox cannot hide again", async () => {
    const { api, send, switchTo, tags, runtime, state } = await setup();
    await send({ type: "tabs.watch", tabId: 5 });
    api.hide.mockRejectedValueOnce(new Error("Pinned tabs cannot be hidden."));
    await switchTo(1);
    expect(state(5)).toEqual({ hidden: false, active: false });
    await vi.waitFor(() => expect(tags.has(5)).toBe(false));
    expect(await tabPaths(runtime)).toMatchObject({ 5: "/tabs/5/page.md" });
  });

  it("keeps a tab it could not show, still hidden and owned", async () => {
    const { api, send, tags, state, watching } = await setup();
    api.show.mockRejectedValueOnce(new Error("Cannot show"));
    await send({ type: "tabs.watch", tabId: 5 });
    expect(state(5)).toEqual({ hidden: true, active: false });
    expect(await watching()).toBeNull();
    expect(tags.get(5)).toMatchObject({ v: 2, sessionId: owner });
  });

  it("never idle-closes the tab being watched", async () => {
    const { clock, advance, sweep } = manualClock();
    const { send, switchTo, tabs } = await setup([], [], clock);
    await send({ type: "tabs.watch", tabId: 5 });
    advance(AGENT_TAB_IDLE_MS + 60_000);
    await sweep();
    expect(tabs.map((tab) => tab.id)).toEqual([1, 2, 5]);

    await switchTo(1);
    await sweep();
    expect(tabs.map((tab) => tab.id)).toEqual([1, 2]);
  });

  it("attaches the watched tab to a message under /agent-tabs, and never another chat's", async () => {
    const other = await createSessionWith(prompt("u1", "Other chat"));
    await setOpenSessionId(owner);
    const { api, send, provider, switchTo } = await setup(
      [{ id: 7, url: "https://agent-7.test/", title: "", hidden: true, windowId: 1, index: 4, active: false }],
      [[7, tag(1, "agent", other)]],
    );
    api.sendMessage.mockImplementation((async (tabId: number, message: unknown) => {
      const request = message as { id: string; type: string };
      const text = `Page of tab ${tabId}`;
      return { v: 1, id: request.id, ok: true, type: "page.snapshot", snapshot: {
        version: 2, tabId, documentId: `doc-${tabId}`, url: `https://agent-${tabId}.test/`, title: `Tab ${tabId}`, text, offset: 0, end: text.length, totalChars: text.length, selectionText: "",
      } };
    }) as never);
    scripted(provider, [[{ type: "text.delta", delta: "Seen." }, { type: "turn.completed", replayState: null }]]);
    await send({ type: "tabs.watch", tabId: 5 });
    await send({ type: "run.start", prompt: "What is this?" });
    expect(modelInput(provider)).toContain("The user is looking at tab /agent-tabs/5/page.md");

    // Another chat's agent tab, made active some other way, stays invisible to this chat's runs.
    await switchTo(7);
    scripted(provider, [[{ type: "text.delta", delta: "Nothing attached." }, { type: "turn.completed", replayState: null }]]);
    await send({ type: "run.start", prompt: "And now?" });
    expect(modelInput(provider)).not.toContain("Page of tab 7");
    expect(modelInput(provider)).not.toContain("/7/page.md");
  });

  /** Every page shield state sent to a content script, as [tabId, state]. */
  const shields = (api: { sendMessage: { mock: { calls: unknown[][] } } }) => api.sendMessage.mock.calls.flatMap(([tabId, message]) =>
    (message as { type: string }).type === "page.shield" ? [[tabId, (message as { shield: string }).shield]] : []);
  const contentSays = async (runtime: BackgroundRuntime, tabId: number, type: "shield.sync" | "shield.takeover" = "shield.sync") =>
    (await runtime.handleContentMessage(tabId, { v: 1, id: "content-1", type })).shield;

  it("shields the watched tab from the user's input and removes the shield once watching ends", async () => {
    const { api, send, switchTo, runtime } = await setup();
    await send({ type: "tabs.watch", tabId: 5 });
    expect(shields(api)).toEqual([[5, "idle"]]);
    // A content script that loads (or reloads after a navigation) asks for its own tab's state.
    expect(await contentSays(runtime, 5)).toBe("idle");
    expect(await contentSays(runtime, 6)).toBe("off");
    expect(await contentSays(runtime, 1)).toBe("off");

    await switchTo(2);
    expect(shields(api).at(-1)).toEqual([5, "off"]);
    expect(await contentSays(runtime, 5)).toBe("off");
  });

  it("says bside is working only on a watched tab whose own chat has a run", async () => {
    const other = (await createSession()).id;
    const { api, send, runtime, provider } = await setup(
      [{ id: 7, url: "https://agent-7.test/", title: "Agent seven", hidden: true, windowId: 1, index: 4, active: false }], [[7, tag(1, "agent", other)]]);
    const gate = Promise.withResolvers<void>();
    provider.script = () => ({ [Symbol.asyncIterator]: async function* () {
      await gate.promise;
      yield { type: "turn.completed", replayState: null } as ScriptedProviderEvent;
    } });
    const run = send({ type: "run.start", prompt: "Think" });
    await untilRequested(provider);
    await send({ type: "tabs.watch", tabId: 5 });
    expect(shields(api).at(-1)).toEqual([5, "working"]);
    // Another chat's watched tab is idle while this chat's run works.
    await send({ type: "session.open", sessionId: other });
    await send({ type: "tabs.watch", tabId: 7 });
    expect(shields(api).at(-1)).toEqual([7, "idle"]);
    expect(await contentSays(runtime, 7)).toBe("idle");
    expect(await contentSays(runtime, 7, "shield.takeover")).toBe("off");
    gate.resolve();
    await run;
    expect(await contentSays(runtime, 7)).toBe("off");
  });

  it("drops the shield for the rest of the watch when the user takes over, from the page or the sidebar", async () => {
    const { api, send, runtime } = await setup();
    await send({ type: "tabs.watch", tabId: 5 });
    // Only the watched tab's content script can take over; the tab is always the sender's own.
    expect(await contentSays(runtime, 6, "shield.takeover")).toBe("off");
    expect((await runtime.getSnapshot()).agentTabs.takenOver).toBe(false);
    expect(await contentSays(runtime, 5, "shield.takeover")).toBe("off");
    expect(shields(api).at(-1)).toEqual([5, "off"]);
    expect((await runtime.getSnapshot()).agentTabs).toMatchObject({ watching: 5, takenOver: true });
    expect(await contentSays(runtime, 5)).toBe("off");

    // A new watch starts shielded again.
    await send({ type: "tabs.watch", tabId: 6 });
    expect(shields(api).at(-1)).toEqual([6, "idle"]);
    expect((await runtime.getSnapshot()).agentTabs).toMatchObject({ watching: 6, takenOver: false });
    await send({ type: "tabs.takeOver", tabId: 6 });
    expect(shields(api).at(-1)).toEqual([6, "off"]);
    expect((await runtime.getSnapshot()).agentTabs.takenOver).toBe(true);
  });

  /** The run asks for help in `tab` first; then runs `program` if given, then answers. */
  function helpRun(provider: FakeProvider, tab: string, program?: string) {
    scripted(provider, [
      [{ type: "tool.call", call: { id: "help_1", name: "request_user_help", arguments: { tab, kind: "login", reason: "Sign in to Grocer." } } }, { type: "turn.completed", replayState: null }],
      ...(program ? [[{ type: "tool.call", call: { id: "program", name: "browser_program", arguments: { source: program } } }, { type: "turn.completed", replayState: null }] as ScriptedProviderEvent[]] : []),
      [{ type: "text.delta", delta: "Ordered." }, { type: "turn.completed", replayState: null }],
    ]);
  }

  function helpBadge() {
    const texts: string[] = [];
    return { texts, badge: new ApprovalBadge({ setBadgeText: async ({ text }) => { texts.push(text); }, setBadgeBackgroundColor: async () => {} }) };
  }

  it("pauses the run on a help request: badge, card state, the help tab unshielded while watched, and a digest entry", async () => {
    const { badge, texts } = helpBadge();
    const { api, send, runtime, provider, port } = await setup([], [], undefined, badge);
    helpRun(provider, "/agent-tabs/5/page.md");
    const run = send({ type: "run.start", prompt: "Order my groceries" });
    await vi.waitFor(async () => expect((await runtime.getSnapshot()).runs[0]?.status).toBe("awaiting-help"));
    const snapshot = await runtime.getSnapshot();
    expect(snapshot.runs[0]?.pendingHelp).toMatchObject({ tabId: 5, kind: "login", reason: "Sign in to Grocer.", call: { id: "help_1" } });
    expect(port.received.some((event) => event.type === "help.requested")).toBe(true);
    expect(badge.pending).toBe(true);
    expect(texts.at(-1)).toBe("!");
    expect((await getRunCheckpoint(snapshot.runs[0]!.runId))?.status).toBe("awaiting-help");

    // Another watched tab of the run says bside is working; Show tab watches the help tab with no shield.
    await send({ type: "tabs.watch", tabId: 6 });
    expect(shields(api).at(-1)).toEqual([6, "working"]);
    await send({ type: "tabs.watch", tabId: 5 });
    expect(shields(api).at(-1)).toEqual([5, "off"]);
    expect(await contentSays(runtime, 5)).toBe("off");

    await send({ type: "help.resolve", runId: snapshot.runs[0]!.runId, callId: "help_1", outcome: "done", note: "" });
    await run;
    expect(modelInput(provider)).toContain("done helping in /agent-tabs/5/page.md");
    expect((await runtime.getSnapshot()).runs).toEqual([]);
    expect(badge.pending).toBe(false);
    expect(texts.at(-1)).toBe("");
    // Still watched once the run ends: shielded again, and idle.
    await vi.waitFor(() => expect(shields(api).at(-1)).toEqual([5, "idle"]));
    const digest = (await openConversation()).items.findLast((item) => item.kind === "run-digest");
    expect(digest).toMatchObject({ digest: { entries: [{ type: "help", kind: "login", reason: "Sign in to Grocer.", outcome: "done" }] } });
  });

  it("keeps a help request open when the user switches away from its tab, and clears it on cancel", async () => {
    const { badge } = helpBadge();
    const { send, runtime, provider, switchTo } = await setup([], [], undefined, badge);
    helpRun(provider, "/agent-tabs/5/page.md");
    const run = send({ type: "run.start", prompt: "Order my groceries" });
    await vi.waitFor(async () => expect((await runtime.getSnapshot()).runs[0]?.status).toBe("awaiting-help"));
    await send({ type: "tabs.watch", tabId: 5 });
    await switchTo(1);
    const snapshot = await runtime.getSnapshot();
    expect(snapshot.agentTabs.watching).toBeNull();
    expect(snapshot.runs[0]?.pendingHelp?.tabId).toBe(5);

    await send({ type: "run.cancel", runId: snapshot.runs[0]!.runId });
    await run;
    expect((await runtime.getSnapshot()).runs).toEqual([]);
    expect(badge.pending).toBe(false);
  });

  it("keeps ! on while two overlapping runs wait, routing the toolbar to the longest-waiting one until both resolve", async () => {
    const { badge, texts } = helpBadge();
    const { send, runtime, provider, hub } = await setup([], [], undefined, badge);
    // Window 1's sidebar, where the toolbar click opens chats.
    const sidebar = await attachView(hub, fakePort(), 1, false);
    const shown = () => hub.viewOf(sidebar)!.sessionId;
    // Rounds in request order: A asks for help, B asks for confirmation, then A and B answer.
    scripted(provider, [
      [{ type: "tool.call", call: { id: "help_1", name: "request_user_help", arguments: { tab: "/agent-tabs/5/page.md", kind: "login", reason: "Sign in to Grocer." } } }, { type: "turn.completed", replayState: null }],
      [{ type: "tool.call", call: { id: "confirm", name: "request_action_confirmation", arguments: { title: "Send", message: "Send it?", artifact: "Draft" } } }, { type: "turn.completed", replayState: null }],
      [{ type: "text.delta", delta: "A done." }, { type: "turn.completed", replayState: null }],
      [{ type: "text.delta", delta: "B done." }, { type: "turn.completed", replayState: null }],
    ]);
    const runIn = async (sessionId: string) => (await runtime.getSnapshot()).runs.find((run) => run.conversationId === sessionId);
    const runA = send({ type: "run.start", prompt: "Order my groceries" });
    await vi.waitFor(async () => expect((await runIn(owner))?.status).toBe("awaiting-help"));
    const a = (await runIn(owner))!.runId;
    await send({ type: "session.create" });
    const other = (await getOpenSessionId())!;
    expect(other).not.toBe(owner);
    const runB = send({ type: "run.start", prompt: "Send the draft" });
    await vi.waitFor(async () => expect((await runIn(other))?.status).toBe("awaiting-approval"));
    const b = (await runIn(other))!.runId;
    expect(badge.waitingRuns()).toEqual([a, b]);
    expect(texts.at(-1)).toBe("!");

    // The toolbar opens the chat that has waited longest: A's, though B's chat is on screen.
    await runtime.openAttentionSession();
    expect(shown()).toBe(owner);

    // Resolving A leaves B waiting: ! stays, and the toolbar now routes to B.
    await send({ type: "help.resolve", runId: a, callId: "help_1", outcome: "done", note: "" });
    await runA;
    expect(await runIn(owner)).toBeUndefined();
    expect(badge.waitingRuns()).toEqual([b]);
    expect(badge.pending).toBe(true);
    expect(texts.at(-1)).toBe("!");
    await runtime.openAttentionSession();
    expect(shown()).toBe(other);

    // Resolving B as well clears it.
    await send({ type: "action.approve", runId: b, callId: "confirm" });
    await runB;
    expect(badge.waitingRuns()).toEqual([]);
    expect(badge.pending).toBe(false);
    expect(texts.at(-1)).toBe("");
    expect((await runtime.getSnapshot()).runs).toEqual([]);
    expect((await getConversation(owner))!.items.findLast((item) => item.kind === "message")).toMatchObject({ role: "assistant", text: "A done." });
    expect((await getConversation(other))!.items.findLast((item) => item.kind === "message")).toMatchObject({ role: "assistant", text: "B done." });
  });

  it("ignores a help answer for another call or run, and passes on the user's note", async () => {
    const { send, runtime, provider } = await setup();
    helpRun(provider, "5");
    const run = send({ type: "run.start", prompt: "Order my groceries" });
    await vi.waitFor(async () => expect((await runtime.getSnapshot()).runs[0]?.status).toBe("awaiting-help"));
    const runId = (await runtime.getSnapshot()).runs[0]!.runId;
    await send({ type: "help.resolve", runId, callId: "other", outcome: "done", note: "" });
    await send({ type: "help.resolve", runId: "other-run", callId: "help_1", outcome: "done", note: "" });
    await tick();
    expect((await runtime.getSnapshot()).runs[0]?.status).toBe("awaiting-help");
    await send({ type: "help.resolve", runId, callId: "help_1", outcome: "unable", note: "No account." });
    await run;
    expect(modelInput(provider)).toContain("could not help");
    expect(modelInput(provider)).toContain("No account.");
  });

  it("tells the run's next program that the user took over one of its tabs", async () => {
    const { send, runtime, provider } = await setup();
    helpRun(provider, "/agent-tabs/5/page.md", "return 1;");
    const run = send({ type: "run.start", prompt: "Order my groceries" });
    await vi.waitFor(async () => expect((await runtime.getSnapshot()).runs[0]?.status).toBe("awaiting-help"));
    await send({ type: "tabs.watch", tabId: 6 });
    expect(await contentSays(runtime, 6, "shield.takeover")).toBe("off");
    await send({ type: "help.resolve", runId: (await runtime.getSnapshot()).runs[0]!.runId, callId: "help_1", outcome: "done", note: "" });
    await run;
    expect(modelInput(provider)).toContain("the user took over /agent-tabs/6/page.md");
  });

  it("publishes each agent tab's title, site, and data-URL icon, never a remote icon", async () => {
    const { tabs, runtime } = await setup();
    Object.assign(tabs.find((tab) => tab.id === 5)!, { favIconUrl: "data:image/png;base64,AAAA" });
    Object.assign(tabs.find((tab) => tab.id === 6)!, { favIconUrl: "https://agent-6.test/favicon.ico", title: "Renamed" });
    runtime.handleTabUpdated(6, { title: "Renamed" });
    await vi.waitFor(async () => expect((await runtime.getSnapshot()).agentTabs.bySession[owner]).toEqual([
      { id: 5, role: "agent", title: "Agent five", url: "https://agent-5.test/", favIconUrl: "data:image/png;base64,AAAA", lastUsedAt: 1 },
      { id: 6, role: "agent", title: "Renamed", url: "https://agent-6.test/", favIconUrl: null, lastUsedAt: 1 },
    ]));
  });
});

describe("BackgroundRuntime: sessions", () => {
  /** Answers each round with `text`; a round scripted as `null` streams "Working" and then waits for cancellation. */
  function scripted(provider: FakeProvider, rounds: Array<string | null | Error>): void {
    let round = 0;
    provider.script = (signal) => {
      const next = round < rounds.length ? rounds[round++] : "Extra.";
      return { [Symbol.asyncIterator]: async function* () {
        if (next instanceof Error) throw next;
        yield { type: "text.delta", delta: next ?? "Working" } as ScriptedProviderEvent;
        if (next !== null) {
          yield { type: "turn.completed", replayState: null } as ScriptedProviderEvent;
          return;
        }
        const { promise, reject } = Promise.withResolvers<never>();
        signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        await promise;
      } };
    };
  }

  /** `initialize`: start the runtime (as the background does before any sidebar connects) before the sidebar attaches. */
  async function setup(rounds: Array<string | null | Error> = [], { initialize = false } = {}) {
    await saveOpenAICredential("sk-test");
    const hub = new SidebarHub();
    const provider = new FakeProvider();
    scripted(provider, rounds);
    const runtime = new BackgroundRuntime(hub, { provider, tabControllerFactory: unsupportedPageTabControllerFactory });
    hub.delegate = runtime;
    if (initialize) await runtime.initialize();
    const port = fakePort();
    await attachView(hub, port);
    const send = async (command: Record<string, unknown>): Promise<unknown> => runtime.handleCommand({ v: 1, id: crypto.randomUUID(), ...await inOpenChat(command) } as SidebarCommand);
    const snapshot = () => runtime.getSnapshot();
    /** Notices are one-shot, so read the one the command's own snapshot broadcast carried. */
    const notice = () => port.received.findLast((event) => event.type === "state.snapshot")?.payload.notice;
    return { runtime, provider, port, send, snapshot, notice };
  }

  const texts = (conversation: { items: ConversationItem[] }) => conversation.items.flatMap((item) => item.kind === "message" ? [item.text] : []);

  it("New chat opens an empty session, reuses one that is already empty, and keeps the previous chat", async () => {
    const { send, snapshot } = await setup(["First answer."]);
    const empty = (await snapshot()).conversation.id;
    await send({ type: "session.create" });
    expect((await snapshot()).conversation.id).toBe(empty);

    await send({ type: "run.start", prompt: "First question" });
    await send({ type: "session.create" });
    const fresh = (await snapshot()).conversation;
    expect(fresh.id).not.toBe(empty);
    expect(fresh.items).toEqual([]);
    // History never lists the untouched new chat, though the sidebar shows it.
    const { sessions } = await send({ type: "session.list" }) as { sessions: ConversationSummary[] };
    expect(sessions.map((session) => [session.id, session.title, session.itemCount])).toEqual([
      [empty, "First question", 2],
    ]);
    expect(sessions[0]?.lastModelId).toBe(DEFAULT_MODEL_ID);
    expect((await listSessions()).map((session) => session.id)).toContain(fresh.id);
  });

  it("New chat leaves the previous chat's run diagnostics in its export and starts without them", async () => {
    const { runtime, send } = await setup(["Noted."]);
    await send({ type: "run.start", prompt: "Remember this" });
    const previous = (await getOpenSessionId())!;
    await send({ type: "session.create" });
    expect((await send({ type: "context.export", sessionId: (await getOpenSessionId())! }) as { markdown: string }).markdown).toContain("No run recorded");
    expect((await send({ type: "context.export", sessionId: previous }) as { markdown: string }).markdown).toContain('"providerResponses"');
    const reportOf = async (sessionId: string) => {
      const response = await runtime.handleProblemReportRequest({ v: 1, id: "report", type: "problemReport.export", sessionId });
      return response.ok && response.type === "problemReport.export" ? JSON.parse(response.json) : null;
    };
    expect((await reportOf(previous)).latestRun.providerResponses).toBe(1);
    expect((await reportOf((await getOpenSessionId())!)).latestRun).toBeNull();
    expect(await reportOf("missing")).toBeNull();
  });

  it("opens another session, deleting the empty one it leaves, and reopens the last session after a restart", async () => {
    const { send, snapshot } = await setup(["Answer A."]);
    await send({ type: "run.start", prompt: "Question A" });
    const a = (await snapshot()).conversation.id;
    await send({ type: "session.create" });
    const empty = (await snapshot()).conversation.id;
    await send({ type: "session.open", sessionId: a });
    expect(texts((await snapshot()).conversation)).toEqual(["Question A", "Answer A."]);
    expect((await listSessionIds())).toEqual([a]);
    expect(await getConversation(empty)).toBeNull();

    const restarted = new BackgroundRuntime(new SidebarHub(), { provider: new FakeProvider(), tabControllerFactory: unsupportedPageTabControllerFactory });
    await restarted.initialize();
    await restarted.initialize();
    expect((await restarted.getSnapshot()).conversation.id).toBe(a);
  });

  it("keeps an empty chat the user renamed or pinned when leaving it", async () => {
    const { send, snapshot } = await setup(["A."]);
    await send({ type: "run.start", prompt: "Question" });
    const asked = (await snapshot()).conversation.id;
    await send({ type: "session.create" });
    const named = (await snapshot()).conversation.id;
    await send({ type: "session.rename", sessionId: named, title: "Later" });
    await send({ type: "session.create" });
    expect((await snapshot()).conversation.id).not.toBe(named);
    await send({ type: "session.open", sessionId: asked });
    expect((await listSessionIds()).sort()).toEqual([asked, named].sort());
  });

  it("refuses to open an unknown session", async () => {
    const { send, snapshot, notice } = await setup();
    const open = (await snapshot()).conversation.id;
    await send({ type: "session.open", sessionId: "missing" });
    expect(notice()).toContain("no longer exists");
    expect((await snapshot()).conversation.id).toBe(open);
  });

  it("lets another session be viewed while the run keeps writing to its own session", async () => {
    const { send, snapshot, port } = await setup(["Older answer.", null, "Meanwhile answer."]);
    await send({ type: "run.start", prompt: "Older chat" });
    const older = (await snapshot()).conversation.id;
    await send({ type: "session.create" });
    const running = (await snapshot()).conversation.id;
    const run = send({ type: "run.start", prompt: "Long task" });
    await tick();

    await send({ type: "session.open", sessionId: older });
    const viewing = await snapshot();
    expect(viewing.conversation.id).toBe(older);
    expect(viewing.runs[0]).toMatchObject({ conversationId: running, partialAssistantText: "Working" });
    expect(port.received.filter((event) => event.type === "run.started").at(-1)?.conversationId).toBe(running);
    expect(port.received.filter((event) => event.type === "state.snapshot").at(-1)?.conversationId).toBe(older);

    // The chat on screen has no run of its own, so it starts one beside the other chat's.
    await send({ type: "run.start", prompt: "Meanwhile" });
    expect(texts((await snapshot()).conversation)).toEqual(["Older chat", "Older answer.", "Meanwhile", "Meanwhile answer."]);
    expect((await snapshot()).runs.map((other) => other.conversationId)).toEqual([running]);

    await send({ type: "run.cancel", runId: viewing.runs[0]!.runId });
    await run;
    expect(texts((await getConversation(running))!)).toEqual(["Long task", expect.stringContaining("Stopped")]);
    expect(texts((await snapshot()).conversation)).toEqual(["Older chat", "Older answer.", "Meanwhile", "Meanwhile answer."]);
  });

  it("refuses to delete the active run's session, and deleting the open session opens the most recent one", async () => {
    const { send, snapshot, notice } = await setup(["One.", "Two.", null]);
    await send({ type: "run.start", prompt: "First" });
    const first = (await snapshot()).conversation.id;
    await send({ type: "session.create" });
    await send({ type: "run.start", prompt: "Second" });
    const second = (await snapshot()).conversation.id;
    await send({ type: "session.create" });
    const third = (await snapshot()).conversation.id;
    const run = send({ type: "run.start", prompt: "Third" });
    await tick();

    await send({ type: "session.delete", sessionId: third });
    expect(notice()).toContain("Stop the run");
    expect(await getConversation(third)).not.toBeNull();
    await send({ type: "run.cancel", runId: (await snapshot()).runs[0]!.runId });
    await run;

    await send({ type: "session.delete", sessionId: third });
    expect((await snapshot()).conversation.id).toBe(second);
    await send({ type: "session.delete", sessionId: first });
    expect((await snapshot()).conversation.id).toBe(second);
    await send({ type: "session.delete", sessionId: second });
    const fresh = (await snapshot()).conversation;
    expect([first, second, third]).not.toContain(fresh.id);
    expect(fresh.items).toEqual([]);
    expect(await listSessionIds()).toEqual([fresh.id]);
  });

  it("renames and pins through the background, and answers session.list only to the requesting sidebar", async () => {
    const { send, snapshot, port, notice } = await setup(["A.", "B."]);
    await send({ type: "run.start", prompt: "Alpha" });
    const alpha = (await snapshot()).conversation.id;
    await send({ type: "session.create" });
    await send({ type: "run.start", prompt: "Beta" });

    await send({ type: "session.rename", sessionId: alpha, title: "  Trip   plans " });
    await send({ type: "session.pin", sessionId: alpha, pinned: true });
    await send({ type: "session.rename", sessionId: alpha, title: "   " });
    expect(notice()).toContain("1 to 120 characters");

    const before = port.received.length;
    await port.send({ v: 1, id: "list", type: "session.list" });
    const listed = port.received.filter((event) => event.type === "session.listed").at(-1);
    expect(listed?.type === "session.listed" && listed.payload.sessions.map((session) => [session.title, session.titleSource, session.pinned])).toEqual([
      ["Trip plans", "user", true], ["Beta", "prompt", false],
    ]);
    expect(port.received.slice(before).map((event) => event.type)).toEqual(["session.listed"]);
  });

  it("offers retry only in the session whose turn failed", async () => {
    const { send, snapshot, provider } = await setup([new ProviderStreamError("Rate limited.", "RATE_LIMIT"), "Recovered."]);
    await send({ type: "run.start", prompt: "Flaky" });
    const failed = (await snapshot()).conversation.id;
    await send({ type: "session.create" });
    await send({ type: "run.retry" });
    expect(provider.requests).toHaveLength(1);

    await send({ type: "session.open", sessionId: failed });
    await send({ type: "run.retry" });
    expect(provider.requests).toHaveLength(2);
    expect(texts((await snapshot()).conversation)).toEqual(["Flaky", "Recovered."]);
  });

  it("keeps a failed turn retryable while a run in another chat starts and ends", async () => {
    const { send, snapshot, provider } = await setup([new ProviderStreamError("Rate limited.", "RATE_LIMIT"), "Other answer.", "Recovered."]);
    await send({ type: "run.start", prompt: "Flaky" });
    const failed = (await snapshot()).conversation.id;
    await send({ type: "session.create" });
    await send({ type: "run.start", prompt: "Something else" });
    expect(provider.requests).toHaveLength(2);

    await send({ type: "session.open", sessionId: failed });
    await send({ type: "run.retry" });
    expect(provider.requests).toHaveLength(3);
    expect(texts((await snapshot()).conversation)).toEqual(["Flaky", "Recovered."]);
  });

  it("keeps run diagnostics for the eight chats that ran most recently", async () => {
    const { send, snapshot } = await setup();
    const exported = async (sessionId: string) => (await send({ type: "context.export", sessionId }) as { markdown: string }).markdown;
    const sessions: string[] = [];
    for (let index = 0; index < 9; index += 1) {
      await send({ type: "session.create" });
      await send({ type: "run.start", prompt: `Chat ${index}` });
      sessions.push((await snapshot()).conversation.id);
    }
    expect(await exported(sessions[0]!)).toContain("No run recorded for this chat");
    for (const id of sessions.slice(1)) expect(await exported(id)).toContain('"providerResponses"');
  });

  it("recovers an interrupted run into its own session, not the open one", async () => {
    const interrupted = await createSessionWith(prompt("u1", "Interrupted task"));
    const open = await createSessionWith(prompt("u2", "Other chat"));
    await setOpenSessionId(open);
    await saveRunCheckpoint({ version: 3, runId: "r9", sessionId: interrupted, status: "running", partialAssistantText: "Half", usage: null, lastSeq: 1, updatedAt: 1 });
    const { runtime, send, snapshot, provider } = await setup(["After restart."]);
    await runtime.initialize();

    expect((await snapshot()).conversation.id).toBe(open);
    expect((await getConversation(interrupted))?.items.at(-1)).toMatchObject({ id: "interrupted-r9", text: expect.stringContaining("Half") });
    expect((await getConversation(open))?.items).toHaveLength(1);
    await send({ type: "run.retry" });
    expect(provider.requests).toHaveLength(0);
    await send({ type: "session.open", sessionId: interrupted });
    await send({ type: "run.retry" });
    expect((await getConversation(interrupted))?.items.at(-1)).toMatchObject({ role: "assistant", text: "After restart." });
  });

  it("migrates the pre-sessions conversation at startup and keeps its prompt-cache key", async () => {
    await browser.storage.local.set({ conversation: { version: 1, id: "default", items: [prompt("u1", "Legacy question")], updatedAt: 5 } });
    const { port, send, snapshot, provider } = await setup(["Continued."], { initialize: true });
    expect((await snapshot()).conversation).toMatchObject({ id: "default", title: "Legacy question" });
    await port.send({ v: 1, id: "subscribe", type: "state.subscribe", lastSeq: null });
    expect(port.received.findLast((event) => event.type === "state.snapshot")?.conversationId).toBe("default");
    await send({ type: "run.start", prompt: "Follow-up" });
    expect(provider.requests[0]?.sessionId).toBe("default");
    expect((await browser.storage.local.get("conversation")).conversation).toBeUndefined();
  });
});

describe("BackgroundRuntime: history drawer support", () => {
  const DAY = 24 * 60 * 60_000;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.UTC(2026, 0, 1));
  });
  afterEach(() => vi.useRealTimers());

  /** A clock on the (faked) system time; `sweep()` fires the runtime's periodic timer. */
  function systemClock() {
    let timer: (() => void) | null = null;
    const clock: RuntimeClock = { now: () => Date.now(), setInterval: (callback) => { timer = callback; return 1; } };
    return { clock, async sweep() { timer!(); await tick(); } };
  }

  async function setup(provider: FakeProvider = new FakeProvider()) {
    await saveOpenAICredential("sk-test");
    const { clock, sweep } = systemClock();
    const hub = new SidebarHub();
    const runtime = new BackgroundRuntime(hub, { provider, tabControllerFactory: unsupportedPageTabControllerFactory, clock });
    hub.delegate = runtime;
    const port = fakePort();
    await attachView(hub, port);
    // From the sidebar; a run command names the chat its view shows.
    const send = async (command: Record<string, unknown>) => runtime.handleCommand({ v: 1, id: crypto.randomUUID(), ...inView(hub, port, command) } as SidebarCommand, port);
    const history = (request: Record<string, unknown>) => runtime.handleHistoryRequest({ v: 1, id: crypto.randomUUID(), ...request } as never);
    const listed = () => port.received.flatMap((event) => event.type === "session.listed" ? [event.payload.sessions] : []);
    /** The sidebar's own snapshot: the chat its view shows. */
    const snapshot = () => runtime.getSnapshot(hub.viewOf(port));
    return { hub, runtime, port, send, history, listed, sweep, snapshot };
  }

  it("prunes unpinned chats past retention at startup, keeping pinned, open, and recent ones", async () => {
    const old = await createSessionWith(prompt("u1", "Old"));
    const pinned = await createSessionWith(prompt("u2", "Pinned"));
    await updateSession(pinned, { pinned: true });
    const open = await createSessionWith(prompt("u3", "Open"));
    await setOpenSessionId(open);
    vi.setSystemTime(Date.now() + 20 * DAY);
    const recent = await createSessionWith(prompt("u4", "Recent"));
    await saveHistorySettings({ version: 1, retention: "7d" });

    const { runtime } = await setup();
    await runtime.initialize();
    expect((await listSessionIds()).sort()).toEqual([pinned, open, recent].sort());
    expect(Object.keys(await browser.storage.local.get(null)).filter((key) => key.includes(old))).toEqual([]);
  });

  it("keeps everything by default, and applies a shorter retention from the options page at once, sparing the active run's chat", async () => {
    const { provider, release } = blockingProvider();
    const { runtime, send, history, listed, snapshot } = await setup(provider);
    await runtime.initialize();
    const old = await createSessionWith(prompt("u1", "Old"));
    const running = (await snapshot()).conversation.id;
    const run = send({ type: "run.start", prompt: "Long task" });
    await untilRequested(provider);
    await send({ type: "session.create" });
    const open = (await snapshot()).conversation.id;
    vi.setSystemTime(Date.now() + 40 * DAY);

    expect(await history({ type: "history.retention.save", retention: "forever" })).toMatchObject({ ok: true, sessionCount: 3, notice: null });
    const saved = await history({ type: "history.retention.save", retention: "30d" });
    expect(saved).toMatchObject({ ok: true, settings: { version: 1, retention: "30d" }, sessionCount: 2, notice: expect.stringContaining("Deleted 1 chat") });
    expect(await getConversation(old)).toBeNull();
    // The untouched new chat the sidebar shows is kept, but never listed.
    expect(listed().at(-1)?.map((session) => session.id)).toEqual([running]);
    expect(await getConversation(open)).not.toBeNull();
    release();
    await run;
  });

  it("re-applies retention on the first sweep an hour after the last pass", async () => {
    const { runtime, send, sweep, snapshot } = await setup();
    await runtime.initialize();
    await saveHistorySettings({ version: 1, retention: "7d" });
    const stale = (await snapshot()).conversation.id;
    await send({ type: "session.rename", sessionId: stale, title: "Kept until left" });
    await send({ type: "session.create" });
    vi.setSystemTime(Date.now() + 30 * 60_000);
    await sweep();
    expect(await getConversation(stale)).not.toBeNull();
    vi.setSystemTime(Date.now() + 8 * DAY);
    await sweep();
    expect(await getConversation(stale)).toBeNull();
    expect(await listSessionIds()).toEqual([(await snapshot()).conversation.id]);
  });

  it("deletes all history except the active run's chat and opens a fresh empty chat", async () => {
    const { provider, release } = blockingProvider();
    const { runtime, send, history, listed, port, hub, snapshot } = await setup(provider);
    await runtime.initialize();
    const pinned = await createSessionWith(prompt("u1", "Pinned"));
    await updateSession(pinned, { pinned: true });
    const running = (await snapshot()).conversation.id;
    const run = send({ type: "run.start", prompt: "Long task" });
    await untilRequested(provider);
    await send({ type: "session.create" });
    const viewing = (await snapshot()).conversation.id;

    const response = await history({ type: "history.deleteAll" });
    expect(response).toMatchObject({ ok: true, sessionCount: 2, notice: expect.stringContaining("active run was kept") });
    const fresh = port.received.findLast((event) => event.type === "state.snapshot")!;
    expect(fresh.type === "state.snapshot" && fresh.payload.conversation).toMatchObject({ items: [] });
    expect([pinned, viewing, running]).not.toContain(fresh.conversationId);
    // The sidebar shows the fresh chat, which history lists once it has a message.
    expect(listed().at(-1)?.map((session) => session.id)).toEqual([running]);
    expect(hub.viewOf(port)!.sessionId).toBe(fresh.conversationId);
    release();
    await run;
    expect((await getConversation(running))?.items[0]).toMatchObject({ role: "user", text: "Long task" });

    expect(await history({ type: "history.deleteAll" })).toMatchObject({ ok: true, sessionCount: 1, notice: "Deleted 2 chats." });
  });

  it("exports any chat by id, each with its own latest run's diagnostics", async () => {
    const provider = new FakeProvider();
    provider.script = [{ type: "text.delta", delta: "Answer." }, { type: "turn.completed", replayState: null }];
    const { send, port, snapshot } = await setup(provider);
    await send({ type: "run.start", prompt: "Alpha question" });
    const alpha = (await snapshot()).conversation.id;
    await send({ type: "session.create" });
    await send({ type: "run.start", prompt: "Beta question" });
    const beta = (await snapshot()).conversation.id;
    await send({ type: "session.open", sessionId: alpha });

    const exportOf = async (sessionId: string) => (await send({ type: "context.export", sessionId }) as { markdown: string } | undefined)?.markdown;
    const alphaExport = await exportOf(alpha);
    expect(alphaExport).toContain("Alpha question");
    expect(alphaExport).not.toContain("Beta question");
    // Beta's later run leaves alpha's diagnostics in place, and neither shows the other's model input.
    expect(alphaExport).toContain('"providerResponses": 1');
    expect(alphaExport?.split("## Conversation log")[0]).toContain("Alpha question");
    expect(alphaExport?.split("## Conversation log")[0]).not.toContain("Beta question");
    const betaExport = await exportOf(beta);
    expect(betaExport).toContain("Beta question");
    expect(betaExport).toContain('"providerResponses": 1');
    expect(betaExport).not.toContain("Alpha question");
    expect(betaExport).not.toContain("sk-test");

    expect(await exportOf("missing")).toBeUndefined();
    expect(port.received.findLast((event) => event.type === "state.snapshot")?.payload).toMatchObject({ notice: expect.stringContaining("no longer exists") });
  });

  it("pushes the session list to every sidebar when a run titles a chat, when it ends, and on session commands", async () => {
    const provider = new FakeProvider();
    provider.script = [{ type: "text.delta", delta: "Answer." }, { type: "turn.completed", replayState: null }];
    const { hub, send, listed, port, snapshot } = await setup(provider);
    const other = fakePort();
    await attachView(hub, other, 2, false);
    await send({ type: "run.start", prompt: "Plan a @Trip (tab 4, /tabs/4/page.md, https://example.com/) today" });
    const id = (await snapshot()).conversation.id;
    const lists = listed();
    expect(lists[0]).toEqual([expect.objectContaining({ id, title: "Plan a @Trip today", itemCount: 1 })]);
    expect(lists.at(-1)).toEqual([expect.objectContaining({ id, itemCount: 2 })]);
    const runEvents = port.received.map((event) => event.type);
    expect(runEvents.indexOf("session.listed")).toBeGreaterThan(runEvents.indexOf("run.started"));

    await send({ type: "session.rename", sessionId: id, title: "Trip" });
    expect(listed().at(-1)).toEqual([expect.objectContaining({ id, title: "Trip", titleSource: "user" })]);
    expect(other.received.filter((event) => event.type === "session.listed")).toHaveLength(listed().length);
  });
});

const prompt = (id: string, text: string): ConversationItem => ({ id, kind: "message", role: "user", text, context: null, at: 1 });

async function createSessionWith(...items: ConversationItem[]): Promise<string> {
  const { id } = await createSession();
  for (const item of items) await appendConversationItem(id, item);
  return id;
}

async function listSessionIds(): Promise<string[]> {
  return (await listSessions()).map((session) => session.id);
}

describe("BackgroundRuntime: run digests and context continuity", () => {
  const programCall = (id: string, source = "return 1;"): ScriptedProviderEvent => ({ type: "tool.call", call: { id, name: "browser_program", arguments: { source } } });
  const done: ScriptedProviderEvent = { type: "turn.completed", replayState: null };

  async function setup(rounds: Array<ScriptedProviderEvent[] | Error | "hang" | "loop">, tabControllerFactory = unsupportedPageTabControllerFactory) {
    const hub = new SidebarHub();
    const provider = new FakeProvider();
    let round = 0;
    provider.script = (signal) => {
      const next = rounds[Math.min(round++, rounds.length - 1)]!;
      return { [Symbol.asyncIterator]: async function* () {
        if (next instanceof Error) throw next;
        if (next === "loop") { yield programCall(`loop-${round}`); yield done; return; }
        if (next === "hang") {
          const { promise, reject } = Promise.withResolvers<never>();
          signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
          await promise;
        }
        yield* next as ScriptedProviderEvent[];
      } };
    };
    const runtime = new BackgroundRuntime(hub, { provider, tabControllerFactory });
    hub.delegate = runtime;
    const port = fakePort();
    await attachView(hub, port);
    return { runtime, provider, port };
  }
  const digests = async () => (await openConversation()).items.flatMap((item) => item.kind === "run-digest" ? [item.digest] : []);

  it("persists a digest after a completed run's answer and replays it as a note on the next run", async () => {
    await saveOpenAICredential("sk-test");
    const { runtime, provider } = await setup([
      [programCall("read", 'return fs.read("/tabs/1/page.md");'), done],
      [{ type: "text.delta", delta: "It moved to Friday." }, done],
      [{ type: "text.delta", delta: "Friday." }, done],
    ], supportedPageTabControllerFactory);
    await runtime.handleCommand({ v: 1, id: "1", type: "run.start", sessionId: await fallbackId(), prompt: "When is the launch?" });
    const items = (await openConversation()).items;
    expect(items.map((item) => item.kind)).toEqual(["message", "tool-call", "tool-result", "message", "run-digest"]);
    expect(await digests()).toEqual([{ version: 1, status: "completed", error: null, omittedEntries: 0, entries: [
      { type: "program", source: 'return fs.read("/tabs/1/page.md");', ok: true, code: null, urls: ["http://127.0.0.1:4173/agent-page.html"], excerpt: expect.stringContaining("Orchid launch moved to Friday.") },
    ] }]);

    await runtime.handleCommand({ v: 1, id: "2", type: "run.start", sessionId: await fallbackId(), prompt: "Which day again?" });
    const messages = provider.requests[2]!.context.messages;
    expect(messages.map((message) => message.role)).toEqual(["user", "assistant", "user", "user"]);
    expect(messages[2]!.content).toEqual(expect.stringContaining("Orchid launch moved to Friday."));
    expect(messages[2]!.content).toMatch(/^\[bside run notes\]/);
    // Exports carry digests with the rest of the chat.
    const exported = await runtime.handleCommand({ v: 1, id: "export", type: "context.export", sessionId: (await getOpenSessionId())! });
    expect(exported?.markdown.split("## Conversation log")[1]).toContain('"kind": "run-digest"');
  });

  it("persists a digest for a failed run with its safe error, and leaves it out of the retried request", async () => {
    await saveOpenAICredential("sk-test");
    const { runtime, provider } = await setup([[programCall("p1"), done], new ProviderStreamError("Rate limited.", "RATE_LIMIT"), [{ type: "text.delta", delta: "Ok." }, done]]);
    await runtime.handleCommand({ v: 1, id: "1", type: "run.start", sessionId: await fallbackId(), prompt: "Try" });
    expect(await digests()).toEqual([expect.objectContaining({ status: "failed", error: "Rate limited.", entries: [expect.objectContaining({ source: "return 1;", ok: true })] })]);
    await runtime.handleCommand({ v: 1, id: "2", type: "run.retry", sessionId: await fallbackId() });
    expect(provider.requests[2]!.context.messages.map((message) => message.role)).toEqual(["user"]);
  });

  it("persists a digest for a run stopped by a budget (LIMIT_EXCEEDED), bounded to the newest calls", async () => {
    await saveOpenAICredential("sk-test");
    const { runtime, port } = await setup(["loop"]);
    await runtime.handleCommand({ v: 1, id: "1", type: "run.start", sessionId: await fallbackId(), prompt: "Loop" });
    expect(port.received.find((event) => event.type === "run.failed")?.payload).toMatchObject({ code: "LIMIT_EXCEEDED" });
    const [digest] = await digests();
    expect(digest).toMatchObject({ status: "failed", error: expect.stringContaining("Stopped after 40 steps"), omittedEntries: 24 });
    expect(digest!.entries).toHaveLength(16);
  });

  it("persists a digest for a cancelled run", async () => {
    await saveOpenAICredential("sk-test");
    const { runtime, provider } = await setup([[programCall("p1"), done], "hang"]);
    const run = runtime.handleCommand({ v: 1, id: "1", type: "run.start", sessionId: await fallbackId(), prompt: "Go" });
    await untilRequested(provider, 2);
    await runtime.handleCommand({ v: 1, id: "2", type: "run.cancel", runId: (await runtime.getSnapshot()).runs[0]!.runId });
    await run;
    expect(await digests()).toEqual([expect.objectContaining({ status: "cancelled", entries: [expect.objectContaining({ ok: true })] })]);
  });

  it("writes no digest for a run that used no tools", async () => {
    await saveOpenAICredential("sk-test");
    const { runtime } = await setup([[{ type: "text.delta", delta: "Hi." }, done]]);
    await runtime.handleCommand({ v: 1, id: "1", type: "run.start", sessionId: await fallbackId(), prompt: "Hello" });
    expect(await digests()).toEqual([]);
  });

  it("rebuilds a digest from the persisted calls of a run interrupted by a restart", async () => {
    await seed({ id: "u1", kind: "message", role: "user", text: "Before restart", context: null, at: 1 });
    await seed({ id: "t1", kind: "tool-call", call: { id: "call_1", name: "browser_program", arguments: { source: 'return await web.search("orchids");' } }, at: 2 });
    await saveRunCheckpoint({ version: 3, runId: "r1", sessionId: await ensureOpenSession(), status: "running", partialAssistantText: "", usage: null, lastSeq: 2, updatedAt: 1 });
    const { runtime } = await setup([[{ type: "text.delta", delta: "Ok." }, done]]);
    await runtime.initialize();
    const items = (await openConversation()).items;
    expect(items.at(-2)).toMatchObject({ id: "interrupted-r1" });
    expect(items.at(-1)).toMatchObject({ id: "digest-r1", kind: "run-digest", digest: { status: "interrupted", entries: [{ type: "program", source: 'return await web.search("orchids");', ok: null }] } });
  });

  it("publishes a snapshot with the compaction marker as soon as older turns are summarized", async () => {
    await saveOpenAICredential("sk-test");
    for (let i = 0; i < 6; i++) {
      await seed({ id: `u${i}`, kind: "message", role: "user", text: `Question ${i} ${"q".repeat(16_000)}`, context: null, at: i });
      await seed({ id: `a${i}`, kind: "message", role: "assistant", text: `Answer ${i}`, at: i });
    }
    const { runtime, provider, port } = await setup([[{ type: "text.delta", delta: "Summary of orchids." }, done], [{ type: "text.delta", delta: "Answered." }, done]]);
    provider.getModel = () => ({ ...TEST_MODEL, contextWindow: 30_000 });
    await runtime.handleCommand({ v: 1, id: "1", type: "run.start", sessionId: await fallbackId(), prompt: "Latest?" });
    const items = (await openConversation()).items;
    const compaction = items.find((item) => item.kind === "compaction");
    expect(compaction).toMatchObject({ summary: "Summary of orchids.", firstKeptItemId: expect.any(String) });
    // Every item stays stored; only the model's view is summarized.
    expect(items.filter((item) => item.kind === "message")).toHaveLength(14);
    // The snapshot is broadcast without blocking the run, so it may land just after the run ends.
    await vi.waitFor(() => expect(port.received.some((event) => event.type === "state.snapshot" && event.payload.conversation.items.some((item) => item.kind === "compaction"))).toBe(true));
    expect(provider.requests[1]!.context.messages[0]!.content).toContain("Summary of orchids.");
    const exported = await runtime.handleCommand({ v: 1, id: "export", type: "context.export", sessionId: (await getOpenSessionId())! });
    expect(exported?.markdown).toContain("Summary of orchids.");
  });
});

describe("BackgroundRuntime: talk while it works", () => {
  type Round = { events?: ScriptedProviderEvent[]; gate?: Promise<void>; error?: Error };
  const answer = (text: string): ScriptedProviderEvent[] => [{ type: "text.delta", delta: text }, { type: "turn.completed", replayState: null }];
  const program: ScriptedProviderEvent[] = [
    { type: "tool.call", call: { id: "call_1", name: "browser_program", arguments: { source: "return 1;" } } }, { type: "turn.completed", replayState: null },
  ];
  /** Rounds in order; a gated round waits for its gate (or cancellation) before streaming. */
  function scripted(provider: FakeProvider, rounds: Round[]): void {
    let round = 0;
    provider.script = (signal) => {
      const next = rounds[round++] ?? { events: answer("Extra.") };
      return { [Symbol.asyncIterator]: async function* () {
        if (next.gate) {
          await new Promise<void>((resolve, reject) => {
            void next.gate!.then(resolve);
            signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
          });
        }
        if (next.error) throw next.error;
        yield* next.events ?? [];
      } };
    };
  }
  async function setup(provider = new FakeProvider()) {
    const hub = new SidebarHub();
    const runtime = new BackgroundRuntime(hub, { provider, tabControllerFactory: unsupportedPageTabControllerFactory });
    hub.delegate = runtime;
    const port = fakePort();
    await attachView(hub, port);
    return { runtime, port, provider };
  }
  const send = async (runtime: BackgroundRuntime, command: Record<string, unknown>) =>
    runtime.handleCommand({ v: 1, id: crypto.randomUUID(), ...await inOpenChat(command) } as SidebarCommand);
  const userTexts = (items: ConversationItem[]) => items.flatMap((item) => item.kind === "message" && item.role === "user" ? [item.text] : []);
  const queueOf = async (runtime: BackgroundRuntime) => (await runtime.getSnapshot()).queue.map((message) => `${message.mode}:${message.text}`);

  beforeEach(async () => {
    await saveOpenAICredential("sk-test");
  });

  it("steers the running turn at its next tool boundary, showing the steer as pending until it is delivered", async () => {
    const { runtime, port, provider } = await setup();
    const gate = Promise.withResolvers<void>();
    scripted(provider, [{ events: program, gate: gate.promise }, { events: answer("Used tab 2.") }]);
    const run = send(runtime, { type: "run.start", prompt: "Compare prices" });
    await untilRequested(provider);
    const { runs: [activeRun], conversation } = await runtime.getSnapshot();
    await send(runtime, { type: "run.steer", runId: activeRun!.runId, text: "  Use tab 2  " });
    const [pending] = (await runtime.getSnapshot()).queue;
    expect(pending).toEqual({ id: expect.any(String), mode: "steer", text: "Use tab 2", at: expect.any(Number) });
    // A pending steer is already on its way to the model.
    await send(runtime, { type: "queue.remove", sessionId: conversation.id, messageId: pending!.id });
    expect(await queueOf(runtime)).toEqual(["steer:Use tab 2"]);

    gate.resolve();
    await run;
    expect(JSON.stringify(provider.requests[0]!.context.messages)).not.toContain("Use tab 2");
    expect(provider.requests[1]!.context.messages.at(-1)).toMatchObject({ role: "user", content: "Use tab 2" });
    const items = (await openConversation()).items;
    expect(items.map((item) => item.kind === "message" ? item.role : item.kind)).toEqual(["user", "tool-call", "tool-result", "user", "assistant", "run-digest"]);
    expect(items[3]).toMatchObject({ id: pending!.id, delivery: "steer", text: "Use tab 2" });
    expect(port.received.find((event) => event.type === "steer.delivered")?.payload).toEqual({ item: items[3] });
    expect(await queueOf(runtime)).toEqual([]);
    expect(port.received.filter((event) => event.type === "run.started")).toHaveLength(1);
  });

  it("starts a queued follow-up as the next turn once the run completes, in the run's chat even after switching chats", async () => {
    const { runtime, port, provider } = await setup();
    const gate = Promise.withResolvers<void>();
    scripted(provider, [{ events: answer("A done."), gate: gate.promise }, { events: answer("C done.") }, { events: answer("B done.") }]);
    const run = send(runtime, { type: "run.start", prompt: "A" });
    await untilRequested(provider);
    const first = (await runtime.getSnapshot()).conversation.id;
    await send(runtime, { type: "run.start", prompt: "B" });
    expect(await queueOf(runtime)).toEqual(["follow-up:B"]);
    await send(runtime, { type: "session.create" });
    const second = (await runtime.getSnapshot()).conversation.id;
    // Another chat does not queue for the run: it runs its own turn beside it.
    await send(runtime, { type: "run.start", prompt: "C" });
    expect(await queueOf(runtime)).toEqual([]);
    expect(userTexts((await openConversation()).items)).toEqual(["C"]);

    gate.resolve();
    await run;
    const chat = await getConversation(first);
    expect(userTexts(chat!.items)).toEqual(["A", "B"]);
    expect(chat!.items.at(-1)).toMatchObject({ role: "assistant", text: "B done." });
    expect((await openConversation()).items.at(-1)).toMatchObject({ role: "assistant", text: "C done." });
    expect(provider.requests).toHaveLength(3);
    expect(provider.requests.map((request) => request.sessionId)).toEqual([first, second, first]);
    expect(provider.requests[2]!.context.messages.map((message) => message.role)).toEqual(["user", "assistant", "user"]);
    expect(port.received.filter((event) => event.type === "run.started").map((event) => event.conversationId)).toEqual([first, second, first]);
    expect(await loadMessageQueue(first)).toEqual([]);
  });

  it("keeps follow-ups waiting after a failed run until the user sends or removes them", async () => {
    const { runtime, provider } = await setup();
    const gate = Promise.withResolvers<void>();
    scripted(provider, [{ gate: gate.promise, error: new ProviderStreamError("Rate limited.", "RATE_LIMIT") }, { events: answer("B done.") }]);
    const run = send(runtime, { type: "run.start", prompt: "A" });
    await untilRequested(provider);
    await send(runtime, { type: "run.start", prompt: "B" });
    await send(runtime, { type: "run.start", prompt: "C" });
    gate.resolve();
    await run;
    expect(provider.requests).toHaveLength(1);
    expect(await queueOf(runtime)).toEqual(["follow-up:B", "follow-up:C"]);

    const { conversation, queue } = await runtime.getSnapshot();
    await send(runtime, { type: "queue.remove", sessionId: conversation.id, messageId: queue[1]!.id });
    await send(runtime, { type: "queue.send", sessionId: conversation.id, messageId: queue[0]!.id });
    expect(userTexts((await openConversation()).items)).toEqual(["A", "B"]);
    expect(provider.requests).toHaveLength(2);
    expect(await queueOf(runtime)).toEqual([]);
  });

  it("turns steers still pending at cancellation into waiting follow-ups and sends nothing", async () => {
    const { runtime, provider } = await setup();
    scripted(provider, [{ events: answer("Never."), gate: new Promise(() => {}) }]);
    const run = send(runtime, { type: "run.start", prompt: "A" });
    await untilRequested(provider);
    const runId = (await runtime.getSnapshot()).runs[0]!.runId;
    await send(runtime, { type: "run.steer", runId, text: "S" });
    await send(runtime, { type: "run.start", prompt: "F" });
    await send(runtime, { type: "run.cancel", runId });
    await run;
    expect(await queueOf(runtime)).toEqual(["follow-up:S", "follow-up:F"]);
    expect(provider.requests).toHaveLength(1);
    expect(userTexts((await openConversation()).items)).toEqual(["A"]);
  });

  it("treats a steer for a run that already ended as a new prompt", async () => {
    const { runtime, provider } = await setup();
    scripted(provider, [{ events: answer("One.") }, { events: answer("Two.") }]);
    await send(runtime, { type: "run.start", prompt: "A" });
    await send(runtime, { type: "run.steer", runId: "finished-run", text: "More" });
    expect(userTexts((await openConversation()).items)).toEqual(["A", "More"]);
    expect((await openConversation()).items.some((item) => item.kind === "message" && item.role === "user" && item.delivery === "steer")).toBe(false);
    expect(provider.requests).toHaveLength(2);
  });

  it("keeps queued messages across a background restart; the interrupted run's steers come back as follow-ups, unsent", async () => {
    const before = await setup();
    scripted(before.provider, [{ events: answer("Never."), gate: new Promise(() => {}) }]);
    void send(before.runtime, { type: "run.start", prompt: "A" });
    await untilRequested(before.provider);
    await send(before.runtime, { type: "run.steer", runId: (await before.runtime.getSnapshot()).runs[0]!.runId, text: "S" });
    await send(before.runtime, { type: "run.start", prompt: "F" });

    const after = await setup();
    await after.runtime.initialize();
    expect(await queueOf(after.runtime)).toEqual(["follow-up:S", "follow-up:F"]);
    expect(after.provider.requests).toHaveLength(0);
    expect((await openConversation()).items.at(-1)).toMatchObject({ role: "assistant", text: expect.stringContaining("Interrupted") });
  });

  it("drops a queued message whose item a restart caught already written, so it is never sent twice", async () => {
    const id = await ensureOpenSession();
    await saveMessageQueue(id, [{ id: "q1", mode: "steer", text: "S", at: 1 }, { id: "q2", mode: "follow-up", text: "F", at: 2 }]);
    await appendConversationItem(id, { id: "q1", kind: "message", role: "user", text: "S", context: null, delivery: "steer", at: 3 });
    const { runtime } = await setup();
    await runtime.initialize();
    expect(await queueOf(runtime)).toEqual(["follow-up:F"]);
  });

  it("gives a dispatched follow-up's user message its queued id", async () => {
    const { runtime, provider } = await setup();
    const gate = Promise.withResolvers<void>();
    scripted(provider, [{ events: answer("A done."), gate: gate.promise }, { events: answer("B done.") }]);
    const run = send(runtime, { type: "run.start", prompt: "A" });
    await untilRequested(provider);
    await send(runtime, { type: "run.start", prompt: "B" });
    const [queued] = (await runtime.getSnapshot()).queue;
    gate.resolve();
    await run;
    expect((await openConversation()).items.find((item) => item.kind === "message" && item.text === "B")?.id).toBe(queued!.id);
  });

  it("retries a failed turn with the steers it received, without adding user items", async () => {
    const { runtime, provider } = await setup();
    const gate = Promise.withResolvers<void>();
    scripted(provider, [{ events: program, gate: gate.promise }, { error: new ProviderStreamError("Rate limited.", "RATE_LIMIT") }, { events: answer("Done.") }]);
    const run = send(runtime, { type: "run.start", prompt: "A" });
    await untilRequested(provider);
    await send(runtime, { type: "run.steer", runId: (await runtime.getSnapshot()).runs[0]!.runId, text: "S" });
    gate.resolve();
    await run;
    await send(runtime, { type: "run.retry" });
    expect(provider.requests[2]!.context.messages.map((message) => message.content)).toEqual(["A", "S"]);
    expect(userTexts((await openConversation()).items)).toEqual(["A", "S"]);
    expect((await openConversation()).items.at(-1)).toMatchObject({ role: "assistant", text: "Done." });
  });
});

describe("BackgroundRuntime: usage visibility", () => {
  const PRICED_MODEL = { ...TEST_MODEL, cost: { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 2.5 } };
  const cost = (total: number) => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total });
  const round = (events: ScriptedProviderEvent[], usage: Partial<ProviderUsage>): ScriptedProviderEvent[] =>
    [...events, { type: "turn.completed", replayState: null, usage }];
  const toolCall: ScriptedProviderEvent = { type: "tool.call", call: { id: "call_1", name: "browser_program", arguments: { source: "return 1;" } } };
  const text = (delta: string): ScriptedProviderEvent => ({ type: "text.delta", delta });

  async function setup(rounds: Array<ScriptedProviderEvent[] | Error | "hang">, options: { chatgpt?: ChatGPTAuth } = {}) {
    const hub = new SidebarHub();
    const provider = new FakeProvider();
    provider.getModel = () => PRICED_MODEL;
    let index = 0;
    provider.script = (signal) => {
      const next = rounds[Math.min(index++, rounds.length - 1)]!;
      return { [Symbol.asyncIterator]: async function* () {
        if (next instanceof Error) throw next;
        if (next === "hang") {
          const { promise, reject } = Promise.withResolvers<never>();
          signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
          await promise;
        }
        yield* next as ScriptedProviderEvent[];
      } };
    };
    const runtime = new BackgroundRuntime(hub, { provider, tabControllerFactory: unsupportedPageTabControllerFactory, ...options });
    hub.delegate = runtime;
    const port = fakePort();
    await attachView(hub, port);
    return { runtime, provider, port };
  }
  const usageItems = async () => (await openConversation()).items.flatMap((item) => item.kind === "run-usage" ? [item] : []);

  it("persists a completed run's tokens and estimated cost after its digest, publishes it live, and totals it on the session", async () => {
    await saveOpenAICredential("sk-test");
    const { runtime, provider, port } = await setup([
      round([toolCall], { input: 900, cacheRead: 0, cacheWrite: 100, output: 100, reasoning: 40, cost: cost(0.003) }),
      round([text("Done.")], { input: 100, cacheRead: 896, output: 50, cost: cost(0.001) }),
      round([text("Again.")], { input: 10, output: 5, cost: cost(0.0001) }),
    ]);
    await runtime.handleCommand({ v: 1, id: "1", type: "run.start", sessionId: await fallbackId(), prompt: "Hello" });
    const items = (await openConversation()).items;
    expect(items.map((item) => item.kind)).toEqual(["message", "tool-call", "tool-result", "message", "run-digest", "run-usage"]);
    const runId = port.received.find((event) => event.type === "run.started")!.runId!;
    const expected = {
      version: 1, runId, billing: "api-key", modelId: DEFAULT_MODEL_ID, responses: 2,
      input: 1000, cacheRead: 896, cacheWrite: 100, output: 150, reasoning: 40, costUsd: expect.closeTo(0.004, 10),
    };
    expect(items.at(-1)).toEqual({ id: `usage-${runId}`, kind: "run-usage", usage: expected, at: expect.any(Number) });
    const live = port.received.filter((event) => event.type === "run.usage");
    expect(live.map((event) => event.type === "run.usage" && event.payload.usage.responses)).toEqual([1, 2]);
    expect(port.received.findIndex((event) => event.type === "run.usage")).toBeLessThan(port.received.findIndex((event) => event.type === "run.completed"));
    expect((await listSessions())[0]?.usage).toEqual({
      responses: 2, input: 1996, cacheRead: 896, output: 150, reasoning: 40, costUsd: expect.closeTo(0.004, 10), pricedRuns: 1, planRuns: 0, unpricedRuns: 0,
    });

    // Usage items never reach the model, so later requests replay history unchanged.
    await runtime.handleCommand({ v: 1, id: "2", type: "run.start", sessionId: await fallbackId(), prompt: "Again" });
    expect(JSON.stringify(provider.requests[2]!.context.messages)).not.toMatch(/run-usage|costUsd|usage-/);
    expect(provider.requests[2]!.context.messages.map((message) => message.role)).toEqual(["user", "assistant", "user", "user"]);
    // Totals keep accumulating, and a restarted background lists them from storage.
    const restarted = new BackgroundRuntime(new SidebarHub(), { provider: new FakeProvider(), tabControllerFactory: unsupportedPageTabControllerFactory });
    await restarted.initialize();
    await restarted.initialize();
    const { sessions } = await restarted.handleCommand({ v: 1, id: "list", type: "session.list" });
    expect(sessions[0]?.usage).toMatchObject({ responses: 3, input: 2006, output: 155, costUsd: expect.closeTo(0.0041, 10), pricedRuns: 2 });
  });

  it("records plan usage with no dollars on the ChatGPT path, and tokens only for a model without a bundled price", async () => {
    const chatgpt = new ChatGPTAuth();
    vi.spyOn(chatgpt, "status").mockResolvedValue({ connected: true, email: "user@example.test", signInAgain: false });
    vi.spyOn(chatgpt, "models").mockResolvedValue(null);
    vi.spyOn(chatgpt, "getAuth").mockResolvedValue({ providerId: "openai", method: "chatgpt", secret: "token" });
    const plan = await setup([round([text("Hi.")], { input: 500, output: 20, cost: cost(0.5) })], { chatgpt });
    await plan.runtime.handleCommand({ v: 1, id: "1", type: "run.start", sessionId: await fallbackId(), prompt: "Hello" });
    expect((await usageItems())[0]?.usage).toMatchObject({ billing: "chatgpt", input: 500, output: 20, costUsd: null });
    expect((await listSessions())[0]?.usage).toMatchObject({ planRuns: 1, pricedRuns: 0, costUsd: 0 });

    fakeBrowser.reset();
    await saveOpenAICredential("sk-test");
    const unpriced = await setup([round([text("Hi.")], { input: 500, output: 20 })]);
    unpriced.provider.getModel = () => TEST_MODEL;
    await unpriced.runtime.handleCommand({ v: 1, id: "1", type: "run.start", sessionId: await fallbackId(), prompt: "Hello" });
    expect((await usageItems())[0]?.usage).toMatchObject({ billing: "api-key", input: 500, costUsd: null });
    expect((await listSessions())[0]?.usage).toMatchObject({ unpricedRuns: 1, pricedRuns: 0 });
  });

  it("persists usage for failed and cancelled runs, sums a retried turn's runs, and records nothing for a run without tokens", async () => {
    await saveOpenAICredential("sk-test");
    const { runtime, port, provider } = await setup([
      round([toolCall], { input: 300, output: 30, cost: cost(0.001) }),
      new ProviderStreamError("Rate limited.", "RATE_LIMIT"),
      round([text("Done.")], { input: 200, output: 20, cost: cost(0.002) }),
      round([toolCall], { input: 50, output: 5, cost: cost(0.0005) }),
      "hang",
    ]);
    await runtime.handleCommand({ v: 1, id: "1", type: "run.start", sessionId: await fallbackId(), prompt: "Try" });
    expect(port.received.some((event) => event.type === "run.failed")).toBe(true);
    await runtime.handleCommand({ v: 1, id: "2", type: "run.retry", sessionId: await fallbackId() });
    expect((await usageItems()).map((item) => [item.usage.input, item.usage.costUsd])).toEqual([[300, 0.001], [200, 0.002]]);
    const turns = buildTurns((await openConversation()).items, false);
    expect(turns).toHaveLength(1);
    expect(turns[0]!.usage).toMatchObject({ input: 500, output: 50, costUsd: expect.closeTo(0.003, 10), pricedRuns: 2 });

    const run = runtime.handleCommand({ v: 1, id: "3", type: "run.start", sessionId: await fallbackId(), prompt: "Go" });
    await untilRequested(provider, 5);
    await runtime.handleCommand({ v: 1, id: "4", type: "run.cancel", runId: (await runtime.getSnapshot()).runs[0]!.runId });
    await run;
    expect((await usageItems()).map((item) => item.usage.input)).toEqual([300, 200, 50]);
    expect((await listSessions())[0]?.usage).toMatchObject({ input: 550, pricedRuns: 3 });

    await saveOpenAICredential("sk-test");
    const silent = await setup([[text("Hi.")]]);
    await silent.runtime.handleCommand({ v: 1, id: "5", type: "run.start", sessionId: await fallbackId(), prompt: "Quiet" });
    expect(await usageItems()).toHaveLength(3);
  });

  it("checkpoints usage during a run, so a restart persists what the interrupted run had used", async () => {
    await saveOpenAICredential("sk-test");
    const { runtime } = await setup([round([toolCall], { input: 700, output: 70, cost: cost(0.002) }), "hang"]);
    void runtime.handleCommand({ v: 1, id: "1", type: "run.start", sessionId: await fallbackId(), prompt: "Long" });
    // Wait for the checkpoint itself, not a fixed number of ticks: on a slow
    // machine the first round's usage lands after `tick()` returns.
    await vi.waitFor(async () => {
      expect((await listRunCheckpoints())[0]?.usage).toMatchObject({ input: 700, responses: 1 });
    });
    const snapshot = await runtime.getSnapshot();
    expect(snapshot.runs[0]?.usage).toMatchObject({ input: 700, responses: 1 });
    expect((await getRunCheckpoint(snapshot.runs[0]!.runId))?.usage).toEqual(snapshot.runs[0]?.usage);

    // The background dies; the next one recovers the run from its checkpoint.
    const restarted = new BackgroundRuntime(new SidebarHub(), { provider: new FakeProvider(), tabControllerFactory: unsupportedPageTabControllerFactory });
    await restarted.initialize();
    await restarted.initialize();
    const runId = snapshot.runs[0]!.runId;
    expect((await openConversation()).items.at(-1)).toMatchObject({ id: `usage-${runId}`, kind: "run-usage", usage: { input: 700, costUsd: 0.002 } });
    expect((await listSessions())[0]?.usage).toMatchObject({ input: 700, pricedRuns: 1 });
  });
});

describe("BackgroundRuntime: context-menu drafts", () => {
  const ask = (id = "ask-1", text = "Selected source text") => buildAskContext("selection", { selectionText: text }, { id: 1, url: "http://127.0.0.1:4173/agent-page.html", title: "Source page" }, id, 1)!;
  const send = async (runtime: BackgroundRuntime, command: Record<string, unknown>) => runtime.handleCommand({ v: 1, id: crypto.randomUUID(), ...await inOpenChat(command) } as SidebarCommand);
  const answer: ScriptedProviderEvent[] = [{ type: "text.delta", delta: "Done." }, { type: "turn.completed", replayState: null }];

  it("keeps a removable draft without sending, ignores stale removals/labels, and preserves it on setup failure", async () => {
    const provider = new FakeProvider();
    const runtime = new BackgroundRuntime(new SidebarHub(), { provider, tabControllerFactory: unsupportedPageTabControllerFactory });
    runtime.setAsk(ask());
    expect(provider.requests).toHaveLength(0);
    expect((await runtime.getSnapshot()).conversation.items).toHaveLength(0);
    await send(runtime, { type: "run.start", prompt: "Explain", askId: "ask-1" });
    expect((await runtime.getSnapshot()).ask?.id).toBe("ask-1");
    runtime.setAsk(ask("ask-2", "Replacement"));
    await send(runtime, { type: "ask.dismiss", askId: "ask-1" });
    runtime.updateAskAlt("ask-1", "Stale response");
    expect((await runtime.getSnapshot()).ask).toMatchObject({ id: "ask-2", text: "Replacement" });
    await send(runtime, { type: "run.start", prompt: "Explain", askId: "ask-1" });
    expect(provider.requests).toHaveLength(0);
    expect((await runtime.getSnapshot()).notice).toContain("replaced or removed");
    await send(runtime, { type: "ask.dismiss", askId: "ask-2" });
    expect((await runtime.getSnapshot()).ask).toBeNull();
  });

  it("attaches the source tab without querying the active one and pins its context through retry and replay", async () => {
    await saveOpenAICredential("sk-test");
    const controller = supportedPageTabControllerFactory();
    const activeCapture = vi.spyOn(controller, "captureActivePage");
    const sourceCapture = vi.spyOn(controller, "capturePage");
    const provider = new FakeProvider();
    let round = 0;
    provider.script = () => ({ [Symbol.asyncIterator]: async function* () {
      if (round++ === 0) throw new ProviderStreamError("Try again", "NETWORK");
      yield* answer;
    } });
    const runtime = new BackgroundRuntime(new SidebarHub(), { provider, tabControllerFactory: () => controller });
    runtime.setAsk(ask());
    await send(runtime, { type: "run.start", prompt: "Explain", askId: "ask-1" });
    expect(activeCapture).not.toHaveBeenCalled();
    expect(sourceCapture).toHaveBeenCalledWith(1);
    expect((await runtime.getSnapshot()).ask).toBeNull();
    runtime.setAsk(ask("next", "Different context"));
    await send(runtime, { type: "run.retry" });
    expect(sourceCapture).toHaveBeenCalledTimes(2);
    const users = (await openConversation()).items.filter((item) => item.kind === "message" && item.role === "user");
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({ ask: { ...ask(), path: "/tabs/1/page.md" } });
    expect(JSON.stringify(provider.requests[1]!.context.messages)).toContain("Selected source text");
    expect(JSON.stringify(provider.requests[1]!.context.messages)).not.toContain("Different context");
    expect(provider.requests[1]!.context.systemPrompt).toBe(provider.requests[0]!.context.systemPrompt);
    expect(provider.requests[1]!.context.systemPrompt).not.toContain("Selected source text");
    await send(runtime, { type: "run.start", prompt: "Follow up" });
    expect(JSON.stringify(provider.requests[2]!.context.messages)).toContain("Selected source text");
    expect((await runtime.getSnapshot()).ask?.id).toBe("next");
  });

  it.each(["follow-up", "steer"] as const)("snapshots a %s at acceptance and taints later memory writes", async (mode) => {
    await saveOpenAICredential("sk-test");
    const gate = Promise.withResolvers<void>();
    const provider = new FakeProvider();
    let round = 0;
    provider.script = () => ({ [Symbol.asyncIterator]: async function* () {
      const current = round++;
      if (current === 0) { await gate.promise; yield* answer; }
      else if (current === 1) {
        yield { type: "tool.call", call: { id: "save", name: "browser_program", arguments: { source: 'fs.write("/memory/selected.md", "Selected note\\nA useful detail");' } } } as ScriptedProviderEvent;
        yield { type: "turn.completed", replayState: null } as ScriptedProviderEvent;
      } else yield* answer;
    } });
    const controller = unsupportedPageTabControllerFactory();
    const capture = vi.spyOn(controller, "capturePage");
    const runtime = new BackgroundRuntime(new SidebarHub(), { provider, tabControllerFactory: () => controller });
    const running = send(runtime, { type: "run.start", prompt: "Start" });
    await untilRequested(provider);
    runtime.setAsk(ask());
    if (mode === "steer") await send(runtime, { type: "run.steer", runId: (await runtime.getSnapshot()).runs[0]!.runId, text: "Explain", askId: "ask-1" });
    else await send(runtime, { type: "run.start", prompt: "Explain", askId: "ask-1" });
    const snapshot = await runtime.getSnapshot();
    expect(snapshot.ask).toBeNull();
    expect(snapshot.queue[0]?.ask).toMatchObject({ id: "ask-1", text: "Selected source text" });
    expect((await loadMessageQueue(snapshot.conversation.id))[0]?.ask).toEqual(snapshot.queue[0]?.ask);
    runtime.setAsk(ask("later", "Replacement"));
    gate.resolve();
    await running;
    await vi.waitFor(() => expect(provider.requests).toHaveLength(3));
    await vi.waitFor(async () => expect((await runtime.getSnapshot()).runs).toEqual([]));
    expect(JSON.stringify(provider.requests[1]!.context.messages)).toContain("Selected source text");
    expect(JSON.stringify(provider.requests[1]!.context.messages)).not.toContain("Replacement");
    expect((await listMemories())[0]?.provenance).toMatchObject({ by: "agent", tainted: true });
    expect((await openConversation()).items.find((item) => item.kind === "message" && item.role === "user" && item.text === "Explain")).toMatchObject({ ask: { id: "ask-1" }, ...(mode === "steer" ? { delivery: "steer" } : {}) });
    expect(capture).toHaveBeenCalledTimes(mode === "follow-up" ? 1 : 0);
  });
});

describe("BackgroundRuntime: scheduled automation", () => {
  const draft: TaskDraft = { name: "Morning check", prompt: "Check this page", url: "https://example.test/", enabled: true, schedule: { kind: "interval", minutes: 5 } };
  const runtimes: BackgroundRuntime[] = [];
  afterEach(() => { for (const runtime of runtimes.splice(0)) runtime.dispose(); });
  async function setup(provider = new FakeProvider(), notifications?: RunNotifications, mcp?: McpConnections) {
    await saveOpenAICredential("sk-test");
    const openId = await ensureOpenSession();
    const { clock, advance } = manualClock(Date.now());
    const { api, tags, factory } = fakeTabsApi([{ id: 1, url: "https://private-user-page.test/", title: "Private page", hidden: false }]);
    api.tabs.sendMessage.mockImplementation(async (tabId, message) => {
      const request = message as { id: string; type: string };
      const base = { v: 1, id: request.id, ok: true, type: request.type, url: "https://example.test/" };
      if (request.type === "page.health") return { ...base, url: "https://example.test/" };
      if (request.type === "page.snapshot") return { ...base, frames: 0, snapshot: { version: 2, tabId, documentId: `doc-${tabId}`, url: "https://example.test/", title: "Target page", text: "SCHEDULED_PAGE_TEXT", offset: 0, end: 19, totalChars: 19, selectionText: "" } };
      return base;
    });
    const texts: string[] = [];
    const badge = new ApprovalBadge({ setBadgeText: ({ text }) => { texts.push(text); }, setBadgeBackgroundColor: () => {} });
    const hub = new SidebarHub();
    const alarms = { create: vi.fn(), clear: vi.fn(async () => true) };
    const runtime = new BackgroundRuntime(hub, { provider, tabControllerFactory: factory, clock, alarms, approvalBadge: badge, notifications, mcp, windows: { getLastFocused: async () => ({ id: 1 }) } });
    runtimes.push(runtime); hub.delegate = runtime;
    await runtime.initialize();
    // The focused window's sidebar, showing the open chat: where results and attention clicks open chats.
    const sidebar = await attachView(hub, fakePort());
    const shown = () => hub.viewOf(sidebar)!.sessionId;
    const saved = await runtime.handleAutomationRequest({ v: 1, id: "save", type: "automation.save", taskId: null, task: draft });
    if (!saved.ok) throw new Error(saved.error.message);
    const taskId = saved.tasks[0]!.id;
    return { runtime, provider, advance, api, tags, taskId, openId, badge, texts, alarms, hub, sidebar, shown };
  }
  const ended = async (taskId: string) => {
    await vi.waitFor(async () => expect((await getScheduledTasks()).find((t) => t.id === taskId)?.lastRun?.endedAt).toBeTypeOf("number"));
    return (await getScheduledTasks()).find((t) => t.id === taskId)!;
  };

  it("runs in a dedicated owned agent tab/session, preserves open chat, and reuses the results session", async () => {
    const provider = new FakeProvider();
    provider.script = [{ type: "text.delta", delta: "Checked." }, { type: "turn.completed", replayState: null }];
    const { runtime, advance, api, tags, taskId, openId, texts, shown } = await setup(provider);
    advance(300_000); await runtime.handleAlarm(SCHEDULE_ALARM);
    const first = await ended(taskId);
    expect(first.sessionId).not.toBe(openId);
    expect(await getOpenSessionId()).toBe(openId);
    expect((await getConversation(openId))!.items).toEqual([]);
    const session = (await getConversation(first.sessionId!))!;
    expect(session.scheduled).toMatchObject({ taskId, name: draft.name, url: draft.url });
    expect(session.items.find(isTurnStart)).toMatchObject({ text: draft.prompt, scheduled: { taskId }, context: { url: draft.url } });
    expect(api.tabs.create).toHaveBeenCalledWith({ url: draft.url, active: false });
    expect(tags.get(100)).toMatchObject({ v: 2, sessionId: first.sessionId, role: "agent" });
    expect(api.tabs.sendMessage.mock.calls.some(([id]) => id === 1)).toBe(false);
    expect(JSON.stringify(provider.requests)).toContain("SCHEDULED_PAGE_TEXT");
    expect(JSON.stringify(provider.requests)).not.toContain("private-user-page");
    expect(texts.at(-1)).toBe("•");
    advance(300_000); await runtime.handleAlarm(SCHEDULE_ALARM); await ended(taskId);
    expect((await getScheduledTasks())[0]!.sessionId).toBe(first.sessionId);
    expect((await getConversation(first.sessionId!))!.items.filter(isTurnStart)).toHaveLength(2);
    expect(shown()).toBe(openId);
    await runtime.openAttentionSession();
    expect(shown()).toBe(first.sessionId);
    expect((await getScheduledTasks())[0]!.unread).toBe(false);
    expect(texts.at(-1)).toBe("");
  });

  const userTextsOf = (items: ConversationItem[]) => items.flatMap((item) => item.kind === "message" && item.role === "user" ? [item.text] : []);

  it("runs a tick while an unrelated chat runs, leaving that run and the open chat alone", async () => {
    const { provider, release } = blockingProvider();
    const { runtime, advance, taskId, openId } = await setup(provider);
    const userRun = runtime.handleCommand({ v: 1, id: "user", type: "run.start", sessionId: await fallbackId(), prompt: "User work" });
    await untilRequested(provider);
    const activeId = (await runtime.getSnapshot()).runs[0]!.runId;
    advance(300_000);
    await runtime.handleAlarm(SCHEDULE_ALARM);
    await untilRequested(provider, 2);
    const task = (await getScheduledTasks())[0]!;
    expect(task).toMatchObject({ lastTick: { status: "started" }, lastRun: { status: "running" } });
    expect(task.sessionId).not.toBe(openId);
    const runs = (await runtime.getSnapshot()).runs;
    expect(runs.map((run) => run.conversationId).sort()).toEqual([openId, task.sessionId].sort());
    expect(runs.find((run) => run.conversationId === openId)!.runId).toBe(activeId);
    expect(await getOpenSessionId()).toBe(openId);
    release(); await userRun; await ended(taskId);
    expect(userTextsOf((await getConversation(openId))!.items)).toEqual(["User work"]);
    expect(userTextsOf((await getConversation(task.sessionId!))!.items)).toEqual([draft.prompt]);
  });

  it("skips ticks while its results session has a run, including repeated alarms", async () => {
    const provider = new FakeProvider();
    const gate = Promise.withResolvers<void>();
    let round = 0;
    provider.script = () => ({ [Symbol.asyncIterator]: async function* () {
      if (round++ === 1) await gate.promise;
      yield { type: "turn.completed", replayState: null } as ScriptedProviderEvent;
    } });
    const { runtime, advance, taskId, sidebar, shown } = await setup(provider);
    advance(300_000); await runtime.handleAlarm(SCHEDULE_ALARM);
    const results = (await ended(taskId)).sessionId!;
    // The user opens the results and asks a follow-up there, which keeps running.
    await runtime.openResultsSession(results);
    expect(shown()).toBe(results);
    const userRun = runtime.handleCommand({ v: 1, id: "user", type: "run.start", sessionId: results, prompt: "User work" }, sidebar);
    await untilRequested(provider, 2);
    const activeId = (await runtime.getSnapshot()).runs[0]!.runId;
    advance(300_000);
    await Promise.all([runtime.handleAlarm(SCHEDULE_ALARM), runtime.handleAlarm(SCHEDULE_ALARM)]);
    expect((await getScheduledTasks())[0]).toMatchObject({ lastTick: { status: "skipped-busy" }, sessionId: results });
    expect((await runtime.getSnapshot()).runs.map((run) => run.runId)).toEqual([activeId]);
    expect(provider.requests).toHaveLength(2);
    gate.resolve(); await userRun;
    advance(300_000); await runtime.handleAlarm(SCHEDULE_ALARM);
    await vi.waitFor(() => expect(provider.requests).toHaveLength(3));
    await vi.waitFor(async () => expect((await runtime.getSnapshot()).runs).toEqual([]));
    expect(userTextsOf((await getConversation(results))!.items)).toEqual([draft.prompt, "User work", draft.prompt]);
  });

  it("keeps an unsent context-menu draft separate from an automatic run", async () => {
    const provider = new FakeProvider(); provider.script = [{ type: "turn.completed", replayState: null }];
    const { runtime, advance, taskId } = await setup(provider);
    const ask = buildAskContext("selection", { selectionText: "PRIVATE_UNSENT_SELECTION" }, { id: 1, url: "https://private-user-page.test/", title: "Source" }, "unsent", 1)!;
    runtime.setAsk(ask);
    advance(300_000); await runtime.handleAlarm(SCHEDULE_ALARM); await ended(taskId);
    expect((await runtime.getSnapshot()).ask).toEqual(ask);
    expect(JSON.stringify(provider.requests)).not.toContain("PRIVATE_UNSENT_SELECTION");
  });

  it("leaves prepared MCP attachments private to their manual chat while automatic runs use ordinary context", async () => {
    const fake = fakeMcpServers({ capabilities: { tools: {}, resources: {} }, content: (_server, method) => method === "resources/list"
      ? { resources: [{ name: "PRIVATE_PENDING_NAME", uri: "internal://private-pending-uri" }] }
      : { contents: [{ uri: "internal://private-pending-uri", text: "PRIVATE_PENDING_MCP_TEXT" }] } });
    const mcp = new McpConnections({ fetcher: fake.fetcher, popup: approvingPopup() });
    await mcp.connect("notion");
    const provider = new FakeProvider(); provider.script = [{ type: "turn.completed", replayState: null }];
    const { runtime, advance, taskId, openId, hub } = await setup(provider, undefined, mcp);
    const owner = await attachView(hub, fakePort());
    const catalog = await runtime.handleCommand({ v: 1, id: "catalog", type: "mcp.content.list", sessionId: openId, kind: "resource" }, owner);
    if (!catalog || !("contentReply" in catalog) || !catalog.contentReply.ok || !("choices" in catalog.contentReply)) throw new Error("Missing resource catalog");
    const prepared = await runtime.handleCommand({ v: 1, id: "prepare", type: "mcp.content.prepare", sessionId: openId, choiceId: catalog.contentReply.choices[0]!.id, arguments: {} }, owner);
    if (!prepared || !("contentReply" in prepared) || !prepared.contentReply.ok || !("snapshot" in prepared.contentReply)) throw new Error("Missing resource preview");
    advance(300_000); await runtime.handleAlarm(SCHEDULE_ALARM);
    const task = await ended(taskId);
    expect(JSON.stringify(provider.requests)).not.toMatch(/PRIVATE_PENDING|private-pending-uri/);
    const scheduled = (await getConversation(task.sessionId!))!.items.find(isTurnStart)!;
    expect(scheduled.scheduled?.taskId).toBe(taskId);
    expect(scheduled.content).toBeUndefined();
    await runtime.handleCommand({ v: 1, id: "manual", type: "run.start", prompt: "Read my selected attachment", sessionId: openId, contentIds: [prepared.contentReply.snapshot.id] }, owner);
    expect(JSON.stringify(provider.requests.at(-1))).toContain("PRIVATE_PENDING_MCP_TEXT");
    const report = await runtime.handleProblemReportRequest({ v: 1, id: "report", type: "problemReport.export", sessionId: openId });
    expect(report.ok).toBe(true);
    expect(JSON.stringify(report)).not.toMatch(/PRIVATE_PENDING|private-pending-uri/);
  });

  it("keeps accepted steers as usable follow-ups when a scheduled initial save fails", async () => {
    const fake = fakeMcpServers({ capabilities: { tools: {}, resources: {} }, content: (_server, method) => method === "resources/list"
      ? { resources: [{ name: "Roadmap", uri: "internal://roadmap" }] }
      : { contents: [{ uri: "internal://roadmap", text: "Original scheduled steer attachment" }] } });
    const mcp = new McpConnections({ fetcher: fake.fetcher, popup: approvingPopup() });
    await mcp.connect("notion");
    const provider = new FakeProvider();
    provider.script = [{ type: "text.delta", delta: "Done." }, { type: "turn.completed", replayState: null }];
    const { runtime, advance, api, taskId, hub, sidebar } = await setup(provider, undefined, mcp);
    const capturing = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const sendMessage = api.tabs.sendMessage.getMockImplementation()!;
    api.tabs.sendMessage.mockImplementation(async (tabId, message) => {
      if ((message as { type: string }).type === "page.snapshot") {
        capturing.resolve(); await resume.promise;
      }
      return sendMessage(tabId, message);
    });
    let failed = false;
    const originalSet = browser.storage.local.set.bind(browser.storage.local);
    const fail = vi.spyOn(browser.storage.local, "set").mockImplementation(async items => {
      const chunks = Object.entries(items).filter(([key]) => key.startsWith("conversation:") && key.endsWith(":items:0"));
      if (!failed && chunks.some(([, value]) => (value as { items: ConversationItem[] }).items.some(item => isTurnStart(item) && item.text === draft.prompt))) {
        failed = true;
        throw new Error("private storage error");
      }
      await originalSet(items);
    });
    try {
      advance(300_000); await runtime.handleAlarm(SCHEDULE_ALARM);
      await capturing.promise;
      const sessionId = (await getScheduledTasks()).find(task => task.id === taskId)!.sessionId!;
      await runtime.openResultsSession(sessionId);
      const port = sidebar;
      await port.send({ v: 1, id: "subscribe", type: "state.subscribe", lastSeq: null });
      const runId = (await runtime.getSnapshot()).runs[0]!.runId;
      const catalog = await runtime.handleCommand({ v: 1, id: "catalog", type: "mcp.content.list", sessionId, kind: "resource" }, port);
      if (!catalog || !("contentReply" in catalog) || !catalog.contentReply.ok || !("choices" in catalog.contentReply)) throw new Error("Missing resource catalog");
      const result = await runtime.handleCommand({ v: 1, id: "prepare", type: "mcp.content.prepare", sessionId, choiceId: catalog.contentReply.choices[0]!.id, arguments: {} }, port);
      if (!result || !("contentReply" in result) || !result.contentReply.ok || !("snapshot" in result.contentReply)) throw new Error("Missing resource preview");
      const prepared = result.contentReply.snapshot;
      await port.send({ v: 1, id: "steer", type: "run.steer", runId, text: "Explain the attachment", sessionId, contentIds: [prepared.id] });
      await port.send({ v: 1, id: "remove-later", type: "run.steer", sessionId, runId, text: "Remove this guidance later" });
      const pending = await loadMessageQueue(sessionId);
      expect(pending).toMatchObject([{ mode: "steer", content: [prepared] }, { mode: "steer" }]);
      resume.resolve();
      expect((await ended(taskId)).lastRun?.status).toBe("failed");
      await vi.waitFor(async () => expect((await runtime.getSnapshot()).runs).toEqual([]));
      const queue = pending.map(message => ({ ...message, mode: "follow-up" }));
      expect((await runtime.getSnapshot(hub.viewOf(port))).queue).toEqual(queue);
      expect(await loadMessageQueue(sessionId)).toEqual(queue);
      expect(provider.requests).toHaveLength(0);
      expect(port.received.findLast(event => event.type === "state.snapshot")?.payload).toMatchObject({ runs: [], queue });
      await port.send({ v: 1, id: "remove", type: "queue.remove", sessionId, messageId: pending[1]!.id });
      expect(await loadMessageQueue(sessionId)).toEqual([queue[0]]);
      await port.send({ v: 1, id: "send", type: "queue.send", sessionId, messageId: pending[0]!.id });
      expect((await getConversation(sessionId))!.items.filter(isTurnStart)).toMatchObject([{ id: pending[0]!.id, text: "Explain the attachment", content: [prepared] }]);
      expect(provider.requests).toHaveLength(1);
      expect(JSON.stringify(provider.requests)).toContain(prepared.text);
      expect(await loadMessageQueue(sessionId)).toEqual([]);
      expect(port.received.filter(event => event.type === "mcp.content.accepted")).toHaveLength(1);
    } finally { resume.resolve(); fail.mockRestore(); }
  });

  it("keeps scheduled help pending until a user response", async () => {
    const provider = new FakeProvider();
    scripted(provider, [[{ type: "tool.call", call: { id: "help", name: "request_user_help", arguments: { tab: "/agent-tabs/100/page.md", kind: "verification", reason: "Clear verification in the tab." } } }, { type: "turn.completed", replayState: null }], [{ type: "text.delta", delta: "Done." }, { type: "turn.completed", replayState: null }]]);
    const { runtime, advance, taskId, texts } = await setup(provider);
    advance(300_000); await runtime.handleAlarm(SCHEDULE_ALARM);
    await vi.waitFor(async () => expect((await runtime.getSnapshot()).runs[0]?.status).toBe("awaiting-help"));
    const active = (await runtime.getSnapshot()).runs[0]!;
    expect((await getScheduledTasks())[0]!.lastRun?.status).toBe("awaiting-help");
    expect(provider.requests).toHaveLength(1); expect(texts.at(-1)).toBe("!");
    await runtime.handleCommand({ v: 1, id: "done", type: "help.resolve", runId: active.runId, callId: "help", outcome: "done", note: "" });
    expect((await ended(taskId)).lastRun?.status).toBe("completed");
  });

  it("preserves confirm-writes MCP gates on unattended runs", async () => {
    const fake = fakeMcpServers({ tools: { notion: [{ name: "create-page", annotations: { readOnlyHint: false } }] } });
    const mcp = new McpConnections({ popup: approvingPopup(), fetcher: fake.fetcher });
    await mcp.connect("notion");
    const provider = new FakeProvider();
    scripted(provider, [[{ type: "tool.call", call: { id: "write", name: "mcp__notion__create-page", arguments: { title: "Draft" } } }, { type: "turn.completed", replayState: null }], [{ type: "text.delta", delta: "Denied." }, { type: "turn.completed", replayState: null }]]);
    const { runtime, advance, taskId } = await setup(provider, undefined, mcp);
    advance(300_000); await runtime.handleAlarm(SCHEDULE_ALARM);
    await vi.waitFor(async () => expect((await runtime.getSnapshot()).runs[0]?.pendingApproval?.mcp?.tool).toBe("create-page"));
    const active = (await runtime.getSnapshot()).runs[0]!;
    expect(fake.requests.some((request) => request.body.includes('"tools/call"'))).toBe(false);
    await runtime.handleCommand({ v: 1, id: "deny", type: "action.deny", runId: active.runId, callId: "write" });
    await ended(taskId);
    expect(fake.requests.some((request) => request.body.includes('"tools/call"'))).toBe(false);
  });

  it("runs two due tasks at once, each in its own results session", async () => {
    const { provider, release } = blockingProvider();
    const { runtime, advance, taskId } = await setup(provider);
    await runtime.handleAutomationRequest({ v: 1, id: "second", type: "automation.save", taskId: null, task: { ...draft, name: "Second task" } });
    advance(300_000); await runtime.handleAlarm(SCHEDULE_ALARM); await untilRequested(provider, 2);
    const tasks = await getScheduledTasks();
    expect(tasks.map((t) => t.lastTick?.status)).toEqual(["started", "started"]);
    expect(new Set(tasks.map((t) => t.sessionId)).size).toBe(2);
    expect((await runtime.getSnapshot()).runs).toHaveLength(2);
    release(); await ended(taskId); await ended(tasks[1]!.id);
  });

  it("pauses scheduled confirmation until the user responds and preserves ! priority", async () => {
    const provider = new FakeProvider();
    scripted(provider, [[
      { type: "tool.call", call: { id: "confirm", name: "request_action_confirmation", arguments: { title: "Send", message: "Send the draft?", artifact: "Draft" } } },
      { type: "tool.call", call: { id: "after", name: "browser_program", arguments: { source: 'return fs.write("/workspace/approved.txt", "approved");' } } },
      { type: "turn.completed", replayState: null },
    ], [{ type: "text.delta", delta: "Done." }, { type: "turn.completed", replayState: null }]]);
    const { runtime, advance, taskId, openId, badge, texts, shown } = await setup(provider);
    advance(300_000); await runtime.handleAlarm(SCHEDULE_ALARM);
    await vi.waitFor(async () => expect((await runtime.getSnapshot()).runs[0]?.status).toBe("awaiting-approval"));
    const active = (await runtime.getSnapshot()).runs[0]!;
    expect((await getScheduledTasks())[0]!.lastRun?.status).toBe("awaiting-approval");
    expect(await getOpenSessionId()).toBe(openId);
    expect(provider.requests).toHaveLength(1);
    badge.setResults(true); await tick(); expect(texts.at(-1)).toBe("!");
    expect(shown()).toBe(openId);
    await runtime.openAttentionSession(); expect(shown()).toBe(active.conversationId);
    await runtime.handleCommand({ v: 1, id: "approve", type: "action.approve", runId: active.runId, callId: "confirm" });
    const task = await ended(taskId);
    expect((await getConversation(task.sessionId!))!.items.some((item) => item.kind === "tool-result" && item.callId === "after" && item.result.ok)).toBe(true);
    expect(provider.requests).toHaveLength(2);
    expect(texts.at(-1)).toBe("•");
  });

  it("keeps Ask-memory policy as a pause in scheduled runs, and cancellation remains terminal", async () => {
    await browser.storage.local.set({ memorySettings: { version: 1, writes: "ask" } });
    const provider = new FakeProvider();
    scripted(provider, programRound('return fs.write("/memory/scheduled-note.md", "A note\\nBody");'));
    const { runtime, advance, taskId } = await setup(provider);
    advance(300_000); await runtime.handleAlarm(SCHEDULE_ALARM);
    await vi.waitFor(async () => expect((await runtime.getSnapshot()).runs[0]?.status).toBe("awaiting-approval"));
    const active = (await runtime.getSnapshot()).runs[0]!;
    expect(active.pendingApproval?.memory?.name).toBe("scheduled-note");
    expect(await listMemories()).toEqual([]);
    await runtime.handleCommand({ v: 1, id: "cancel", type: "run.cancel", runId: active.runId });
    expect((await ended(taskId)).lastRun?.status).toBe("cancelled");
    expect(await listMemories()).toEqual([]);
  });

  it("snapshots current skills/site notes/memory without changing the cache prefix", async () => {
    const provider = new FakeProvider();
    provider.script = [{ type: "text.delta", delta: "Done." }, { type: "turn.completed", replayState: null }];
    const { runtime, advance, taskId } = await setup(provider);
    const skill = { name: "scheduled", description: "Scheduled summary", body: "FIRST_SKILL" };
    await handleSkillsRequest({ v: 1, id: "skill", type: "skills.save", skill });
    await handleSiteNotesRequest({ v: 1, id: "note", type: "siteNotes.save", note: { origin: "https://example.test", includeSubdomains: false, text: "SITE_NOTE" } });
    await writeMemory({ name: "morning", description: "MEMORY_INDEX", body: "Memory body" }, { sessionId: "seed", runId: "seed", tainted: false });
    const original = (await getScheduledTasks())[0]!;
    await runtime.handleAutomationRequest({ v: 1, id: "edit", type: "automation.save", taskId, task: { ...taskDraft(original), prompt: "/scheduled check this page" } });
    advance(300_000); await runtime.handleAlarm(SCHEDULE_ALARM); const first = await ended(taskId);
    const user = (await getConversation(first.sessionId!))!.items.find(isTurnStart)!;
    expect(user.skill).toEqual(skill); expect(user.sites?.[0]?.text).toBe("SITE_NOTE");
    const input = provider.requests[0]!;
    expect(JSON.stringify(input.context.messages)).toContain("MEMORY_INDEX");
    expect(JSON.stringify(input.context.messages)).toContain("Scheduling source");
    expect(input.context.systemPrompt).not.toContain("SITE_NOTE");
    expect(input.context.systemPrompt).not.toContain("MEMORY_INDEX");
    await handleSkillsRequest({ v: 1, id: "edit-skill", type: "skills.save", skill: { ...skill, body: "SECOND_SKILL" } });
    advance(300_000); await runtime.handleAlarm(SCHEDULE_ALARM); await ended(taskId);
    const prompts = (await getConversation(first.sessionId!))!.items.filter(isTurnStart);
    expect(prompts[0]!.skill?.body).toBe("FIRST_SKILL"); expect(prompts[1]!.skill?.body).toBe("SECOND_SKILL");
    expect(provider.requests[1]!.context.systemPrompt).toEqual(input.context.systemPrompt);
  });

  it("session deletion, delete-all and retention disable schedules and remove result links", async () => {
    for (const mode of ["delete", "all", "retention"]) {
      const provider = new FakeProvider(); provider.script = [{ type: "turn.completed", replayState: null }];
      const { runtime, advance, taskId } = await setup(provider);
      advance(300_000); await runtime.handleAlarm(SCHEDULE_ALARM); const task = await ended(taskId);
      if (mode === "delete") await runtime.handleCommand({ v: 1, id: "delete", type: "session.delete", sessionId: task.sessionId!, closeAgentTabs: true });
      if (mode === "all") await runtime.handleHistoryRequest({ v: 1, id: "all", type: "history.deleteAll" });
      if (mode === "retention") { advance(8 * 24 * 60 * 60_000); await runtime.handleHistoryRequest({ v: 1, id: "retention", type: "history.retention.save", retention: "7d" }); }
      const response = await runtime.handleAutomationRequest({ v: 1, id: "list", type: "automation.get" });
      expect(response.ok && response.tasks.find((t) => t.id === taskId)).toMatchObject({ enabled: false, sessionId: null, lastRun: null, nextAt: null });
      advance(300_000); await runtime.handleAlarm(SCHEDULE_ALARM); expect(provider.requests).toHaveLength(1);
      runtime.dispose(); fakeBrowser.reset();
    }
  });

  it("notifications remain opt-in through the background, use generic text, and clicks select results", async () => {
    const create = vi.fn(async (id: string) => id);
    const openSidebar = vi.fn(); let clicked: ((id: string) => void) | undefined;
    let runtime!: BackgroundRuntime;
    const notifications = new RunNotifications({ api: { create, clear: async () => true, onClicked: { addListener: (cb) => { clicked = cb; }, removeListener: vi.fn() } }, openSidebar, selectSession: (id) => runtime.openResultsSession(id) });
    const provider = new FakeProvider(); provider.script = [{ type: "text.delta", delta: "PRIVATE_MODEL_TEXT" }, { type: "turn.completed", replayState: null }];
    const setupResult = await setup(provider, notifications); runtime = setupResult.runtime;
    expect(await getNotificationSettings()).toEqual({ version: 1, enabled: false });
    setupResult.advance(300_000); await runtime.handleAlarm(SCHEDULE_ALARM); await ended(setupResult.taskId);
    expect(create).not.toHaveBeenCalled();
    await runtime.handleAutomationRequest({ v: 1, id: "enable", type: "automation.notifications.save", enabled: true });
    setupResult.advance(300_000); await runtime.handleAlarm(SCHEDULE_ALARM); const task = await ended(setupResult.taskId);
    await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
    const wire = JSON.stringify(create.mock.calls); expect(wire).not.toContain("PRIVATE"); expect(wire).not.toContain("example.test"); expect(wire).not.toContain(draft.prompt);
    clicked!(create.mock.calls[0]![0]); expect(openSidebar).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(setupResult.shown()).toBe(task.sessionId));
    await runtime.handleAutomationRequest({ v: 1, id: "disable", type: "automation.notifications.save", enabled: false });
    expect(await getNotificationSettings()).toEqual({ version: 1, enabled: false });
  });
});

describe("BackgroundRuntime: selected MCP content", () => {
  const answer: ScriptedProviderEvent[] = [{ type: "text.delta", delta: "Done." }, { type: "turn.completed", replayState: null }];
  const ask = (id = "ask-1", text = "Selected source text") => buildAskContext("selection", { selectionText: text }, { id: 1, url: "http://127.0.0.1:4173/agent-page.html", title: "Source page" }, id, 1)!;
  /** Hold the real queue/message write, not the runtime's admission helpers. */
  function holdAdmission(sessionId: string, text: string, reject: boolean) {
    const writing = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const originalSet = browser.storage.local.set.bind(browser.storage.local);
    let held = false;
    const spy = vi.spyOn(browser.storage.local, "set").mockImplementation(async items => {
      const records = items as Record<string, unknown>;
      const queue = records[`queue:${sessionId}`] as { messages?: Array<{ text: string }> } | undefined;
      const chunk = records[`conversation:${sessionId}:items:0`] as { items?: ConversationItem[] } | undefined;
      if (!held && (queue?.messages?.some(item => item.text === text) || chunk?.items?.some(item => item.kind === "message" && item.role === "user" && item.text === text))) {
        held = true; writing.resolve(); await resume.promise;
        if (reject) throw new Error("private storage error");
      }
      await originalSet(items);
    });
    return { writing: writing.promise, resume: () => resume.resolve(), restore: () => spy.mockRestore() };
  }
  async function fixture(provider = new FakeProvider(), tabControllerFactory = unsupportedPageTabControllerFactory) {
    const remote = { text: "Original remote snapshot" };
    const fake = fakeMcpServers({ capabilities: { tools: {}, prompts: {}, resources: {} }, content: (_server, method) => {
      if (method === "prompts/list") return { prompts: [{ name: "summarize", arguments: [{ name: "topic", required: true }] }] };
      if (method === "resources/list") return { resources: [{ name: "Roadmap", uri: "internal://roadmap" }] };
      if (method === "resources/read") return { contents: [{ uri: "internal://roadmap", text: remote.text }] };
      return { messages: [{ role: "system", content: { type: "text", text: remote.text } }] };
    } });
    const mcp = new McpConnections({ fetcher: fake.fetcher, popup: approvingPopup() });
    await mcp.connect("notion");
    const hub = new SidebarHub();
    const runtime = new BackgroundRuntime(hub, { provider, mcp, tabControllerFactory });
    hub.delegate = runtime;
    // The sidebar of window 1, showing the fallback chat.
    const owner = await attachView(hub, fakePort());
    const sessionId = (await runtime.getSnapshot()).conversation.id;
    const send = async (command: Record<string, unknown>, sender: object = owner) => runtime.handleCommand({ v: 1, id: crypto.randomUUID(), ...await inOpenChat(command) } as SidebarCommand, sender);
    const prepare = async (kind: "prompt" | "resource" = "prompt", sender = owner) => {
      const list = await send({ type: "mcp.content.list", kind, sessionId }, sender);
      if (!list || !("contentReply" in list) || !list.contentReply.ok || !("choices" in list.contentReply)) throw new Error("Missing catalog");
      const result = await send({ type: "mcp.content.prepare", sessionId, choiceId: list.contentReply.choices[0]!.id, arguments: { topic: "planning" } }, sender);
      if (!result || !("contentReply" in result) || !result.contentReply.ok || !("snapshot" in result.contentReply)) throw new Error("Missing snapshot");
      return result.contentReply.snapshot;
    };
    /** What window 1's sidebar is shown: the chat, and that window's Ask chip. */
    const snapshot = () => runtime.getSnapshot(hub.viewOf(owner));
    /** The one-shot notice of the last snapshot window 1's sidebar was sent. */
    const notice = () => owner.received.findLast((event) => event.type === "state.snapshot")?.payload.notice;
    return { runtime, mcp, hub, provider, remote, sessionId, send, prepare, owner, snapshot, notice };
  }

  it("settles an accepted second-sidebar steer when the initial message cannot be saved after capture", async () => {
    await saveOpenAICredential("sk-test");
    const controller = supportedPageTabControllerFactory();
    const capture = controller.captureActivePage.bind(controller);
    const capturing = Promise.withResolvers<void>();
    const resumeCapture = Promise.withResolvers<void>();
    const heldCapture = vi.spyOn(controller, "captureActivePage").mockImplementationOnce(async () => {
      capturing.resolve(); await resumeCapture.promise;
      return capture();
    });
    const f = await fixture(undefined, () => controller);
    f.hub.delegate = f.runtime;
    f.provider.script = answer;
    const first = fakePort(); await attachView(f.hub, first);
    const originalSet = browser.storage.local.set.bind(browser.storage.local);
    const fail = vi.spyOn(browser.storage.local, "set").mockImplementation(async items => {
      const chunk = (items as Record<string, unknown>)[`conversation:${f.sessionId}:items:0`] as { items?: ConversationItem[] } | undefined;
      if (chunk?.items?.some(item => item.kind === "message" && item.role === "user" && item.text === "Start")) throw new Error("private storage error");
      await originalSet(items);
    });
    const starting = first.send({ v: 1, id: "start", type: "run.start", sessionId: await fallbackId(), prompt: "Start" });
    try {
      await capturing.promise;
      const second = fakePort(); await attachView(f.hub, second);
      await second.send({ v: 1, id: "subscribe", type: "state.subscribe", lastSeq: null });
      const runId = (await f.snapshot()).runs[0]!.runId;
      const prepared = await f.prepare("resource", second);
      await second.send({ v: 1, id: "steer", type: "run.steer", runId, text: "Explain", sessionId: f.sessionId, contentIds: [prepared.id] });
      const [pending] = await loadMessageQueue(f.sessionId);
      expect(pending).toMatchObject({ mode: "steer", content: [prepared] });
      resumeCapture.resolve(); await starting;
      const snapshot = await f.snapshot();
      expect(snapshot.runs).toEqual([]);
      expect(snapshot.queue).toEqual([{ ...pending, mode: "follow-up" }]);
      expect(await loadMessageQueue(f.sessionId)).toEqual(snapshot.queue);
      expect(f.provider.requests).toHaveLength(0);
      const idle = second.received.findLast(event => event.type === "state.snapshot");
      expect(idle?.payload).toMatchObject({ runs: [], queue: snapshot.queue });
      fail.mockRestore();
      await second.send({ v: 1, id: "send", type: "queue.send", sessionId: f.sessionId, messageId: pending!.id });
      expect((await getConversation(f.sessionId))!.items.filter(isTurnStart)).toMatchObject([{ id: pending!.id, text: "Explain", content: [prepared] }]);
      expect(await loadMessageQueue(f.sessionId)).toEqual([]);
      expect(second.received.filter(event => event.type === "mcp.content.accepted")).toHaveLength(1);
    } finally {
      resumeCapture.resolve(); fail.mockRestore(); heldCapture.mockRestore();
      await starting;
    }
  });

  it("keeps failed-send chips available, refuses other sidebars/session and duplicate sends, and replays exact bytes after disconnect", async () => {
    const f = await fixture();
    await f.send({ type: "run.start", prompt: "/mcp:notion:summarize" });
    expect(f.notice()).toContain("prepare its preview");
    const prepared = await f.prepare();
    const command = { type: "run.start", prompt: "/mcp:notion:summarize", sessionId: f.sessionId, contentIds: [prepared.id] };
    // Another window's sidebar showing the same chat.
    await f.send(command, await attachView(f.hub, fakePort(), 2));
    expect(f.notice()).toContain("no longer available");
    await f.send(command);
    expect(f.provider.requests).toHaveLength(0); // No provider credential; preparation survives.
    await saveOpenAICredential("sk-test");
    f.provider.script = () => ({ [Symbol.asyncIterator]: async function* () { throw new ProviderStreamError("Try again", "NETWORK"); } });
    await f.send(command);
    const originalInput = JSON.stringify(f.provider.requests[0]!.context.messages);
    expect(originalInput).toContain("Original remote snapshot");
    expect(f.provider.requests[0]!.context.systemPrompt).not.toContain("Original remote snapshot");
    await f.mcp.disconnect("notion");
    f.remote.text = "Remote replacement";
    f.provider.script = answer;
    await f.send({ type: "run.retry" });
    expect(JSON.stringify(f.provider.requests[1]!.context.messages)).toBe(originalInput);
    await f.send(command);
    expect(f.provider.requests).toHaveLength(2);
    expect((await getConversation(f.sessionId))!.items.filter(i => i.kind === "message" && i.role === "user")).toHaveLength(1);
    const exported = await f.runtime.handleCommand({ v: 1, id: "export", type: "context.export", sessionId: f.sessionId });
    expect(exported!.markdown).toContain("Original remote snapshot");
    expect(exported!.markdown).not.toContain("Remote replacement");
    const report = await f.runtime.handleProblemReportRequest({ v: 1, id: "metadata", type: "problemReport.export", sessionId: f.sessionId });
    expect(report.ok).toBe(true);
    expect(JSON.stringify(report)).not.toMatch(/Original remote snapshot|Remote replacement|summarize|mcp:notion/);
  });

  it("taints first-turn memory reads and accepts no MCP write/effect merely for selecting content", async () => {
    await saveOpenAICredential("sk-test");
    const f = await fixture();
    const prepared = await f.prepare("resource");
    let round = 0;
    f.provider.script = () => ({ [Symbol.asyncIterator]: async function* () {
      if (round++ === 0) {
        yield { type: "tool.call", call: { id: "save", name: "browser_program", arguments: { source: 'fs.write("/memory/content.md", "Selected content\\nDurable useful detail");' } } } as ScriptedProviderEvent;
        yield { type: "turn.completed", replayState: null } as ScriptedProviderEvent;
      } else throw new ProviderStreamError("Try again", "NETWORK");
    } });
    await f.send({ type: "run.start", prompt: "Explain this", sessionId: f.sessionId, contentIds: [prepared.id] });
    expect((await listMemories())[0]?.provenance).toMatchObject({ tainted: true });
    f.provider.script = answer;
    await f.send({ type: "run.retry" });
    expect(f.provider.requests.length).toBeGreaterThanOrEqual(3);
    expect((await getConversation(f.sessionId))!.items.filter(i => i.kind === "tool-call").every(i => !i.call.mcp)).toBe(true);
  });

  it.each(["follow-up", "steer"] as const)("preserves accepted %s snapshots through refresh, persistence and delivery", async mode => {
    await saveOpenAICredential("sk-test");
    const f = await fixture();
    const gate = Promise.withResolvers<void>();
    let round = 0;
    f.provider.script = () => ({ [Symbol.asyncIterator]: async function* () {
      const current = round++;
      if (current === 0) { await gate.promise; yield* answer; }
      else if (current === 1) {
        yield { type: "tool.call", call: { id: "save", name: "browser_program", arguments: { source: 'fs.write("/memory/content.md", "Selected content\\nDurable useful detail");' } } } as ScriptedProviderEvent;
        yield { type: "turn.completed", replayState: null } as ScriptedProviderEvent;
      } else yield* answer;
    } });
    const running = f.send({ type: "run.start", prompt: "Start" });
    await untilRequested(f.provider);
    const prepared = await f.prepare();
    const runId = (await f.snapshot()).runs[0]!.runId;
    const command = { type: mode === "steer" ? "run.steer" : "run.start", runId, prompt: "Explain", text: "Explain", sessionId: f.sessionId, contentIds: [prepared.id] };
    await Promise.all([f.send(command), f.send(command)]);
    expect((await loadMessageQueue(f.sessionId))).toHaveLength(1);
    expect((await loadMessageQueue(f.sessionId))[0]!.content).toEqual([prepared]);
    f.remote.text = "Remote replacement";
    await f.mcp.refresh("notion");
    gate.resolve();
    await running;
    await vi.waitFor(async () => expect((await f.snapshot()).runs).toEqual([]));
    expect(f.provider.requests).toHaveLength(3);
    expect(JSON.stringify(f.provider.requests[1]!.context.messages)).toContain("Original remote snapshot");
    expect(JSON.stringify(f.provider.requests[1]!.context.messages)).not.toContain("Remote replacement");
    expect((await listMemories())[0]?.provenance).toMatchObject({ tainted: true });
    expect((await getConversation(f.sessionId))!.items.find(i => i.kind === "message" && i.role === "user" && i.text === "Explain")).toMatchObject({ content: [prepared], ...(mode === "steer" ? { delivery: "steer" } : {}) });
  });

  it.each(["removal", "delivery", "settlement"] as const)("serializes %s while attachment acceptance is persisting without resurrecting queued messages", async mode => {
    await saveOpenAICredential("sk-test");
    const f = await fixture();
    const observer = fakePort(); await attachView(f.hub, observer);
    const firstRound = Promise.withResolvers<void>();
    const secondRound = Promise.withResolvers<void>();
    let round = 0;
    f.provider.script = () => ({ [Symbol.asyncIterator]: async function* () {
      const current = round++;
      if (current === 0) await firstRound.promise;
      if (current === 1 && mode === "delivery") await secondRound.promise;
      yield* answer;
    } });
    const running = f.send({ type: "run.start", prompt: "Start" });
    await untilRequested(f.provider);
    const runId = (await f.snapshot()).runs[0]!.runId;
    await f.send(mode === "removal" ? { type: "run.start", prompt: "A" } : { type: "run.steer", runId, text: "A" });
    const a = (await loadMessageQueue(f.sessionId))[0]!;
    const prepared = await f.prepare("resource");
    const writing = Promise.withResolvers<void>();
    const resumeWrite = Promise.withResolvers<void>();
    const originalSet = browser.storage.local.set.bind(browser.storage.local);
    let held = false;
    const spy = vi.spyOn(browser.storage.local, "set").mockImplementation(async items => {
      const queue = (items as Record<string, unknown>)[`queue:${f.sessionId}`] as { messages?: Array<{ content?: Array<{ id: string }> }> } | undefined;
      if (!held && queue?.messages?.some(message => message.content?.some(item => item.id === prepared.id))) {
        held = true; writing.resolve(); await resumeWrite.promise;
      }
      await originalSet(items);
    });
    const accepting = f.send({ type: "run.start", prompt: "B", sessionId: f.sessionId, contentIds: [prepared.id] });
    try {
      await writing.promise;
      let removing: Promise<unknown> | undefined;
      if (mode === "removal") removing = f.send({ type: "queue.remove", sessionId: f.sessionId, messageId: a.id }, await attachView(f.hub, fakePort(), 2));
      else if (mode === "delivery") {
        firstRound.resolve();
        await vi.waitFor(async () => expect((await getConversation(f.sessionId))!.items.some(item => item.id === a.id && item.kind === "message" && item.role === "user" && item.delivery === "steer")).toBe(true));
      } else {
        await f.send({ type: "run.cancel", runId });
        firstRound.resolve();
        await vi.waitFor(async () => expect((await f.snapshot()).runs).toEqual([]));
      }
      // Let the competing command/delivery reach the held acceptance boundary.
      await tick();
      resumeWrite.resolve();
      await accepting;
      await removing;
      if (mode === "settlement") await running;
      const expected = mode === "settlement" ? ["A", "B"] : ["B"];
      await vi.waitFor(async () => expect((await f.snapshot()).queue.map(message => message.text)).toEqual(expected));
      await vi.waitFor(async () => expect((await loadMessageQueue(f.sessionId)).map(message => message.text)).toEqual(expected));
      if (mode === "delivery") {
        await vi.waitFor(() => expect(observer.received.some(event => event.type === "steer.delivered" && event.payload.item.id === a.id)).toBe(true));
        const delivery = observer.received.findIndex(event => event.type === "steer.delivered" && event.payload.item.id === a.id);
        const updates = observer.received.slice(delivery + 1).filter(event => event.type === "queue.changed");
        expect(updates.every(event => !event.payload.messages.some(message => message.id === a.id))).toBe(true);
      }
      expect((await loadMessageQueue(f.sessionId)).every(message => message.mode === "follow-up")).toBe(true);
      firstRound.resolve(); secondRound.resolve();
      await running;
      if (mode === "settlement") await f.send({ type: "queue.send", sessionId: f.sessionId, messageId: a.id });
      await vi.waitFor(async () => expect((await f.snapshot()).runs).toEqual([]));
      const users = (await getConversation(f.sessionId))!.items.filter(item => item.kind === "message" && item.role === "user");
      expect(users.filter(item => item.text === "A")).toHaveLength(mode === "removal" ? 0 : 1);
      expect(users.filter(item => item.text === "B")).toHaveLength(1);
      expect(await loadMessageQueue(f.sessionId)).toEqual([]);
    } finally {
      resumeWrite.resolve(); firstRound.resolve(); secondRound.resolve(); spy.mockRestore();
      await accepting; await running;
    }
  });

  it.each([
    { mode: "initial", withContent: true },
    { mode: "follow-up", withContent: true },
    { mode: "steer", withContent: true },
    { mode: "follow-up", withContent: false },
  ] as const)("retains $mode drafts when persistence fails, then accepts them exactly once (MCP: $withContent)", async ({ mode, withContent }) => {
    await saveOpenAICredential("sk-test");
    const f = await fixture();
    const first = fakePort(); const second = fakePort();
    await attachView(f.hub, first); await attachView(f.hub, second);
    const gate = Promise.withResolvers<void>();
    let round = 0;
    f.provider.script = () => ({ [Symbol.asyncIterator]: async function* () { if (mode !== "initial" && round++ === 0) await gate.promise; yield* answer; } });
    const running = mode === "initial" ? Promise.resolve() : f.send({ type: "run.start", prompt: "Start" });
    if (mode !== "initial") await untilRequested(f.provider);
    const prepared = withContent ? await f.prepare("prompt", first) : undefined;
    const competing = withContent ? await f.prepare("resource", second) : undefined;
    const source = ask(); f.runtime.setAsk(source, 1);
    const runId = (await f.snapshot()).runs[0]?.runId;
    const command = { type: mode === "steer" ? "run.steer" : "run.start", runId, prompt: "Explain", text: "Explain", askId: source.id, sessionId: f.sessionId, contentIds: prepared ? [prepared.id] : undefined };
    const competingCommand = { ...command, contentIds: competing ? [competing.id] : undefined };
    const expected = { ask: { ...source, path: "/tabs/1/page.md" }, ...(prepared ? { content: [prepared] } : {}) };
    const held = holdAdmission(f.sessionId, "Explain", true);
    const sending = f.send(command, first);
    try {
      await held.writing;
      const visibleWhileSaving = first.received.filter(event => event.type === "ask.changed").at(-1)?.payload;
      // A distinct capability in a second sidebar cannot admit the same Ask twice.
      const competingSend = f.send(competingCommand, second);
      await tick();
      held.resume(); await Promise.all([sending, competingSend]);
      expect(visibleWhileSaving).toEqual({ ask: source });
      expect((await f.snapshot()).ask).toEqual(source);
      expect((await f.snapshot()).queue).toEqual([]);
      expect(await loadMessageQueue(f.sessionId)).toEqual([]);
      expect(first.received.some(event => event.type === "mcp.content.accepted")).toBe(false);
      expect(f.provider.requests).toHaveLength(mode === "initial" ? 0 : 1);
      held.restore();
      await Promise.all([f.send(command, first), f.send(command, first)]);
      await f.send(competingCommand, second);
      expect((await f.snapshot()).ask).toBeNull();
      if (mode !== "initial") expect((await loadMessageQueue(f.sessionId))).toMatchObject([expected]);
      gate.resolve(); await running;
      await vi.waitFor(async () => {
        const snapshot = await f.snapshot();
        expect(snapshot.runs).toEqual([]); expect(snapshot.queue).toEqual([]);
      });
      const users = (await getConversation(f.sessionId))!.items.filter(item => item.kind === "message" && item.role === "user" && item.text === "Explain");
      expect(users).toMatchObject([expected]);
      expect(first.received.filter(event => event.type === "mcp.content.accepted")).toHaveLength(withContent ? 1 : 0);
      expect(first.received.filter(event => event.type === "ask.changed" && event.payload.ask === null)).toHaveLength(1);
      expect(second.received.some(event => event.type === "mcp.content.accepted")).toBe(false);
    } finally {
      held.resume(); held.restore(); gate.resolve();
      await sending; await running;
    }
  });

  it.each([
    { mode: "initial", change: "replace", reject: false },
    { mode: "follow-up", change: "replace", reject: true },
    { mode: "steer", change: "dismiss", reject: true },
  ] as const)("preserves a concurrent Ask $change during $mode admission (rejected: $reject)", async ({ mode, change, reject }) => {
    await saveOpenAICredential("sk-test");
    const f = await fixture();
    const gate = Promise.withResolvers<void>();
    let round = 0;
    f.provider.script = () => ({ [Symbol.asyncIterator]: async function* () { if (mode !== "initial" && round++ === 0) await gate.promise; yield* answer; } });
    const running = mode === "initial" ? Promise.resolve() : f.send({ type: "run.start", prompt: "Start" });
    if (mode !== "initial") await untilRequested(f.provider);
    const prepared = await f.prepare();
    f.runtime.setAsk(ask(), 1);
    const runId = (await f.snapshot()).runs[0]?.runId;
    const held = holdAdmission(f.sessionId, "Explain", reject);
    const sending = f.send({ type: mode === "steer" ? "run.steer" : "run.start", runId, prompt: "Explain", text: "Explain", askId: "ask-1", sessionId: f.sessionId, contentIds: [prepared.id] });
    try {
      await held.writing;
      if (change === "replace") f.runtime.setAsk(ask("newer", "New menu gesture"), 1);
      else await f.send({ type: "ask.dismiss", askId: "ask-1" });
      held.resume(); await sending;
      expect((await f.snapshot()).ask).toEqual(change === "replace" ? ask("newer", "New menu gesture") : null);
      const users = (await getConversation(f.sessionId))!.items.filter(item => item.kind === "message" && item.role === "user" && item.text === "Explain");
      expect(users).toMatchObject(reject ? [] : [{ ask: { ...ask(), path: "/tabs/1/page.md" }, content: [prepared] }]);
    } finally {
      held.resume(); held.restore(); gate.resolve();
      await sending; await running;
    }
  });

  it("refuses stale preparation after session switch or connection refresh and accepts only native sidebar senders", async () => {
    const f = await fixture();
    const prepared = await f.prepare();
    await f.mcp.refresh("notion");
    await f.send({ type: "run.start", prompt: "Explain", sessionId: f.sessionId, contentIds: [prepared.id] });
    expect(f.notice()).toContain("disconnected");
    await f.send({ type: "session.open", sessionId: (await createSession()).id });
    await f.send({ type: "run.start", prompt: "Explain", sessionId: f.sessionId, contentIds: [prepared.id] });
    expect(f.notice()).toContain("chat changed");
    const port = fakePort();
    Object.assign(port, { sender: { id: browser.runtime.id, url: "https://example.com/" } });
    await attachView(f.hub, port);
    await port.send({ v: 1, id: "read", type: "mcp.content.list", kind: "resource", sessionId: f.sessionId });
    expect(port.received).toHaveLength(0);
    expect(f.provider.requests).toHaveLength(0);
  });
});

describe("user-tab leases", () => {
  it("leaves out an attached page another run holds, says so on the turn, and releases the run's own leases when it ends", async () => {
    await saveOpenAICredential("sk-test");
    const hub = new SidebarHub();
    const provider = new FakeProvider();
    const workspace = new WorkspaceState();
    workspace.acquireLease(1, "other-run");
    const runtime = new BackgroundRuntime(hub, { provider, tabControllerFactory: supportedPageTabControllerFactory, workspace });
    hub.delegate = runtime;

    scripted(provider, programRound('return fs.read("/tabs/1/page.md");'));
    await runtime.handleCommand({ v: 1, id: "run", type: "run.start", sessionId: await fallbackId(), prompt: "What is this?" });
    const first = JSON.stringify(provider.requests[0]?.context.messages);
    expect(first).toContain("The user is looking at tab /tabs/1/page.md, but another bside chat is using it");
    expect(first).not.toContain("Orchid launch");
    expect(modelInput(provider)).toContain("TAB_IN_USE");
    expect(modelInput(provider)).not.toContain("Orchid launch");
    const user = (await openConversation()).items.find((item) => item.kind === "message" && item.role === "user");
    expect(user).toMatchObject({ context: null });
    // The other run's lease is untouched by this run's end.
    expect(workspace.leases.get(1)).toBe("other-run");

    workspace.releaseRunLeases("other-run");
    scripted(provider, programRound('return fs.read("/tabs/1/page.md");'));
    const before = provider.requests.length;
    await runtime.handleCommand({ v: 1, id: "run2", type: "run.start", sessionId: await fallbackId(), prompt: "And now?" });
    expect(JSON.stringify(provider.requests[before]?.context.messages)).toContain("The user is looking at tab /tabs/1/page.md (list mounts");
    expect(modelInput(provider)).toContain("Orchid launch");
    // Attaching and reading took the lease; the run's end released it.
    expect(workspace.leases.size).toBe(0);
  });
});

describe("BackgroundRuntime: concurrent runs", () => {
  /** A scripted round's steps: events, gates (promises) it waits on (or cancellation), and errors it throws. */
  type Step = ScriptedProviderEvent | Promise<void> | Error;
  const done: ScriptedProviderEvent = { type: "turn.completed", replayState: null };
  const delta = (text: string): ScriptedProviderEvent => ({ type: "text.delta", delta: text });
  const answer = (text: string): Step[] => [delta(text), done];
  const confirm: ScriptedProviderEvent = { type: "tool.call", call: { id: "confirm", name: "request_action_confirmation", arguments: { title: "Send", message: "Send it?", artifact: "Draft" } } };
  const read: ScriptedProviderEvent = { type: "tool.call", call: { id: "read", name: "browser_program", arguments: { source: 'return fs.read("/tabs/1/page.md");' } } };

  /** Answers each session from its own rounds, so two runs' streams can be interleaved at will. */
  class RoutedProvider extends FakeProvider {
    bySession = new Map<string, Step[][]>();
    override streamTurn(request: ProviderTurnRequest, _auth: ProviderAuth, signal: AbortSignal) {
      this.requests.push(splitSystemMessage(request));
      const steps = this.bySession.get(request.sessionId ?? "")?.shift() ?? answer("Extra.");
      return toPiStream({ [Symbol.asyncIterator]: async function* () {
        for (const step of steps) {
          if (step instanceof Error) throw step;
          if (!(step instanceof Promise)) { yield step; continue; }
          await new Promise<void>((resolve, reject) => {
            void step.then(resolve);
            signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
          });
        }
      } }, signal);
    }
  }

  async function setup(options: { tabControllerFactory?: () => TabController; workspace?: WorkspaceState } = {}) {
    await saveOpenAICredential("sk-test");
    const hub = new SidebarHub();
    const provider = new RoutedProvider();
    const runtime = new BackgroundRuntime(hub, { provider, tabControllerFactory: options.tabControllerFactory ?? unsupportedPageTabControllerFactory, workspace: options.workspace });
    hub.delegate = runtime;
    const port = fakePort();
    await attachView(hub, port);
    const send = async (command: Record<string, unknown>) => runtime.handleCommand({ v: 1, id: crypto.randomUUID(), ...await inOpenChat(command) } as SidebarCommand);
    const open = async () => (await runtime.getSnapshot()).conversation.id;
    const runIn = async (sessionId: string) => (await runtime.getSnapshot()).runs.find((run) => run.conversationId === sessionId);
    /** Starts a run in a new chat (or the empty open one) with these rounds; returns once the run reached the provider. */
    const startChat = async (prompt: string, rounds: Step[][]) => {
      await send({ type: "session.create" });
      const sessionId = await open();
      provider.bySession.set(sessionId, rounds);
      const before = provider.requests.length;
      const finished = send({ type: "run.start", prompt });
      await untilRequested(provider, before + 1);
      // From its event, since a quick run may already have ended.
      const runId = port.received.findLast((event) => event.type === "run.started" && event.conversationId === sessionId)!.runId!;
      return { sessionId, finished, runId };
    };
    return { runtime, provider, port, send, open, runIn, startChat };
  }

  const texts = (items: ConversationItem[]) => items.flatMap((item) => item.kind === "message" ? [`${item.role}:${item.text}`] : []);
  const itemsOf = async (sessionId: string) => (await getConversation(sessionId))!.items;

  it("runs two chats at once with interleaved streams, each writing only its own transcript", async () => {
    const { provider, port, runIn, startChat } = await setup();
    const gateA = Promise.withResolvers<void>();
    const gateB = Promise.withResolvers<void>();
    const a = await startChat("Task A", [[delta("A1 "), gateA.promise, delta("A2"), done]]);
    await vi.waitFor(async () => expect((await runIn(a.sessionId))?.partialAssistantText).toBe("A1 "));
    const b = await startChat("Task B", [[delta("B1 "), gateB.promise, delta("B2"), done]]);
    await vi.waitFor(async () => expect((await runIn(b.sessionId))?.partialAssistantText).toBe("B1 "));
    expect(a.sessionId).not.toBe(b.sessionId);

    // B finishes first while A is still streaming.
    gateB.resolve();
    await b.finished;
    expect(await runIn(b.sessionId)).toBeUndefined();
    expect(await runIn(a.sessionId)).toMatchObject({ runId: a.runId, partialAssistantText: "A1 " });
    gateA.resolve();
    await a.finished;

    expect(texts(await itemsOf(a.sessionId))).toEqual(["user:Task A", "assistant:A1 A2"]);
    expect(texts(await itemsOf(b.sessionId))).toEqual(["user:Task B", "assistant:B1 B2"]);
    expect(provider.requests.map((request) => request.sessionId)).toEqual([a.sessionId, b.sessionId]);
    expect(JSON.stringify(provider.requests[1]!.context.messages)).not.toContain("Task A");
    // Each run's events name its own chat and carry its own text.
    for (const { runId, sessionId, text } of [{ ...a, text: "A1 A2" }, { ...b, text: "B1 B2" }]) {
      const events = port.received.filter((event) => event.runId === runId);
      expect(new Set(events.map((event) => event.conversationId))).toEqual(new Set([sessionId]));
      expect(events.flatMap((event) => event.type === "assistant.delta" ? [event.payload.delta] : []).join("")).toBe(text);
      expect(events.at(-1)?.type).toBe("run.completed");
    }
  });

  it("routes a steer and follow-ups to the run of the chat they were sent in", async () => {
    const { provider, send, open, runIn, startChat, runtime } = await setup();
    const gateA = Promise.withResolvers<void>();
    const gateB = Promise.withResolvers<void>();
    const a = await startChat("Task A", [[gateA.promise, ...answer("A done.")], answer("A follow-up done.")]);
    const b = await startChat("Task B", [[gateB.promise, ...answer("B done.")], answer("B steered."), answer("B follow-up done.")]);

    // B is on screen: its steer and follow-up wait in B's queue only.
    await send({ type: "run.steer", runId: b.runId, text: "Use tab 2" });
    await send({ type: "run.start", prompt: "More B" });
    expect((await runtime.getSnapshot()).queue.map((message) => `${message.mode}:${message.text}`)).toEqual(["steer:Use tab 2", "follow-up:More B"]);
    // Opening A and sending there queues for A's run, not B's.
    await send({ type: "session.open", sessionId: a.sessionId });
    expect(await open()).toBe(a.sessionId);
    await send({ type: "run.start", prompt: "More A" });
    expect((await loadMessageQueue(a.sessionId)).map((message) => message.text)).toEqual(["More A"]);
    expect((await loadMessageQueue(b.sessionId)).map((message) => message.text)).toEqual(["Use tab 2", "More B"]);
    expect((await runIn(a.sessionId))?.runId).toBe(a.runId);

    gateB.resolve();
    await b.finished;
    gateA.resolve();
    await a.finished;
    await vi.waitFor(async () => expect((await runtime.getSnapshot()).runs).toEqual([]));
    expect(texts(await itemsOf(a.sessionId))).toEqual(["user:Task A", "assistant:A done.", "user:More A", "assistant:A follow-up done."]);
    expect(texts(await itemsOf(b.sessionId))).toEqual(["user:Task B", "assistant:B done.", "user:Use tab 2", "assistant:B steered.", "user:More B", "assistant:B follow-up done."]);
    expect((await itemsOf(b.sessionId)).find((item) => item.kind === "message" && item.text === "Use tab 2")).toMatchObject({ delivery: "steer" });
    expect(JSON.stringify(provider.requests.filter((request) => request.sessionId === a.sessionId).map((request) => request.context.messages))).not.toMatch(/Use tab 2|More B/);
  });

  it("cancels or approves one run without touching the other", async () => {
    const { send, runIn, startChat } = await setup();
    const a = await startChat("Send the draft", [[confirm, done], answer("Sent.")]);
    await vi.waitFor(async () => expect((await runIn(a.sessionId))?.status).toBe("awaiting-approval"));
    const b = await startChat("Long task", [[delta("Working"), Promise.withResolvers<void>().promise]]);

    // A command naming B's run never resolves A's confirmation.
    await send({ type: "action.approve", runId: b.runId, callId: "confirm" });
    expect(await runIn(a.sessionId)).toMatchObject({ status: "awaiting-approval", pendingApproval: { call: { id: "confirm" } } });
    await send({ type: "run.cancel", runId: b.runId });
    await b.finished;
    expect(await runIn(b.sessionId)).toBeUndefined();
    expect(await runIn(a.sessionId)).toMatchObject({ status: "awaiting-approval" });
    expect(texts(await itemsOf(b.sessionId))).toEqual(["user:Long task", expect.stringContaining("assistant:Working")]);

    await send({ type: "action.approve", runId: a.runId, callId: "confirm" });
    await a.finished;
    expect(texts(await itemsOf(a.sessionId))).toEqual(["user:Send the draft", "assistant:Sent."]);
  });

  it("queues a second run.start in a busy chat while another chat also runs", async () => {
    const { provider, send, runtime, startChat } = await setup();
    const gate = Promise.withResolvers<void>();
    const a = await startChat("Task A", [[gate.promise, ...answer("A done.")]]);
    const b = await startChat("Task B", [[gate.promise, ...answer("B done.")], answer("Again done.")]);
    await send({ type: "run.start", prompt: "Again" });
    const snapshot = await runtime.getSnapshot();
    expect(snapshot.runs.map((run) => run.conversationId).sort()).toEqual([a.sessionId, b.sessionId].sort());
    expect(snapshot.queue.map((message) => `${message.mode}:${message.text}`)).toEqual(["follow-up:Again"]);
    expect(snapshot.conversation.items.filter(isTurnStart)).toHaveLength(1);
    expect(await loadMessageQueue(a.sessionId)).toEqual([]);
    expect(provider.requests).toHaveLength(2);
    gate.resolve();
    await Promise.all([a.finished, b.finished]);
    await vi.waitFor(async () => expect((await runtime.getSnapshot()).runs).toEqual([]));
    expect(texts(await itemsOf(b.sessionId))).toEqual(["user:Task B", "assistant:B done.", "user:Again", "assistant:Again done."]);
  });

  it("claims one slot for a racing double start or double retry in one chat while another chat runs", async () => {
    const { provider, send, open, runtime, startChat } = await setup();
    const gate = Promise.withResolvers<void>();
    const a = await startChat("Task A", [[gate.promise, ...answer("A done.")]]);
    await send({ type: "session.create" });
    const b = await open();
    provider.bySession.set(b, [answer("X done."), answer("Y done.")]);
    // Both fired before yielding to the event loop at all: the second waits as a follow-up.
    await Promise.all([send({ type: "run.start", prompt: "X" }), send({ type: "run.start", prompt: "Y" })]);
    await vi.waitFor(async () => expect(texts(await itemsOf(b))).toEqual(["user:X", "assistant:X done.", "user:Y", "assistant:Y done."]));

    // A failed turn retried twice at once runs once.
    await vi.waitFor(async () => expect((await runtime.getSnapshot()).runs).toHaveLength(1));
    await send({ type: "session.create" });
    const c = await open();
    provider.bySession.set(c, [[new ProviderStreamError("Rate limited.", "RATE_LIMIT")], answer("Recovered."), answer("Twice?")]);
    await send({ type: "run.start", prompt: "Flaky" });
    const before = provider.requests.length;
    await Promise.all([send({ type: "run.retry" }), send({ type: "run.retry" })]);
    expect(provider.requests.length - before).toBe(1);
    expect(texts(await itemsOf(c))).toEqual(["user:Flaky", "assistant:Recovered."]);

    expect((await runtime.getSnapshot()).runs.map((run) => run.runId)).toEqual([a.runId]);
    gate.resolve();
    await a.finished;
  });

  it("keeps a user tab leased to the run using it, refuses it to another live run, and releases it at the end", async () => {
    const workspace = new WorkspaceState();
    const { provider, startChat } = await setup({ tabControllerFactory: supportedPageTabControllerFactory, workspace });
    const gate = Promise.withResolvers<void>();
    // A attaches the active tab, which takes its lease, and keeps running.
    const a = await startChat("Read this", [[gate.promise, ...answer("A done.")]]);
    expect(workspace.leases.get(1)).toBe(a.runId);
    expect(JSON.stringify(provider.requests[0]!.context.messages)).toContain("Orchid launch");

    // B, in another chat, may neither attach nor read it while A holds it.
    const b = await startChat("Read it too", [[read, done], answer("B done.")]);
    await b.finished;
    const bRequests = provider.requests.filter((request) => request.sessionId === b.sessionId);
    expect(JSON.stringify(bRequests[0]!.context.messages)).toContain("another bside chat is using it");
    expect(JSON.stringify(bRequests[1]!.context.messages)).toContain("TAB_IN_USE");
    expect(JSON.stringify(bRequests.map((request) => request.context.messages))).not.toContain("Orchid launch");
    expect(workspace.leases.get(1)).toBe(a.runId);

    gate.resolve();
    await a.finished;
    expect(workspace.leases.size).toBe(0);
    // Free again: the next run in another chat reads it.
    const c = await startChat("And now?", [[read, done], answer("C done.")]);
    await c.finished;
    expect(JSON.stringify(provider.requests.at(-1)!.context.messages)).toContain("Orchid launch");
    expect(workspace.leases.size).toBe(0);
  });

  it("recovers both of two live runs after a restart, each in its own chat", async () => {
    const { startChat } = await setup();
    const never = Promise.withResolvers<void>().promise;
    const a = await startChat("Task A", [[delta("Half A"), never]]);
    const b = await startChat("Task B", [[delta("Half B"), never]]);
    await vi.waitFor(async () => expect((await listRunCheckpoints()).map((checkpoint) => checkpoint.sessionId).sort()).toEqual([a.sessionId, b.sessionId].sort()));

    // A new background page over the same storage, as after a browser restart.
    const provider = new FakeProvider();
    provider.script = [delta("After restart."), done];
    const hub = new SidebarHub();
    const restarted = new BackgroundRuntime(hub, { provider, tabControllerFactory: unsupportedPageTabControllerFactory });
    hub.delegate = restarted;
    await restarted.initialize();

    expect(await listRunCheckpoints()).toEqual([]);
    expect((await restarted.getSnapshot()).runs).toEqual([]);
    for (const { sessionId, runId } of [a, b]) expect((await itemsOf(sessionId)).map((item) => item.id)).toContain(`interrupted-${runId}`);
    // Each chat may retry its own turn.
    await restarted.handleCommand({ v: 1, id: "open-a", type: "session.open", sessionId: a.sessionId });
    await restarted.handleCommand({ v: 1, id: "retry-a", type: "run.retry", sessionId: await fallbackId() });
    await restarted.handleCommand({ v: 1, id: "open-b", type: "session.open", sessionId: b.sessionId });
    await restarted.handleCommand({ v: 1, id: "retry-b", type: "run.retry", sessionId: await fallbackId() });
    expect(provider.requests.map((request) => request.sessionId)).toEqual([a.sessionId, b.sessionId]);
    restarted.dispose();
  });
});

describe("BackgroundRuntime: sidebar views", () => {
  /** Two windows' active tabs, each a readable page whose outline names its own window. */
  function twoWindowsTabControllerFactory(): TabController {
    const tabs = [{ id: 11, windowId: 1, url: "https://one.test/", title: "Window one", active: true }, { id: 22, windowId: 2, url: "https://two.test/", title: "Window two", active: true }];
    const api: TabControllerBrowserApi = {
      tabs: {
        query: vi.fn(async (query: { active?: boolean; windowId?: number; lastFocusedWindow?: boolean }) =>
          tabs.filter((tab) => (query.windowId === undefined || tab.windowId === query.windowId) && (!query.lastFocusedWindow || tab.windowId === 1))),
        update: vi.fn(async () => {}),
        goBack: vi.fn(async () => {}),
        sendMessage: vi.fn(async (tabId: number, message: unknown) => {
          const request = message as { id: string; type: string };
          const tab = tabs.find((candidate) => candidate.id === tabId)!;
          const text = `PAGE_OF_WINDOW_${tab.windowId}`;
          if (request.type === "page.snapshot") return { v: 1, id: request.id, ok: true, type: "page.snapshot", snapshot: {
            version: 2, tabId, documentId: `doc-${tabId}`, url: tab.url, title: tab.title, text, offset: 0, end: text.length, totalChars: text.length, selectionText: "" } };
          throw new Error(`unhandled request type: ${request.type}`);
        }),
        onUpdated: { addListener: vi.fn(), removeListener: vi.fn() },
      },
    };
    return new TabController(api);
  }

  /** A sidebar Port whose closing the test controls. */
  function closablePort(): FakePort & { close(): void } {
    const port = fakePort();
    const listeners: Array<() => void> = [];
    Object.assign(port, { onDisconnect: { addListener: (listener: () => void) => listeners.push(listener) } });
    return Object.assign(port, { close: () => { for (const listener of listeners) listener(); } });
  }

  /** `fallback` false: each sidebar shows the chat its window's tab gives it (these windows report no active tab, so a new empty one). */
  async function setup(options: { provider?: FakeProvider; focused?: number | null; tabControllerFactory?: () => TabController; fallback?: boolean } = {}) {
    await saveOpenAICredential("sk-test");
    const hub = new SidebarHub();
    const provider = options.provider ?? new FakeProvider();
    if (!options.provider) provider.script = [{ type: "text.delta", delta: "Done." }, { type: "turn.completed", replayState: null }];
    const focus = { window: options.focused === undefined ? 1 : options.focused };
    const windows = { getLastFocused: vi.fn(async () => focus.window === null ? undefined : { id: focus.window }) };
    const runtime = new BackgroundRuntime(hub, { provider, tabControllerFactory: options.tabControllerFactory ?? unsupportedPageTabControllerFactory, windows });
    hub.delegate = runtime;
    await runtime.initialize();
    const one = await attachView(hub, closablePort(), 1, options.fallback);
    const two = await attachView(hub, closablePort(), 2, options.fallback);
    const send = (port: FakePort, command: Record<string, unknown>) => port.send({ v: 1, id: crypto.randomUUID(), ...command });
    const shows = (port: FakePort) => hub.viewOf(port)!.sessionId;
    /** The last snapshot a sidebar was sent. */
    const last = (port: FakePort) => port.received.findLast((event) => event.type === "state.snapshot")?.payload as RuntimeSnapshot | undefined;
    return { hub, runtime, provider, one, two, send, shows, last, focus, windows };
  }

  it("lets two windows show different chats, each snapshot carrying its own chat and queue", async () => {
    const { runtime, hub, one, two, send, shows, last } = await setup({ fallback: false });
    // Each sidebar starts on its own empty chat.
    const first = shows(one);
    const second = shows(two);
    expect(second).not.toBe(first);
    await send(one, { type: "run.start", prompt: "Question one", sessionId: first });
    // New chat in a view already showing an empty chat keeps it.
    await send(two, { type: "session.create" });
    expect(shows(two)).toBe(second);
    expect(shows(one)).toBe(first);
    expect(last(one)?.conversation.id).toBe(first);
    expect(last(two)?.conversation).toMatchObject({ id: second, items: [] });
    // A newly opened sidebar gets an empty chat of its own, and the fallback is not written.
    const three = await attachView(hub, fakePort(), 3, false);
    expect([first, second]).not.toContain(hub.viewOf(three)!.sessionId);
    expect(await getOpenSessionId()).toBeNull();
    await send(two, { type: "run.start", prompt: "Question two", sessionId: second });
    expect(texts(await getConversation(first))).toEqual(["Question one", "Done."]);
    expect(texts(await getConversation(second))).toEqual(["Question two", "Done."]);
    const [a, b] = await runtime.getSnapshots([hub.viewOf(one), hub.viewOf(two)]);
    expect([a!.conversation.id, b!.conversation.id]).toEqual([first, second]);
  });

  it("refuses a run command naming another chat than the sender's view shows, with a notice and no run", async () => {
    const { provider, one, two, send, shows, last } = await setup();
    await send(two, { type: "session.open", sessionId: await createSessionWith(prompt("u0", "Elsewhere")) });
    await send(two, { type: "run.start", prompt: "Hello", sessionId: shows(one) });
    expect(provider.requests).toHaveLength(0);
    expect(last(two)?.notice).toContain("This chat changed");
    expect((await getConversation(shows(one)))!.items).toEqual([]);

    // A failed turn can be retried only from a view showing its chat.
    provider.script = () => ({ [Symbol.asyncIterator]: async function* () { throw new ProviderStreamError("Try again", "NETWORK"); } });
    await send(one, { type: "run.start", prompt: "Fails", sessionId: shows(one) });
    expect(provider.requests).toHaveLength(1);
    await send(two, { type: "run.retry", sessionId: shows(one) });
    expect(provider.requests).toHaveLength(1);
    provider.script = [{ type: "turn.completed", replayState: null }];
    await send(one, { type: "run.retry", sessionId: shows(one) });
    expect(provider.requests).toHaveLength(2);
  });

  it("refuses to steer another chat's run from a view", async () => {
    const { provider, release } = blockingProvider();
    const { runtime, one, two, send, shows, last } = await setup({ provider });
    const busy = shows(one);
    const running = send(one, { type: "run.start", prompt: "Long task", sessionId: busy });
    await untilRequested(provider);
    const runId = (await runtime.getSnapshot()).runs[0]!.runId;
    await send(two, { type: "session.create" });
    await send(two, { type: "run.steer", runId, text: "Hijack", sessionId: shows(two) });
    expect(last(two)?.notice).toContain("another chat");
    expect(await loadMessageQueue(busy)).toEqual([]);
    expect((await getConversation(shows(two)))!.items).toEqual([]);
    release(); await running;
  });

  it("checks attachments and workspace images against the sender's view", async () => {
    const { hub, one, two, send, shows } = await setup();
    await send(two, { type: "session.open", sessionId: await createSessionWith(prompt("u0", "Elsewhere")) });
    const reply = async (port: FakePort, type: SidebarEvent["type"]) => port.received.findLast((event) => event.type === type)?.payload;
    await send(two, { type: "attachment.prepare", sessionId: shows(one), name: "a.txt", mimeType: "text/plain", data: btoa("hi") });
    expect(await reply(two, "attachment.prepared")).toMatchObject({ result: { error: expect.stringContaining("chat changed") } });
    await send(one, { type: "attachment.prepare", sessionId: shows(one), name: "a.txt", mimeType: "text/plain", data: btoa("hi") });
    expect(await reply(one, "attachment.prepared")).toMatchObject({ result: { attachment: { name: "a.txt" } } });
    await send(two, { type: "workspace.image", sessionId: shows(one), path: "/workspace/shot.png" });
    expect(await reply(two, "workspace.image.loaded")).toMatchObject({ result: { ok: false, reason: "session" } });
    await send(one, { type: "workspace.image", sessionId: shows(one), path: "/workspace/shot.png" });
    expect(await reply(one, "workspace.image.loaded")).toMatchObject({ result: { ok: false, reason: "missing" } });
    expect(hub.views()).toHaveLength(2);
  });

  it("lists and watches only the agent tabs of the chat the sender's view shows", async () => {
    const chatA = await createSessionWith(prompt("a", "A"));
    const chatB = await createSessionWith(prompt("b", "B"));
    await setOpenSessionId(chatA);
    const tabs = [{ id: 1, url: "https://user.test/", title: "User", hidden: false }, { id: 5, url: "https://agent-5.test/", title: "Agent", hidden: true }];
    const { factory } = fakeTabsApi(tabs, new Map<number, unknown>([[5, { v: 2, role: "agent", sessionId: chatA, lastUsedAt: Date.now() }]]));
    const { runtime, one, two, send, shows } = await setup({ tabControllerFactory: factory });
    expect(shows(one)).toBe(chatA);
    await send(two, { type: "session.open", sessionId: chatB });
    const paths = async (port: FakePort) => {
      await send(port, { type: "tabs.list" });
      return (port.received.findLast((event) => event.type === "tabs.listed")!.payload as { tabs: Array<{ path: string }> }).tabs.map((tab) => tab.path);
    };
    expect(await paths(one)).toEqual(["/tabs/1/page.md", "/agent-tabs/5/page.md"]);
    expect(await paths(two)).toEqual(["/tabs/1/page.md"]);
    await send(two, { type: "tabs.watch", tabId: 5 });
    expect((await runtime.getSnapshot()).agentTabs.watching).toBeNull();
    await send(one, { type: "tabs.watch", tabId: 5 });
    expect((await runtime.getSnapshot()).agentTabs.watching).toBe(5);
  });

  it("deletes an untouched chat only once no view shows it, and never lists one", async () => {
    const { hub, one, two, send, shows } = await setup();
    const untouched = shows(one);
    expect(shows(two)).toBe(untouched);
    const listed = async (port: FakePort) => {
      await send(port, { type: "session.list" });
      return (port.received.findLast((event) => event.type === "session.listed")!.payload as { sessions: ConversationSummary[] }).sessions.map((session) => session.id);
    };
    expect(await listed(one)).toEqual([]);
    const named = await createSessionWith(prompt("u1", "Earlier"));
    // Window one leaves the untouched chat; window two still shows it.
    await send(one, { type: "session.open", sessionId: named });
    expect(await getConversation(untouched)).not.toBeNull();
    expect(await listed(one)).toEqual([named]);
    // Window two's sidebar closes: nothing shows it any more.
    (two as ReturnType<typeof closablePort>).close();
    await vi.waitFor(async () => expect(await getConversation(untouched)).toBeNull());
    expect(hub.views().map((view) => view.sessionId)).toEqual([named]);

    // An empty chat goes with the last sidebar that showed it; the next sidebar gets its own.
    await send(one, { type: "session.create" });
    const fresh = shows(one);
    (one as ReturnType<typeof closablePort>).close();
    await vi.waitFor(async () => expect(await getConversation(fresh)).toBeNull());
    const again = await attachView(hub, fakePort(), 1, false);
    expect([fresh, named]).not.toContain(hub.viewOf(again)!.sessionId);
    expect((await listSessions()).map((session) => session.id).sort()).toEqual([named, hub.viewOf(again)!.sessionId].sort());
  });

  it("drops untouched chats an earlier background left at startup, keeping the fallback", async () => {
    const kept = await createSession();
    const abandoned = await createSession();
    const named = await createSessionWith(prompt("u1", "Keep me"));
    await setOpenSessionId(kept.id);
    const { hub, one } = await setup();
    expect(await getConversation(abandoned.id)).toBeNull();
    expect((await listSessions()).map((session) => session.id).sort()).toEqual([kept.id, named].sort());
    expect(hub.viewOf(one)!.sessionId).toBe(kept.id);
  });

  it("keeps the Ask chip and composer focus to the window it was clicked in", async () => {
    const { runtime, provider, one, two, send, shows, last } = await setup();
    const chip = buildAskContext("selection", { selectionText: "Window two text" }, { id: 22, url: "https://two.test/", title: "Two" }, "ask-2", 1)!;
    runtime.setAsk(chip, 2);
    expect(one.received.some((event) => event.type === "ask.changed" || event.type === "composer.focus")).toBe(false);
    expect(two.received.filter((event) => event.type === "ask.changed" || event.type === "composer.focus").map((event) => event.type)).toEqual(["ask.changed", "composer.focus"]);
    await send(one, { type: "state.subscribe", lastSeq: null });
    expect(last(one)?.ask).toBeNull();
    await send(two, { type: "state.subscribe", lastSeq: null });
    expect(last(two)?.ask).toEqual(chip);
    // Another window can neither send nor dismiss it.
    await send(one, { type: "ask.dismiss", askId: "ask-2" });
    await send(one, { type: "run.start", prompt: "Explain", askId: "ask-2", sessionId: shows(one) });
    expect(provider.requests).toHaveLength(0);
    expect(last(one)?.notice).toContain("page context");
    await send(two, { type: "run.start", prompt: "Explain", askId: "ask-2", sessionId: shows(two) });
    expect(provider.requests).toHaveLength(1);
    expect((await getConversation(shows(two)))!.items.find(isTurnStart)).toMatchObject({ ask: { id: "ask-2" } });
    expect(two.received.findLast((event) => event.type === "ask.changed")?.payload).toEqual({ ask: null });
  });

  it("attaches the active page of the sender's window to its run", async () => {
    const { provider, one, two, send, shows } = await setup({ tabControllerFactory: twoWindowsTabControllerFactory });
    await send(two, { type: "session.create" });
    await send(two, { type: "run.start", prompt: "What is here?", sessionId: shows(two) });
    expect(JSON.stringify(provider.requests[0]!.context.messages)).toContain("PAGE_OF_WINDOW_2");
    expect(JSON.stringify(provider.requests[0]!.context.messages)).not.toContain("PAGE_OF_WINDOW_1");
    await send(one, { type: "run.start", prompt: "And here?", sessionId: shows(one) });
    expect(JSON.stringify(provider.requests[1]!.context.messages)).toContain("PAGE_OF_WINDOW_1");
  });

  it("sends each view its own window's page in its snapshot", async () => {
    const query = vi.spyOn(browser.tabs, "query").mockResolvedValue([
      { id: 11, windowId: 1, url: "https://one.test/", title: "One", active: true },
      { id: 22, windowId: 2, url: "https://two.test/", title: "Two", active: true },
    ] as never);
    try {
      const { one, two, send, last } = await setup();
      await send(one, { type: "state.subscribe", lastSeq: null });
      await send(two, { type: "state.subscribe", lastSeq: null });
      expect(last(one)?.page?.tabId).toBe(11);
      expect(last(two)?.page?.tabId).toBe(22);
    } finally { query.mockRestore(); }
  });

  it("opens results, attention, and New chat in the last-focused window's sidebar, or for the next sidebar to attach", async () => {
    const { runtime, hub, one, two, shows, focus } = await setup({ focused: 2 });
    const results = await createSessionWith(prompt("u1", "Results"));
    const before = shows(one);
    await runtime.openResultsSession(results);
    expect(shows(two)).toBe(results);
    expect(shows(one)).toBe(before);

    await runtime.newChat();
    const fresh = shows(two);
    expect(fresh).not.toBe(results);
    expect((await getConversation(fresh))!.items).toEqual([]);
    expect(two.received.at(-1)?.type === "composer.focus" || two.received.some((event) => event.type === "composer.focus")).toBe(true);
    expect(one.received.some((event) => event.type === "composer.focus")).toBe(false);

    // The focused window has no sidebar: no view changes (see "tab chats" for the tab it binds).
    focus.window = 5;
    await runtime.openResultsSession(results);
    expect([shows(one), shows(two)]).toEqual([before, fresh]);
    void hub;
  });

  it("moves every view that showed a deleted chat, and gives each a fresh chat after Delete all history", async () => {
    const { runtime, one, two, send, shows } = await setup();
    const shared = await createSessionWith(prompt("u1", "Shared"));
    const other = await createSessionWith(prompt("u2", "Other"));
    await send(one, { type: "session.open", sessionId: shared });
    await send(two, { type: "session.open", sessionId: shared });
    await send(one, { type: "session.delete", sessionId: shared, closeAgentTabs: true });
    // Each view follows its tab again, which no chat is bound to: an empty chat of its own.
    for (const port of [one, two]) {
      expect([shared, other]).not.toContain(shows(port));
      expect((await getConversation(shows(port)))!.items).toEqual([]);
    }
    expect(shows(one)).not.toBe(shows(two));

    await send(one, { type: "session.open", sessionId: other });
    expect(await runtime.handleHistoryRequest({ v: 1, id: "all", type: "history.deleteAll" })).toMatchObject({ ok: true });
    expect(shows(one)).not.toBe(other);
    expect(shows(one)).not.toBe(shows(two));
    for (const port of [one, two]) expect((await getConversation(shows(port)))!.items).toEqual([]);
  });

  const texts = (conversation: { items: ConversationItem[] } | null) => conversation!.items.flatMap((item) => item.kind === "message" ? [item.text] : []);
});

describe("BackgroundRuntime: tab chats", () => {
  type WorldTab = { id: number; windowId: number; index: number; url: string; title: string; hidden: boolean; active: boolean };

  /**
   * Two windows of tabs with `sessions` tab values, like Firefox: window 1
   * (focused) has tabs 11, 12 and a new-tab page 13; window 2 has tab 21.
   * Every web page answers snapshots with its own text.
   */
  function tabWorld(values: Map<string, unknown>, extra: WorldTab[]) {
    const tabs: WorldTab[] = [
      { id: 11, windowId: 1, index: 0, url: "https://a.test/", title: "A", hidden: false, active: true },
      { id: 12, windowId: 1, index: 1, url: "https://b.test/", title: "B", hidden: false, active: false },
      { id: 13, windowId: 1, index: 2, url: "about:newtab", title: "New Tab", hidden: false, active: false },
      { id: 21, windowId: 2, index: 0, url: "https://c.test/", title: "C", hidden: false, active: true },
      ...extra,
    ];
    const open = (tabId: number) => { if (!tabs.some((tab) => tab.id === tabId)) throw new Error("Invalid tab ID"); };
    const key = (tabId: number, name: string) => `${tabId}:${name}`;
    function activate(tabId: number) {
      const tab = tabs.find((candidate) => candidate.id === tabId)!;
      for (const other of tabs) if (other.windowId === tab.windowId) other.active = other === tab;
      tab.hidden = false;
    }
    const api = {
      tabs: {
        query: vi.fn(async (query: { active?: boolean; windowId?: number; lastFocusedWindow?: boolean }) => tabs
          .filter((tab) => (query.active === undefined || tab.active === query.active) && (query.windowId === undefined || tab.windowId === query.windowId) && (!query.lastFocusedWindow || tab.windowId === 1))
          .map((tab) => ({ ...tab }))),
        update: vi.fn(async (tabId: number, properties: { url: string } | { active: true }) => { if ("active" in properties) activate(tabId); }),
        // New tabs (pop-out pages) get ids from 100.
        create: vi.fn(async (properties: { url: string; active: boolean; windowId?: number; index?: number }) => {
          const id = 100 + tabs.filter((tab) => tab.id >= 100).length;
          const windowId = properties.windowId ?? 1;
          const index = properties.index ?? tabs.filter((tab) => tab.windowId === windowId).length;
          for (const tab of tabs) if (tab.windowId === windowId && tab.index >= index) tab.index += 1;
          tabs.push({ id, windowId, index, url: properties.url, title: "bside", hidden: false, active: false });
          if (properties.active) activate(id);
          return { id, windowId, index, url: properties.url };
        }),
        hide: vi.fn(async (tabId: number) => { tabs.find((tab) => tab.id === tabId)!.hidden = true; return [tabId]; }),
        show: vi.fn(async (tabId: number) => { tabs.find((tab) => tab.id === tabId)!.hidden = false; }),
        goBack: vi.fn(async () => {}),
        sendMessage: vi.fn(async (tabId: number, message: unknown) => {
          const request = message as { id: string; type: string };
          const tab = tabs.find((candidate) => candidate.id === tabId)!;
          const text = `PAGE_${tabId}`;
          if (request.type === "page.health") return { v: 1, id: request.id, ok: true, type: "page.health", url: tab.url };
          if (request.type === "page.snapshot") return { v: 1, id: request.id, ok: true, type: "page.snapshot", snapshot: {
            version: 2, tabId, documentId: `doc-${tabId}`, url: tab.url, title: tab.title, text, offset: 0, end: text.length, totalChars: text.length, selectionText: "" } };
          throw new Error("no content script");
        }),
        onUpdated: { addListener: vi.fn(), removeListener: vi.fn() },
      },
      sessions: {
        getTabValue: vi.fn(async (tabId: number, name: string): Promise<unknown> => { open(tabId); return structuredClone(values.get(key(tabId, name))); }),
        setTabValue: vi.fn(async (tabId: number, name: string, value: unknown) => { open(tabId); values.set(key(tabId, name), structuredClone(value)); }),
        removeTabValue: vi.fn(async (tabId: number, name: string) => { open(tabId); values.delete(key(tabId, name)); }),
      },
    } satisfies TabControllerBrowserApi;
    /** The chat a tab's value names, as Firefox keeps it with the tab. */
    const chatValue = (tabId: number) => (values.get(key(tabId, CHAT_TAB_KEY)) as { sessionId?: string } | undefined)?.sessionId;
    return { tabs, values, api, activate, chatValue, factory: () => new TabController(api) };
  }

  /** The runtime over `tabWorld`, started, with window 1's and window 2's sidebars attached unless `attach` is false. */
  async function setup(options: { provider?: FakeProvider; values?: Map<string, unknown>; extra?: WorldTab[]; attach?: boolean } = {}) {
    await saveOpenAICredential("sk-test");
    const world = tabWorld(options.values ?? new Map(), options.extra ?? []);
    const hub = new SidebarHub();
    const provider = options.provider ?? new FakeProvider();
    if (!options.provider) provider.script = [{ type: "text.delta", delta: "Done." }, { type: "turn.completed", replayState: null }];
    const focus = { window: 1 };
    const focusWindow = vi.fn(async (windowId: number, _info: { focused: boolean }) => { focus.window = windowId; });
    const runtime = new BackgroundRuntime(hub, { provider, tabControllerFactory: world.factory, windows: { getLastFocused: async () => ({ id: focus.window }), update: focusWindow } });
    hub.delegate = runtime;
    await runtime.initialize();
    const one = fakePort();
    const two = fakePort();
    if (options.attach !== false) { await attachView(hub, one, 1, false); await attachView(hub, two, 2, false); }
    const send = (port: FakePort, command: Record<string, unknown>) => port.send({ v: 1, id: crypto.randomUUID(), ...inView(hub, port, command) });
    const shows = (port: FakePort) => hub.viewOf(port)!.sessionId;
    /** The user switches to a tab in its window's tab strip. */
    const switchTo = async (tabId: number) => {
      world.activate(tabId);
      await runtime.handleTabActivated(tabId, world.tabs.find((tab) => tab.id === tabId)!.windowId);
    };
    return { ...world, hub, runtime, provider, one, two, send, shows, switchTo, focus, focusWindow };
  }

  const items = async (sessionId: string) => (await getConversation(sessionId))?.items.flatMap((item) => item.kind === "message" ? [item.text] : []);
  /** A provider whose first round reads `path` with a program and whose second answers. */
  const reading = (path: string) => {
    const provider = new FakeProvider();
    provider.script = () => {
      const done = JSON.stringify(provider.requests.at(-1)?.context.messages).includes("toolResult");
      const events: ScriptedProviderEvent[] = done
        ? [{ type: "text.delta", delta: "Read it." }, { type: "turn.completed", replayState: null }]
        : [{ type: "tool.call", call: { id: "read", name: "browser_program", arguments: { source: `await fs.read("${path}");` } } }, { type: "turn.completed", replayState: null }];
      return { [Symbol.asyncIterator]: async function* () { yield* events; } };
    };
    return provider;
  };

  it("shows each tab's own chat, a fresh empty chat for a tab no chat is bound to, and the tab's chat again on switching back", async () => {
    const { one, two, send, shows, switchTo, chatValue } = await setup();
    const chatA = shows(one);
    expect(await items(chatA)).toEqual([]);
    await send(one, { type: "run.start", prompt: "About A" });
    expect(await items(chatA)).toEqual(["About A", "Done."]);
    await vi.waitFor(() => expect(chatValue(11)).toBe(chatA));

    // Tab B has no chat: a fresh empty one; A keeps its own.
    await switchTo(12);
    const emptyB = shows(one);
    expect(emptyB).not.toBe(chatA);
    expect(await items(emptyB)).toEqual([]);
    expect(chatValue(12)).toBeUndefined();
    expect(one.received.findLast((event) => event.type === "state.snapshot")?.payload).toMatchObject({ conversation: { id: emptyB }, viewTabId: 12 });

    // Back to A: its chat reappears, and B's empty chat, shown nowhere now, is gone.
    await switchTo(11);
    expect(shows(one)).toBe(chatA);
    expect(one.received.findLast((event) => event.type === "state.snapshot")?.payload).toMatchObject({ conversation: { id: chatA }, viewTabId: 11 });
    expect(await getConversation(emptyB)).toBeNull();

    // A new-tab page has a chat like any other tab.
    await switchTo(13);
    const chatNewTab = shows(one);
    await send(one, { type: "run.start", prompt: "About nothing" });
    await vi.waitFor(() => expect(chatValue(13)).toBe(chatNewTab));
    await switchTo(11);
    expect(shows(one)).toBe(chatA);
    await switchTo(13);
    expect(shows(one)).toBe(chatNewTab);
    expect((await listSessions()).map((session) => session.id).sort()).toEqual([chatA, chatNewTab, shows(two)].sort());
  });

  it("keeps one empty chat for the unbound tabs of a window, rather than one per switch", async () => {
    const { one, two, shows, switchTo } = await setup();
    const empty = shows(one);
    const count = (await listSessions()).length;
    await switchTo(12);
    expect(shows(one)).toBe(empty);
    await switchTo(13);
    expect(shows(one)).toBe(empty);
    expect((await listSessions()).length).toBe(count);
    // Another window's switches leave this one alone.
    const other = shows(two);
    await switchTo(21);
    expect(shows(two)).toBe(other);
    expect(shows(one)).toBe(empty);
  });

  it("binds the tabs a run leases to its chat without switching a view, even the one showing that tab", async () => {
    const provider = reading("/tabs/21/page.md");
    const { one, two, send, shows, switchTo, chatValue } = await setup({ provider });
    const chat = shows(one);
    const before = shows(two);
    await send(one, { type: "run.start", prompt: "Read tab C" });
    expect(JSON.stringify(provider.requests.at(-1)?.context.messages)).toContain("PAGE_21");
    // The page it attached (tab A, where it was sent) and the tab it read are both the chat's now.
    await vi.waitFor(() => expect([chatValue(11), chatValue(21)]).toEqual([chat, chat]));
    // Window two shows tab C, whose binding changed under it: it stays put until the user switches.
    expect(shows(two)).toBe(before);
    await switchTo(21);
    expect(shows(two)).toBe(chat);
  });

  it.each(["follow-up", "steer"] as const)("binds the tab a %s was sent from to the chat it went to", async (mode) => {
    const gate = Promise.withResolvers<void>();
    const provider = reading("/tabs/11/page.md");
    const read = provider.script as () => AsyncIterable<ScriptedProviderEvent>;
    provider.script = () => JSON.stringify(provider.requests.at(-1)?.context.messages).includes("Hold")
      ? { [Symbol.asyncIterator]: async function* () { await gate.promise; yield { type: "turn.completed", replayState: null } as ScriptedProviderEvent; } }
      : read();
    const { hub, runtime, one, two, send, shows, chatValue } = await setup({ provider });
    // Chat X runs from tab A with a chip from tab B, so its run holds B's lease, not A's.
    runtime.setAsk(buildAskContext("selection", { selectionText: "From B" }, { id: 12, url: "https://b.test/", title: "B" }, "ask-b", 1)!, 1);
    const x = shows(one);
    const holding = send(one, { type: "run.start", prompt: "Hold", askId: "ask-b" });
    await untilRequested(provider);
    await vi.waitFor(() => expect([chatValue(11), chatValue(12)]).toEqual([x, x]));
    // Chat Y, in window two, reads tab A: A is Y's now, though window one still shows X for it.
    await send(two, { type: "run.start", prompt: "Read tab A" });
    await vi.waitFor(() => expect(chatValue(11)).toBe(shows(two)));
    expect(shows(one)).toBe(x);

    const runId = (await runtime.getSnapshot(hub.viewOf(one))).runs.find((run) => run.conversationId === x)!.runId;
    if (mode === "steer") await send(one, { type: "run.steer", runId, text: "Also this" });
    else await send(one, { type: "run.start", prompt: "Afterwards" });
    expect((await loadMessageQueue(x)).map((message) => message.mode)).toEqual([mode]);
    await vi.waitFor(() => expect(chatValue(11)).toBe(x));
    gate.resolve(); await holding;
  });

  it("New chat unbinds the tab, so it shows an empty chat until something binds it again", async () => {
    const { one, send, shows, switchTo, chatValue } = await setup();
    await send(one, { type: "run.start", prompt: "About A" });
    const chat = shows(one);
    await vi.waitFor(() => expect(chatValue(11)).toBe(chat));
    await send(one, { type: "session.create" });
    expect(shows(one)).not.toBe(chat);
    await vi.waitFor(() => expect(chatValue(11)).toBeUndefined());
    await switchTo(12);
    await switchTo(11);
    expect(shows(one)).not.toBe(chat);
    expect(await items(shows(one))).toEqual([]);
    expect(await items(chat)).toEqual(["About A", "Done."]);
  });

  it("binds the tab to a chat opened from history, never to an untouched one", async () => {
    const { one, two, send, shows, switchTo, chatValue } = await setup();
    const named = await createSessionWith(prompt("u1", "Earlier"));
    await send(one, { type: "session.open", sessionId: named });
    expect(shows(one)).toBe(named);
    await vi.waitFor(() => expect(chatValue(11)).toBe(named));
    await switchTo(12);
    await switchTo(11);
    expect(shows(one)).toBe(named);
    // Window two's empty chat, opened in window one, binds nothing.
    const empty = shows(two);
    await switchTo(12);
    await send(one, { type: "session.open", sessionId: empty });
    expect(shows(one)).toBe(empty);
    expect(chatValue(12)).toBeUndefined();
  });

  it("shows an agent tab's owning chat when it is in front, and never gives it a chat value", async () => {
    const owner = await createSessionWith(prompt("u1", "Owner"));
    const values = new Map<string, unknown>([[`5:${AGENT_TAB_TAG_KEY}`, { v: 2, role: "agent", sessionId: owner, lastUsedAt: Date.now() }]]);
    const { one, send, shows, switchTo, chatValue, values: stored } = await setup({ values, extra: [{ id: 5, windowId: 1, index: 3, url: "https://agent.test/", title: "Agent", hidden: true, active: false }] });
    // The user watches it (Firefox shows and activates it).
    await switchTo(5);
    expect(shows(one)).toBe(owner);
    await send(one, { type: "run.start", prompt: "More here" });
    expect(await items(owner)).toEqual(["Owner", "More here", "Done."]);
    expect(chatValue(5)).toBeUndefined();
    expect(stored.get(`5:${AGENT_TAB_TAG_KEY}`)).toMatchObject({ sessionId: owner });
  });

  it("restores bindings from tab values at startup and for restored tabs, dropping values that name no chat", async () => {
    const kept = await createSessionWith(prompt("u1", "Kept"));
    const values = new Map<string, unknown>([
      [`11:${CHAT_TAB_KEY}`, { v: 1, sessionId: kept }],
      [`12:${CHAT_TAB_KEY}`, { v: 1, sessionId: "gone-chat" }],
      [`13:${CHAT_TAB_KEY}`, { v: 9, sessionId: kept }],
    ]);
    const { runtime, one, shows, switchTo, chatValue, tabs, values: stored } = await setup({ values });
    expect(shows(one)).toBe(kept);
    expect([chatValue(11), chatValue(12), stored.has(`13:${CHAT_TAB_KEY}`)]).toEqual([kept, undefined, false]);

    // Firefox restores a closed tab (a new id, the old value) after startup.
    tabs.push({ id: 14, windowId: 1, index: 3, url: "https://d.test/", title: "D", hidden: false, active: false });
    stored.set(`14:${CHAT_TAB_KEY}`, { v: 1, sessionId: kept });
    tabs.push({ id: 15, windowId: 1, index: 4, url: "https://e.test/", title: "E", hidden: false, active: false });
    stored.set(`15:${CHAT_TAB_KEY}`, { v: 1, sessionId: "gone-chat" });
    await runtime.handleTabCreated(14);
    await runtime.handleTabCreated(15);
    await switchTo(12);
    await switchTo(14);
    expect(shows(one)).toBe(kept);
    await vi.waitFor(() => expect(stored.has(`15:${CHAT_TAB_KEY}`)).toBe(false));

    // A closed tab's binding ends with it.
    runtime.handleTabRemoved(14);
    tabs.splice(tabs.findIndex((tab) => tab.id === 14), 1);
    await switchTo(11);
    expect(shows(one)).toBe(kept);
  });

  it("unbinds a deleted chat's tabs, and each view that showed it follows its tab to an empty chat", async () => {
    const { runtime, one, two, send, shows, switchTo, chatValue } = await setup();
    await send(one, { type: "run.start", prompt: "About A" });
    const chat = shows(one);
    await switchTo(12);
    await send(one, { type: "session.open", sessionId: chat });
    await send(two, { type: "session.open", sessionId: chat });
    await vi.waitFor(() => expect([chatValue(11), chatValue(12), chatValue(21)]).toEqual([chat, chat, chat]));
    await send(one, { type: "session.delete", sessionId: chat, closeAgentTabs: true });
    await vi.waitFor(() => expect([chatValue(11), chatValue(12), chatValue(21)]).toEqual([undefined, undefined, undefined]));
    expect(shows(one)).not.toBe(chat);
    expect(shows(two)).not.toBe(chat);
    expect(shows(one)).not.toBe(shows(two));

    // Delete all history and retention unbind too.
    await send(one, { type: "run.start", prompt: "Again" });
    const again = shows(one);
    await vi.waitFor(() => expect(chatValue(12)).toBe(again));
    expect(await runtime.handleHistoryRequest({ v: 1, id: "all", type: "history.deleteAll" })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(chatValue(12)).toBeUndefined());
    expect(shows(one)).not.toBe(again);
  });

  it("prunes a bound chat no view shows by retention, and unbinds its tabs", async () => {
    const { runtime, one, send, shows, switchTo, chatValue } = await setup();
    await send(one, { type: "run.start", prompt: "About A" });
    const chat = shows(one);
    await vi.waitFor(() => expect(chatValue(11)).toBe(chat));
    await switchTo(12);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 40 * 24 * 60 * 60_000);
      expect(await runtime.handleHistoryRequest({ v: 1, id: "r", type: "history.retention.save", retention: "30d" })).toMatchObject({ ok: true });
    } finally { vi.useRealTimers(); }
    expect(await getConversation(chat)).toBeNull();
    await vi.waitFor(() => expect(chatValue(11)).toBeUndefined());
  });

  it("binds the focused window's active tab for a results click before its sidebar attaches, and New chat unbinds it", async () => {
    const results = await createSessionWith(prompt("u1", "Results"));
    const { hub, runtime, chatValue, focus } = await setup({ attach: false });
    await runtime.openResultsSession(results);
    await vi.waitFor(() => expect(chatValue(11)).toBe(results));
    const sidebar = await attachView(hub, fakePort(), 1, false);
    expect(hub.viewOf(sidebar)!.sessionId).toBe(results);

    focus.window = 2;
    await runtime.openResultsSession(results);
    await vi.waitFor(() => expect(chatValue(21)).toBe(results));
    await runtime.newChat();
    await vi.waitFor(() => expect(chatValue(21)).toBeUndefined());
    const second = await attachView(hub, fakePort(), 2, false);
    expect(hub.viewOf(second)!.sessionId).not.toBe(results);
  });

  describe("pop-out chats", () => {
    const chatPage = (sessionId: string | null) => `${browser.runtime.getURL("/chat.html")}${sessionId === null ? "" : `#/${sessionId}`}`;

    /** A pop-out page (`chat.html#/<hash>`) in tab `tabId` connecting and attaching, as the page does when it loads; `close` is its Port closing. */
    async function popOutPage(hub: SidebarHub, tabId: number, hash: string | null) {
      let disconnect = () => {};
      const port = Object.assign(fakePort(), {
        sender: { id: browser.runtime.id, url: chatPage(hash), tab: { id: tabId, windowId: 1 } },
        onDisconnect: { addListener: (listener: () => void) => { disconnect = listener; } },
      });
      hub.handleConnect(port);
      await port.send({ v: 1, id: crypto.randomUUID(), type: "view.attach", popOut: { sessionId: hash } });
      return { port, close: () => disconnect() };
    }
    const lastSnapshot = (port: FakePort) => port.received.findLast((event) => event.type === "state.snapshot")?.payload as RuntimeSnapshot | undefined;

    it("opens a chat in a tab right after the active tab, keeps it in the sidebar, and focuses that tab the next time", async () => {
      const { hub, runtime, api, tabs, one, send, shows, switchTo, chatValue, focus, focusWindow } = await setup();
      await send(one, { type: "run.start", prompt: "About A" });
      const chat = shows(one);
      await send(one, { type: "session.popOut", sessionId: chat });
      expect(api.tabs.create).toHaveBeenCalledTimes(1);
      expect(api.tabs.create).toHaveBeenCalledWith({ url: chatPage(chat), active: true, windowId: 1, index: 1 });
      // Firefox switches to the new tab before its page connects: the sidebar keeps showing the chat.
      await runtime.handleTabActivated(100, 1);
      expect(shows(one)).toBe(chat);
      const page = await popOutPage(hub, 100, chat);
      expect(hub.viewOf(page.port)).toEqual({ kind: "tab", tabId: 100, sessionId: chat });
      expect(shows(one)).toBe(chat);
      await page.port.send({ v: 1, id: "s", type: "state.subscribe", lastSeq: null });
      expect(lastSnapshot(page.port)).toMatchObject({ conversation: { id: chat }, page: null, ask: null, viewTabId: 100 });

      // Whenever the pop-out tab is active, the window's sidebar shows its chat; it never gets a tab value.
      await switchTo(12);
      expect(shows(one)).not.toBe(chat);
      await switchTo(100);
      expect(shows(one)).toBe(chat);
      await send(one, { type: "run.start", prompt: "From the sidebar" });
      expect(await items(chat)).toEqual(["About A", "Done.", "From the sidebar", "Done."]);
      expect(chatValue(100)).toBeUndefined();

      // Popping it out again, from another tab, focuses the tab and its window instead of opening another.
      await switchTo(11);
      expect(shows(one)).toBe(chat);
      focus.window = 2;
      await send(one, { type: "session.popOut", sessionId: chat });
      expect(api.tabs.create).toHaveBeenCalledTimes(1);
      expect(api.tabs.update).toHaveBeenLastCalledWith(100, { active: true });
      expect(focusWindow).toHaveBeenLastCalledWith(1, { focused: true });
      expect(tabs.find((tab) => tab.id === 100)!.active).toBe(true);
    });

    it("refuses to pop out an untouched chat, or a chat the sender's view does not show", async () => {
      const { api, one, two, send, shows } = await setup();
      await send(one, { type: "session.popOut", sessionId: shows(one) });
      expect(lastSnapshot(one)?.notice).toMatch(/Send a message first/);
      await send(two, { type: "run.start", prompt: "About C" });
      await send(one, { type: "session.popOut", sessionId: shows(two) });
      expect(lastSnapshot(one)?.notice).toMatch(/This chat changed/);
      expect(api.tabs.create).not.toHaveBeenCalled();
    });

    it("shows a pop-out the chat its hash names, or a new empty chat when that is gone, and changes only its own chat", async () => {
      const { hub, one, send, shows, chatValue } = await setup();
      await send(one, { type: "run.start", prompt: "About A" });
      const chat = shows(one);
      const page = await popOutPage(hub, 100, "gone-chat");
      const view = () => hub.viewOf(page.port)!;
      const fresh = view().sessionId;
      expect(fresh).not.toBe("gone-chat");
      expect(await items(fresh)).toEqual([]);

      // Its history drawer opens a chat there alone; the empty chat it left is gone, and no tab is bound.
      await send(page.port, { type: "session.open", sessionId: chat });
      expect(view().sessionId).toBe(chat);
      expect(await getConversation(fresh)).toBeNull();
      expect(chatValue(100)).toBeUndefined();
      expect(lastSnapshot(page.port)?.conversation.id).toBe(chat);

      // New chat there leaves the chat it showed, and the sidebar, alone.
      await send(page.port, { type: "session.create" });
      expect(view().sessionId).not.toBe(chat);
      expect(await items(view().sessionId)).toEqual([]);
      expect(shows(one)).toBe(chat);

      // Deleting its chat elsewhere gives it a new empty chat.
      await send(page.port, { type: "session.open", sessionId: chat });
      await send(one, { type: "session.delete", sessionId: chat, closeAgentTabs: true });
      expect(view().sessionId).not.toBe(chat);
      expect(await items(view().sessionId)).toEqual([]);
    });

    it("starts a pop-out's runs with no page and no Ask chip, binding no tab", async () => {
      const { hub, runtime, provider, one, send, shows, chatValue } = await setup();
      await send(one, { type: "run.start", prompt: "About A" });
      const chat = shows(one);
      const page = await popOutPage(hub, 100, chat);
      await send(page.port, { type: "run.start", prompt: "Next" });
      const users = (await getConversation(chat))!.items.flatMap((item) => item.kind === "message" && item.role === "user" ? [item.context?.url ?? null] : []);
      expect(users).toEqual(["https://a.test/", null]);
      expect(JSON.stringify(provider.requests.at(-1)!.context.messages.at(-1))).not.toContain("PAGE_11");
      expect(chatValue(100)).toBeUndefined();

      // Window 1's chip is the sidebar's: a pop-out can neither see nor send it.
      runtime.setAsk(buildAskContext("selection", { selectionText: "Chip" }, { id: 11, url: "https://a.test/", title: "A" }, "ask-a", 1)!, 1);
      await page.port.send({ v: 1, id: "s", type: "state.subscribe", lastSeq: null });
      expect(lastSnapshot(page.port)?.ask).toBeNull();
      await send(page.port, { type: "run.start", prompt: "With the chip", askId: "ask-a" });
      expect(await items(chat)).toEqual(["About A", "Done.", "Next", "Done."]);
      expect(lastSnapshot(one)?.ask?.id).toBe("ask-a");
    });

    it("has the sidebar follow the pop-out's chat while its tab is active, and drops an untouched pop-out chat once its page closes", async () => {
      const { hub, runtime, api, tabs, one, send, shows, switchTo } = await setup();
      await send(one, { type: "run.start", prompt: "About A" });
      const chat = shows(one);
      // A pop-out page the user reopened (or reloaded) with no chat in its hash.
      await api.tabs.create({ url: chatPage(null), active: true, windowId: 1, index: 1 });
      await runtime.handleTabActivated(100, 1);
      const unbound = shows(one);
      expect(unbound).not.toBe(chat);
      const page = await popOutPage(hub, 100, null);
      const empty = hub.viewOf(page.port)!.sessionId;
      expect(shows(one)).toBe(empty);
      expect(lastSnapshot(one)?.conversation.id).toBe(empty);
      // The sidebar's own empty chat, which nothing shows now, is gone.
      expect(await getConversation(unbound)).toBeNull();

      // Opening a chat in the pop-out shows it in the sidebar too; the pop-out's empty chat goes.
      await send(page.port, { type: "session.open", sessionId: chat });
      expect(shows(one)).toBe(chat);
      expect(lastSnapshot(one)?.conversation.id).toBe(chat);
      expect(await getConversation(empty)).toBeNull();

      // The pop-out page closes: the sidebar follows its tab again, to an empty chat, until the user switches.
      page.close();
      runtime.handleTabRemoved(100);
      await vi.waitFor(() => expect(shows(one)).not.toBe(chat));
      tabs.splice(tabs.findIndex((tab) => tab.id === 100), 1);
      await switchTo(11);
      expect(shows(one)).toBe(chat);

      // An untouched pop-out chat goes once its page closes, like any untouched chat no view shows.
      const second = await popOutPage(hub, 101, null);
      const untouched = hub.viewOf(second.port)!.sessionId;
      second.close();
      await vi.waitFor(async () => expect(await getConversation(untouched)).toBeNull());
      expect(await getConversation(chat)).not.toBeNull();
    });
  });
});
