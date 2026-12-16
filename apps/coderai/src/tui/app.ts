import { inlineSkillActivations } from '../inline-skills.js';
import { startSwarm, swarmTask, TOWER_TEARDOWN_PROMPT } from './modes.js';
import { ModelSetupRequired, type Runtime } from '../runtime.js';
import { TerminalView } from './view.js';
import { command, replay, help } from './commands.js';
import { randomUUID } from 'node:crypto';
import { describeGoal, describeMcp, describeTask, describeToolInput, isDetachableTask } from './display.js';
import type { ApprovalHandler, PromptInput, PromptSkillActivation, QuestionHandler, Session } from '@coderai/sdk';
import { basename } from 'node:path';
import { join } from 'node:path';
import { copyFile, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { appendGoalQueueItem, readGoalQueue, removeGoalQueueItem, moveGoalQueueItem, updateGoalQueueItem, promoteNextGoalQueueItem, reconcilePromotedGoal } from './goal-queue-store.js';
import { attachmentPrompt } from '../attachments.js';
import { readClipboardMedia } from '../clipboard-media.js';
import { MAX_MEDIA_BYTES, MAX_MEDIA_MEGABYTES, mediaKindForPath } from '@coderai/sdk/media';
import { TurnActivity } from './activity.js';
import { todoListFromResult } from './todos.js';
import { renderEventNotice, McpAuthorizationOpener, ToolUpdateReader } from '../event-format.js';
import { openBrowser } from '../browser.js';
import { BtwPanelController } from './btw-panel.js';
import { loadTuiConfig, DEFAULT_TUI_CONFIG, saveAutoSessionTitle } from './config.js';
import { AutoSessionTitle } from './session-title.js';
import { SessionProgramStatus } from './program-status.js';
import { availableSkillCommands } from './skill-completion.js';

const commandAliases: Record<string, string> = { '/h': '/help', '/?': '/help', '/yes': '/yolo', '/thinking': '/effort', '/task': '/tasks', '/export': '/export-md', '/q': '/quit', '/auto': '/permissions auto' };
const busyCommands = new Set(['/yolo', '/model', '/effort', '/fork']);
const busyQueries = new Set(['/settings', '/config', '/help', '/status', '/context', '/usage', '/mcp', '/skills', '/todos', '/version']);
type QueuedInput = { text: string; attachments: readonly string[] };

export async function interactive(runtime: Runtime): Promise<void> {
  const commands = [...Object.entries(commandAliases).map(([name, target]) => ({ name: name.slice(1), description: `Alias for ${target}` })), ...help.split('\n').map(line => {
    const match = line.match(/^\/(\S+)\s+(.*)$/);
    return { name: match?.[1] ?? '', description: match?.[2] ?? '' };
  }).filter(item => item.name)];
  const preferenceWarnings: string[] = [];
  let initialPreferences = structuredClone(DEFAULT_TUI_CONFIG);
  try { initialPreferences = await loadTuiConfig(runtime.harness.homeDir, message => preferenceWarnings.push(message)); }
  catch (error) { preferenceWarnings.push(`TUI preferences could not be loaded: ${String(error)}`); }
  const view = new TerminalView(runtime.harness.homeDir, runtime.options.cwd, commands, initialPreferences);
  view.suggestFiles = (root, input) => runtime.harness.suggestFiles(root, {
    ...input, sessionId: runtime.session?.workDir === root ? runtime.session.id : undefined,
  });
  for (const warning of preferenceWarnings) view.notice(warning);
  const activity = new TurnActivity(view);
  const toolUpdates = new ToolUpdateReader();
  let busy = true;
  let stopping = false;
  let shellId: string | undefined;
  let resumeAfterShell = false;
  let editing = false;
  let observingTurn = false;
  let pendingPrompt: string | undefined;
  let activeTurnId: number | undefined;
  let predictionCandidate: { session: Session; turnId: number; revision: number } | undefined;
  const programStatus = new SessionProgramStatus(status => view.tui.terminal.setProgramStatus?.(status));
  const resetSessionIndicators = () => {
    predictionCandidate = undefined; view.prediction.cancel('session'); programStatus.reset();
  };
  const predict = () => {
    const candidate = predictionCandidate;
    predictionCandidate = undefined;
    if (!candidate) return;
    void view.prediction.start(candidate.session, candidate.turnId, async () =>
      (await runtime.harness.getExperimentalFeatures()).some(feature => feature.id === 'prompt_prediction' && feature.enabled),
    () => !stopping && !busy && runtime.session === candidate.session && candidate.revision === view.inputRevision && view.canShowPrediction());
  };
  const steering = new Map<string, (adopt?: boolean) => void>();
  const resolveSteer = (id: string, adopt = false) => {
    const render = steering.get(id);
    if (!render) return;
    steering.delete(id);
    render(adopt);
  };
  let runningGoal = false;
  let submissionAbort: AbortController | undefined;
  let autoTitleEnabled = true;
  let followUpBehavior = initialPreferences.followUpBehavior;
  view.onPreferencesChanged = config => {
    autoTitleEnabled = config.autoSessionTitle;
    followUpBehavior = config.followUpBehavior;
  };
  try { await view.applyPreferences(initialPreferences); }
  catch (error) { view.notice(`TUI preferences could not be loaded: ${String(error)}`); }
  const titles = new AutoSessionTitle(runtime.harness, () => autoTitleEnabled && !stopping, (id, title) => {
    if (!stopping && runtime.session?.id === id) view.setSessionTitle(title);
  });
  const btw = new BtwPanelController(runtime.harness, panel => {
    view.btwPane.clear(); if (panel) view.btwPane.addChild(panel);
  }, () => view.tui.requestRender(), () => view.tui.terminal.rows, error => { if (!stopping) view.error(error); });
  view.onSessionReloaded = () => { resetSessionIndicators(); for (const id of steering.keys()) resolveSteer(id); btw.reset(); view.agents.clear(); view.updates.clear(); oauth.clear(); view.setSessionTitle(runtime.session?.summary?.title ?? ''); };
  view.onPanelScroll = direction => btw.scroll(direction);
  const oauth = new McpAuthorizationOpener(text => { if (!stopping) view.message(text); }, openBrowser);
  let agentRender: ReturnType<typeof setTimeout> | undefined;
  const renderAgents = () => {
    if (agentRender || stopping) return;
    agentRender = setTimeout(() => { agentRender = undefined; if (!stopping) view.tui.requestRender(); }, 80);
  };
  let observedSession: Session | undefined;
  let unsubscribe: (() => void) | undefined;
  const restoreAfterInteraction = () => {
    if (stopping || view.dialogOpen) return;
    if (busy) activity.waiting();
    else view.setStatus('Idle');
  };
  const approve: ApprovalHandler = async request => {
    view.prediction.cancel('activity_interaction');
    const resume = programStatus.wait(request.agentId ?? 'main', 'permission');
    try {
      if (request.display.kind === 'plan_review') {
        const options = request.display.options && request.display.options.length >= 2 ? request.display.options : [{ label: 'Approve', description: 'Approve this plan' }];
        const choice = await view.choose(`Review plan\n${describeToolInput(request.display)}`, [
          ...options.map((option, i) => ({ value: `approve:${i}`, label: option.label, description: option.description })),
          { value: 'reject', label: 'Reject' }, { value: 'revise', label: 'Request revision' },
        ]);
        if (!choice) return { decision: 'cancelled' };
        if (choice === 'revise') {
          const feedback = await view.ask('What should change?', 'Enter feedback · Esc cancel');
          return feedback.trim() ? { decision: 'rejected', selectedLabel: 'Revise', feedback } : { decision: 'cancelled' };
        }
        if (choice === 'reject') return { decision: 'rejected', selectedLabel: 'Reject' };
        return { decision: 'approved', selectedLabel: options[Number(choice.slice(8))]?.label };
      }
      const answer = await view.approve(request);
      const normalized = answer.trim().toLowerCase();
      if (normalized === '/yolo' || normalized === '/yolo on') {
        await runtime.session!.setPermission('yolo');
        view.message('YOLO enabled · routine actions are approved automatically. Use /yolo off to return to manual approval.');
        return { decision: 'approved' };
      }
      if (normalized === 'always') return { decision: 'approved', scope: 'session' };
      if (normalized === 'always project' && request.persistentScopes?.includes('project')) return { decision: 'approved', scope: 'project' };
      if (normalized === 'always user' && request.persistentScopes?.includes('user')) return { decision: 'approved', scope: 'user' };
      if (normalized === 'feedback') {
        const feedback = (await view.ask('Why should this action change?', 'Enter rejection feedback · Esc cancel')).trim();
        return feedback ? { decision: 'rejected', feedback } : { decision: 'cancelled' };
      }
      if (normalized.startsWith('no:')) return { decision: 'rejected', feedback: answer.trim().slice(3).trim() || undefined };
      return { decision: normalized === 'yes' ? 'approved' : 'rejected' };
    } finally { resume(); restoreAfterInteraction(); }
  };
  const question: QuestionHandler = async request => {
    view.prediction.cancel('activity_interaction');
    const resume = programStatus.wait(request.agentId ?? 'main', 'question');
    try {
      return await view.answerQuestions(request);
    } finally { resume(); restoreAfterInteraction(); }
  };
  const observeBackground = async () => {
    const session = runtime.session;
    if (!session || session === observedSession) return;
    unsubscribe?.();
    if (observedSession && !observedSession.isClosed) observedSession.setStaleReloadHandler(undefined);
    if (!observedSession && startupQueue.length) queueFor(session.id).push(...startupQueue.splice(0));
    resetSessionIndicators();
    for (const id of steering.keys()) resolveSteer(id);
    activeTurnId = undefined;
    btw.reset(); view.updates.clear(); view.agents.clear(); oauth.clear(); observedSession = session;
    view.setSessionTitle(session.summary?.title ?? '');
    const warnings = async () => {
      try {
        const warnings = await session.getSessionWarnings();
        if (stopping || runtime.session !== session) return;
        for (const warning of warnings) view.notice(`Warning: ${warning.message}`, '', warning.severity === 'error' ? 'error' : 'warning');
      } catch { /* Startup warnings are best effort. */ }
    };
    session.setStaleReloadHandler(async () => {
      if (stopping || runtime.session !== session) return;
      resetSessionIndicators();
      btw.close(); view.agents.clear(); view.clearTranscript();
      view.message('Session changed on disk; reloaded the latest history.');
      await replay(runtime, view, true);
      if (pendingPrompt) view.userMessage(pendingPrompt);
      view.setSessionTitle(session.summary?.title ?? '');
      await Promise.all([refreshCommands(), refreshStatus(), warnings()]);
    });
    session.setApprovalHandler(approve);
    session.setQuestionHandler(question);
    if (session.getResumeState()?.warning) view.notice(`Warning: ${session.getResumeState()!.warning}`);
    void warnings();
    unsubscribe = session.onEvent(event => {
      if (stopping || runtime.session !== session) return;
      if (event.type === 'tool.updated') oauth.handle(event);
      if (view.updates.handle(event) && event.type === 'tool.result') { view.hideTool(event.agentId, event.toolCallId); view.tui.requestRender(); }
      if (event.type === 'background.task.started' || event.type === 'background.task.terminated') view.prediction.cancel('activity_background');
      else if (event.type.startsWith('subagent.')) view.prediction.cancel('activity_agent_lifecycle');
      if (btw.owns(event.agentId)) {
        if (event.type === 'turn.started') programStatus.updateAgent(event.agentId, 'running');
        else if (event.type === 'turn.ended') programStatus.updateAgent(event.agentId, event.reason);
        return;
      }
      const record = view.agents.apply(event);
      if (record) { programStatus.updateAgent(record.agentId, record.status); view.transcript.agentActivity(record); renderAgents(); }
      if (event.agentId !== 'main') return;
      programStatus.handle(event);
      renderEventNotice(view, event);
      if (event.type === 'turn.step.interrupted') view.finishTurn(event.agentId);
      if (event.type === 'session.meta.updated') {
        const title = event.title ?? event.patch?.['title'];
        if (typeof title === 'string') view.setSessionTitle(title);
        void refreshStatus();
      }
      if (event.type === 'tool.list.updated') void refreshCommands().catch(error => view.error(error));
      if (event.type === 'turn.started') {
        predictionCandidate = undefined;
        view.prediction.cancel('new_turn');
        view.transcript.markTurnStarted(Date.now());
        activeTurnId = event.turnId;
        pendingPrompt = undefined;
        if (event.promptId) resolveSteer(event.promptId, true);
      }
      if (event.type === 'prompt.aborted') resolveSteer(event.promptId);
      if (event.type === 'prompt.completed') resolveSteer(event.promptId, event.reason === 'completed');
      if (event.type === 'turn.ended') {
        activeTurnId = undefined;
        const foreground = view.agents.all().filter(agent => !agent.background && ['running', 'suspended'].includes(agent.status));
        view.agents.finishForeground();
        for (const agent of foreground) programStatus.updateAgent(agent.agentId, agent.status);
        if (event.reason === 'completed') {
          void titles.completed(session.id); view.notifyCompletion();
          if (event.continuation !== 'turn' && view.canShowPrediction()) {
            predictionCandidate = { session, turnId: event.turnId, revision: view.inputRevision };
            if (!busy) setImmediate(predict);
          }
        }
      }
      if (event.type === 'skill.activated') view.message(`Skill activated: ${event.skillName}`);
      else if (event.type === 'background.task.started' || event.type === 'background.task.terminated') view.message(`Background task: ${describeTask(event.info)}`);
      else if (event.type === 'mcp.server.status') view.message(`MCP: ${describeMcp(event.server)}`);
      else if (event.type === 'goal.updated') {
        if (event.snapshot?.status === 'active') runningGoal = true;
        view.message(`Goal: ${describeGoal(event.snapshot)}`);
      }
      if (event.type === 'compaction.completed') view.message('Context compaction completed.');
      else if (event.type === 'compaction.cancelled') view.message('Context compaction cancelled.');
      else if (event.type === 'compaction.blocked') view.notice('Context compaction is blocked.', 'Use /context to inspect usage, /model to change models, or /new to start fresh.');
      if (observingTurn) return;
      activity.handle(event);
      switch (event.type) {
        case 'turn.started': view.beginAssistant(); break;
        case 'assistant.delta': view.delta(event.delta); break;
        case 'thinking.delta': view.thinkingDelta(event.delta); break;
        case 'tool.call.delta': view.toolDelta(event); break;
        case 'tool.call.started': view.toolStarted(event); break;
        case 'tool.updated': {
          const update = toolUpdates.read(event);
          if (update) view.toolProgress(event.agentId, event.toolCallId, update.text, update.replace);
          break;
        }
        case 'tool.result': toolUpdates.finish(event.agentId, event.toolCallId); view.toolResult(event); break;
        case 'turn.ended': toolUpdates.clear(); view.completeTurn(event.reason, event.time ?? Date.now(), event.durationMs); if (!busy) view.setStatus('Idle'); break;
        case 'error': view.error(event); break;
      }
      if (event.type === 'shell.output' && event.commandId === shellId && event.update.text) view.shellDelta(event.update.text);
    });
    try {
      const { goal } = await session.getGoal();
      if (goal && runtime.session === session) await reconcilePromotedGoal(session, goal.goalId);
    } catch (error) {
      if (!stopping && runtime.session === session) view.error(error);
    }
  };
  const skillCommands = new Map<string, PromptSkillActivation>();
  const pluginCommands = new Map<string, { pluginId: string; name: string }>();
  let commandVersion = 0;
  const refreshCommands = async () => {
    const session = runtime.session;
    if (!session) return;
    const version = ++commandVersion;
    const [skills, plugins] = await Promise.all([session.listSkills(), session.listPluginCommands()]);
    if (stopping || runtime.session !== session || version !== commandVersion) return;
    skillCommands.clear(); pluginCommands.clear();
    const available = availableSkillCommands(skills, new Set(commands.map(command => command.name.toLowerCase())));
    const dynamic: { name: string; description?: string; skillName?: string }[] = available;
    for (const skill of available) skillCommands.set(skill.name, skill.activation);
    for (const plugin of plugins) {
      const name = `${plugin.pluginId}:${plugin.name}`;
      if (commands.some(command => command.name === name) || skillCommands.has(name)) continue;
      pluginCommands.set(name, { pluginId: plugin.pluginId, name: plugin.name });
      dynamic.push({ name, description: plugin.description });
    }
    view.setCommands([...commands, ...dynamic], session.workDir, session.summary?.additionalDirs ?? []);
  };
  const startupQueue: QueuedInput[] = [];
  const queues = new Map<string, QueuedInput[]>();
  const queueFor = (sessionId = runtime.session?.id): QueuedInput[] => {
    if (!sessionId) return startupQueue;
    let queue = queues.get(sessionId);
    if (!queue) { queue = []; queues.set(sessionId, queue); }
    return queue;
  };
  const attachments: string[] = [...runtime.options.attachments ?? []];
  let clipboardDir: string | undefined;
  let pasteTask: Promise<boolean> | undefined;
  view.onPasteMedia = () => {
    pasteTask = (async () => {
      const session = runtime.session;
      if (!session || stopping) return false;
      const media = await readClipboardMedia();
      if (stopping || runtime.session !== session) return true;
      if (!media) return false;
      if (media.kind === 'file') {
        const kind = mediaKindForPath(media.path);
        if (kind !== 'image' && kind !== 'video') return false;
        const source = await stat(media.path);
        if (!source.isFile() || !source.size) throw new Error('Clipboard media must be a nonempty regular file.');
        if (source.size > MAX_MEDIA_BYTES) throw new Error(`Clipboard ${kind} exceeds the ${MAX_MEDIA_MEGABYTES} MiB limit.`);
        clipboardDir ??= await mkdtemp(join(tmpdir(), 'coderai-clipboard-'));
        const path = join(clipboardDir, `${randomUUID()}-${basename(media.path)}`);
        await copyFile(media.path, path);
        const saved = await stat(path);
        if (saved.size !== source.size) { await rm(path, { force: true }); throw new Error('Clipboard media changed while being copied.'); }
        if (stopping || runtime.session !== session) { await rm(path, { force: true }); return true; }
        attachments.push(path);
      } else {
        clipboardDir ??= await mkdtemp(join(tmpdir(), 'coderai-clipboard-'));
        const path = join(clipboardDir, randomUUID());
        await writeFile(path, media.bytes, { mode: 0o600 });
        if (stopping || runtime.session !== session) { await rm(path, { force: true }); return true; }
        attachments.push(path);
      }
      view.message(`Clipboard media staged for the next prompt (${attachments.length} total).`);
      await refreshStatus();
      return true;
    })();
    return pasteTask;
  };
  let statusVersion = 0;
  const refreshStatus = async () => {
    view.setQueue(queueFor());
    const session = runtime.session;
    const version = ++statusVersion;
    if (stopping) return;
    if (!session) { if (!busy && !view.dialogOpen) view.setStatus('Use /setup to connect a model · /help for commands'); return; }
    view.setWorkspaceStatus(session.workDir, attachments);
    try {
      const [status, config, todos, { goal }, tasks] = await Promise.all([session.getStatus(), runtime.harness.getConfig(), session.getTodos(), session.getGoal(), session.listBackgroundTasks({ activeOnly: true })]);
      if (stopping || runtime.session !== session || version !== statusVersion) return;
      const model = status.model ? config.models?.[status.model] : undefined;
      view.setSessionStatus(status, basename(session.workDir), model?.displayName || model?.model || status.model || 'No model', attachments.length, session.id);
      view.footer.setActivity(goal?.status ?? '', tasks.filter(task => task.detached !== false).length);
      view.setTodos(todos);
      if (!busy && !view.dialogOpen) view.setStatus('Idle');
    } catch { /* The session may be closing. */ }
  };
  let finish!: () => void;
  const done = new Promise<void>(resolve => { finish = resolve; });
  const restoreActivity = () => {
    if (!busy || stopping || view.dialogOpen) return;
    if (shellId) view.setActivity('Running shell command');

    else activity.waiting();
  };
  const exit = () => {
    if (stopping) return; stopping = true;
    view.prediction.cancel('shutdown');
    view.dismissDialog();
    btw.close();
    submissionAbort?.abort();
    void runtime.cancelPending().catch(() => {}); finish();
  };
  let lastExitRequest = 0;
  view.onExit = () => {
    if (busy && runtime.session && !view.dialogOpen && Date.now() - lastExitRequest > 3000) {
      lastExitRequest = Date.now();
      view.setStatus('Work is running · press Ctrl+D again within 3 seconds to cancel and exit');
      return;
    }
    exit();
  };
  view.onPlanToggle = () => {
    if (!busy && runtime.session) void submit('/plan');
  };
  view.onExternalEditor = () => {
    if (busy || editing) return;
    editing = true;
    void view.editExternally().catch(error => view.message(`External editor failed: ${String(error)}`)).finally(() => { editing = false; });
  };
  view.onInterrupt = () => { if (btw.cancel()) { view.setStatus('Cancelling side question…'); } else if (busy && runtime.session && !runtime.session.isClosed) { activity.cancel(); submissionAbort?.abort(); const cancellation = shellId ? runtime.session.cancelShellCommand(shellId) : runtime.cancelPending(); void cancellation.catch(error => view.message(`Cancellation failed: ${String(error)}`)); view.setStatus('Cancelling…'); } else if (btw.close()) { /* Return to main conversation. */ } else if (view.editor.getText()) { view.editor.setText(''); view.message('Draft cleared. Press Ctrl+C again to exit.'); } else exit(); };
  let lastIdleEscape = 0;
  view.onEscape = () => {
    if (btw.close()) return true;
    if (busy) { lastIdleEscape = 0; view.onInterrupt?.(); return true; }
    if (view.editor.getText()) { lastIdleEscape = 0; return false; }
    if (Date.now() - lastIdleEscape < 1000) {
      lastIdleEscape = 0;
      void submit('/undo').catch(error => view.message(String(error)));
    } else lastIdleEscape = Date.now();
    return true;
  };
  const steer = async (session: Session, text: string) => {
    const id = randomUUID();
    steering.set(id, view.pendingSteer(text));
    try {
      const result = await session.steer(text, { promptId: id });
      if (stopping || runtime.session !== session) { resolveSteer(id); return; }
      if (result.state === 'running') resolveSteer(id, true);
      else if (result.state === 'blocked') { resolveSteer(id); throw new Error('The session blocked the follow-up.'); }
      view.message(result.state === 'queued' ? 'Steering queued until the agent is available' : 'Steering sent');
    } catch (error) {
      resolveSteer(id);
      if (!stopping && runtime.session === session) {
        if (!view.editor.getText()) view.editor.setText(text);
        view.error(error);
      }
    }
  };
  view.onSteer = () => {
    const text = view.editor.getText();
    if (!busy || !runtime.session || !text.trim()) return;
    if (!observingTurn) { view.message('Steering is available during an agent turn.'); return; }
    if (attachments.length) { view.message('Steering does not support staged attachments. Send or clear them first.'); return; }
    view.editor.setText('');
    void steer(runtime.session, text);
  };
  view.canSubmitOppositeFollowUp = () => busy && !!runtime.session;
  view.onRecallQueue = () => {
    const queue = queueFor();
    if (!busy || !queue.length) return false;
    const item = queue.pop()!;
    if (item.attachments?.length) attachments.unshift(...item.attachments);
    view.editor.setText(item.text);
    view.message('Queued input recalled.');
    void refreshStatus();
    return true;
  };
  let openingTasks = false;
  const openTaskBrowser = async () => {
    const session = runtime.session;
    if (!session || openingTasks) return;
    openingTasks = true;
    try {
      if (busy) {
        const tasks = await session.listBackgroundTasks({ activeOnly: true });
        if (stopping || runtime.session !== session) return;
        const foreground = tasks.find(isDetachableTask);
        if (foreground && busy) {
          const detached = await session.detachBackgroundTask(foreground.taskId);
          if (detached?.detached) {
            setDetachHint(false);
            view.message(`Moved to background: ${detached.description || detached.taskId}`);
            return;
          }
        }
      }
      await submit('/tasks');
    } finally { openingTasks = false; }
  };
  view.onTaskBrowser = () => { void openTaskBrowser().catch(error => { if (!stopping) view.error(error); }); };
  let pollingTasks = false;
  let hintVisible = false;
  const setDetachHint = (visible: boolean) => {
    if (visible === hintVisible) return;
    hintVisible = visible;
    view.setDetachHint(visible);
  };
  const detachHintTimer = setInterval(() => {
    const session = runtime.session;
    if (!busy || !session || stopping) { setDetachHint(false); return; }
    if (pollingTasks || view.dialogOpen) return;
    pollingTasks = true;
    void session.listBackgroundTasks({ activeOnly: true }).then(tasks => {
      if (!stopping && runtime.session === session) setDetachHint(busy && tasks.some(task => isDetachableTask(task) && Date.now() - task.startedAt >= 10_000));
    }).catch(() => { if (!stopping) setDetachHint(false); }).finally(() => { pollingTasks = false; });
  }, 1000);
  detachHintTimer.unref();
  view.onManageAttachments = () => {
    if (!attachments.length) { view.setStatus('No attachments staged.'); return; }
    const staged = [...attachments];
    void view.choose('Remove staged attachment\nChoose a file to remove. Esc keeps all files.', staged.map((path, index) => {
      const item = view.attachmentPane.entries[index];
      return { value: String(index), label: `${index + 1}. ${basename(path)}`, description: `${item?.mimeType ?? 'unknown'} · ${path}${item?.notice ? ` · ${item.notice}` : ''}` };
    })).then(async answer => {
      if (answer !== '' && attachments[Number(answer)] === staged[Number(answer)]) {
        attachments.splice(Number(answer), 1);
      }
      await refreshStatus();
      restoreActivity();
    }).catch(error => view.error(error));
  };
  const submit = async (text: string, queued?: QueuedInput, queuedObjective?: string, oppositeFollowUp = false) => {
    if (stopping) return;
    predictionCandidate = undefined; view.prediction.cancel(queued ? 'queue' : 'submit');
    const match = text.match(/^(\/\S+)(?=\s|$)/);
    if (match && commandAliases[match[1]!]) text = commandAliases[match[1]!]! + text.slice(match[1]!.length);
    if (/^\/goal\s+resume\s*$/.test(text)) text = '/goal resume';
    if (text === '/quit' || text === '/exit') { exit(); return; }
    if (/^\/find(?:\s|$)/.test(text)) { await command(runtime, view, text); return; }
    if (!runtime.session && !busy) {
      if (/^\/(help|settings|config|reload-tui|theme|editor|experiments|experimental|doctor|secondary-model|subagent-model|plugins|skills)(?:\s|$)/.test(text)) { await command(runtime, view, text); await refreshStatus(); return; }
      if (text !== '/setup') { view.notice('Connect a model with /setup before starting a conversation.'); return; }
      busy = true;
      try {
        await command(runtime, view, text);
        if (stopping) return;
        await runtime.open(); await observeBackground(); await refreshCommands();
        view.message(`Session ${runtime.session!.id}`);
        if (runtime.options.resume) await replay(runtime, view, true);
      } catch (error) { view.error(error); }
      finally { await finishSubmission(); }
      return;
    }
    if (runtime.session && /^\/(tasks|output|stop)(?:\s|$)/.test(text)) {
      try { await command(runtime, view, text); } catch (error) { view.error(error); }
      await refreshStatus(); restoreActivity(); return;
    }
    if (text === '/attach' || text.startsWith('/attach ')) {
      const arg = text.slice('/attach'.length).trim();
      if (!arg || arg === 'list') view.message(attachments.length ? `Attachments for the next prompt:\n${attachments.map((path, index) => `${index + 1}. ${path}`).join('\n')}` : 'No attachments staged.');
      else if (arg === 'clear') { attachments.length = 0; view.message('Attachments cleared.'); }
      else if (arg.startsWith('remove ')) {
        const index = Number(arg.slice(7));
        if (!Number.isInteger(index) || index < 1 || index > attachments.length) view.message('Usage: /attach remove NUMBER');
        else { attachments.splice(index - 1, 1); view.message(`Removed attachment ${index}.`); }
      } else {
        const path = arg.startsWith('-- ') ? arg.slice(3).trim() : arg;
        if (!path || path === '--') view.message('Usage: /attach PATH');
        else { attachments.push(path); view.message(`Attachment staged: ${path}`); }
      }
      await refreshStatus(); return;
    }
    if (text === '/goal next' || text.startsWith('/goal next ')) {
      try {
        const session = runtime.session;
        if (!session) { view.message('No active conversation.'); return; }
        const arg = text.slice('/goal next'.length).trim();
        if (!arg || arg === 'list') {
          const { goals } = await readGoalQueue(session);
          view.message(goals.length ? `Upcoming goals:\n${goals.map((goal, index) => `${index + 1}. ${goal.objective}`).join('\n')}` : 'No upcoming goals.');
          return;
        }
        if (arg === 'manage') {
          const { goals } = await readGoalQueue(session);
          if (!goals.length) { view.message('No upcoming goals.'); return; }
          const id = await view.choose('Choose an upcoming goal:', goals.map((goal, index) => ({ value: goal.id, label: `${index + 1}. ${goal.objective}` })));
          if (!id) return;
          const action = await view.choose('Choose an action:', [{ value: 'edit', label: 'Edit' }, { value: 'up', label: 'Move up' }, { value: 'down', label: 'Move down' }, { value: 'remove', label: 'Remove' }]);
          if (!action) return;
          if (action === 'remove') await removeGoalQueueItem(session, { goalId: id });
          else if (action === 'up' || action === 'down') await moveGoalQueueItem(session, { goalId: id, direction: action });
          else {
            const objective = await view.ask('Enter the replacement goal objective:', 'Enter objective · Esc cancel');
            if (!objective.trim()) return;
            await updateGoalQueueItem(session, { goalId: id, objective });
          }
          view.message('Upcoming goals updated.'); return;
        }
        const edit = arg.match(/^(remove|up|down)\s+(\d+)$/);
        if (edit) {
          const { goals } = await readGoalQueue(session); const goal = goals[Number(edit[2]) - 1];
          if (!goal) throw new Error('No upcoming goal with that number.');
          if (edit[1] === 'remove') await removeGoalQueueItem(session, { goalId: goal.id });
          else await moveGoalQueueItem(session, { goalId: goal.id, direction: edit[1] as 'up' | 'down' });
          view.message('Upcoming goals updated.'); return;
        }
        const objective = arg.startsWith('-- ') ? arg.slice(3).trim() : arg;
        const { goal } = await session.getGoal();
        if (!goal && !busy) { void submit(`/goal ${objective}`); return; }
        await appendGoalQueueItem(session, { objective }); view.message(`Upcoming goal queued: ${objective}`);
      } catch (error) { view.message(`Goal error: ${error instanceof Error ? error.message : String(error)}`); }
      return;
    }
    if (runtime.session && /^\/goal\s+edit(?:\s|$)/.test(text)) {
      await command(runtime, view, text);
      await refreshStatus();
      return;
    }
    if (text === '/goal resume' && !queuedObjective) {
      const session = runtime.session;
      if (!session) { view.message('No active conversation.'); return; }
      if (shellId) {
        resumeAfterShell = true;
        view.message('Goal resume requested after the shell command.');
        return;
      }
      if (observingTurn && activeTurnId !== undefined) {
        try { await session.resumeGoal({ continueIfPaused: true, continueIfBlocked: true }); }
        catch (error) { view.message(`Goal error: ${error instanceof Error ? error.message : String(error)}`); }
        return;
      }
    }
    if (text === '/goal' || text === '/goal status' || text === '/goal pause' || text === '/goal cancel') {
      try {
        if (!runtime.session) { view.message('No active conversation.'); return; }
        if (text === '/goal pause' || text === '/goal cancel') {
          resumeAfterShell = false;
          if (text.endsWith('pause')) await runtime.session.pauseGoal(); else await runtime.session.cancelGoal();
          if (runningGoal) {
            if (activeTurnId === undefined) await runtime.cancelPending();
            else await runtime.session.cancel({ turnId: activeTurnId });
          }
          view.message(text.endsWith('pause') ? 'Goal paused.' : 'Goal cancelled.');
        } else {
          const { goal } = await runtime.session.getGoal();
          view.message(goal ? `Goal: ${goal.objective}\nStatus: ${goal.status} · turns ${goal.turnsUsed} · tokens ${goal.tokensUsed}` : 'No active goal.');
        }
      } catch (error) { view.message(`Goal error: ${error instanceof Error ? error.message : String(error)}`); }
      return;
    }
    if (text === '/queue' || text.startsWith('/queue ')) {
      const queue = queueFor();
      const arg = text.slice('/queue'.length).trim();
      if (arg === 'clear') { queue.length = 0; view.message('Queue cleared.'); }
      else if (arg.startsWith('remove ')) {
        const index = Number(arg.slice(7));
        if (!Number.isInteger(index) || index < 1 || index > queue.length) view.message('Usage: /queue remove <number>');
        else { queue.splice(index - 1, 1); view.message(`Removed queued item ${index}.`); }
      } else if (arg) view.message('Usage: /queue [clear|remove NUMBER]');
      else view.message(queue.length ? `Queued input:\n${queue.map((item, index) => `${index + 1}. ${item.text}${item.attachments?.length ? ` (${item.attachments.length} attachments)` : ''}`).join('\n')}` : 'Queue is empty.');
      await refreshStatus(); return;
    }
    if (runtime.session && (text === '/auto-title' || text.startsWith('/auto-title '))) {
      const mode = text.slice('/auto-title'.length).trim();
      if (mode && mode !== 'on' && mode !== 'off') { view.message('Usage: /auto-title [on|off]'); return; }
      if (mode) {
        await saveAutoSessionTitle(runtime.harness.homeDir, mode === 'on'); await view.reloadPreferences();
      }
      view.message(`Automatic session titles: ${autoTitleEnabled ? 'on' : 'off'}`); return;
    }
    if (runtime.session && (text === '/btw' || text.startsWith('/btw '))) {
      const argument = text.slice(4).trim();
      if (argument === 'close') { if (btw.close()) view.message('Side question closed.'); return; }
      if (btw.isRunning) { view.message('Wait for /btw to finish before sending another question.'); return; }
      const question = argument || (await view.ask('Side question:', 'Enter question · Esc cancel')).trim();
      if (question && !stopping) await btw.open(runtime.session, question, inlineSkillActivations(question, skillCommands));
      return;
    }
    if (!queued && btw.isActive && !text.startsWith('/') && !text.startsWith('!')) {
      if (!btw.send(text, inlineSkillActivations(text, skillCommands))) { view.editor.setText(text); view.message('Wait for /btw to finish before sending another question.'); }
      return;
    }
    if (busy) {
      const session = runtime.session;
      const name = text.split(/\s+/)[0]!;
      const followUp = oppositeFollowUp ? (followUpBehavior === 'queue' ? 'steer' : 'queue') : followUpBehavior;
      if (text.startsWith('/steer ') && session) {
        if (!observingTurn) view.message('Steering is available during an agent turn.');
        else await steer(session, text.slice(7));
      } else if (session && (busyCommands.has(name) || busyQueries.has(text))) {
        try { await command(runtime, view, text, activeTurnId); await refreshStatus(); }
        finally { restoreActivity(); }
      } else if (session && observingTurn && followUp === 'steer' && !attachments.length &&
        !text.startsWith('/') && !text.startsWith('!') && swarmTask(text) === undefined && !inlineSkillActivations(text, skillCommands).length) {
        await steer(session, text);
      } else {
        const queue = queueFor();
        const takesMedia = swarmTask(text) !== undefined || !text.startsWith('/') && !text.startsWith('!') ||
          (text.startsWith('/goal ') && text !== '/goal resume') || skillCommands.has(name.slice(1)) || pluginCommands.has(name.slice(1));
        const staged = takesMedia ? attachments.splice(0) : [];
        queue.push({ text, attachments: staged }); view.message(`Queued (${queue.length}): ${text}`); await refreshStatus();
      }
      return;
    }
    busy = true;
    const session = runtime.session!;
    let staged = queued?.attachments ?? [];
    let turnStarted = false;
    let followGoal = false;
    let turnReason: string | undefined;
    let reportedError = false;
    try {
      let dispatch: Parameters<Runtime['run']>[4];
      let prompt = text;
      let skill: PromptSkillActivation | undefined;
      let plugin: { pluginId: string; name: string } | undefined;
      let commandArgs = '';
      let goalAction: (() => Promise<unknown>) | undefined;
      if (text.startsWith('/goal ')) {
        const argument = text.slice(6).trim();
        if (!argument) { view.message('Usage: /goal <objective>|status|pause|resume|cancel|replace <objective>'); return; }
        if (argument === 'resume') {
          if (queuedObjective) prompt = queuedObjective;
          else dispatch = 'resume-goal';
        }
        else {
          const replace = argument.startsWith('replace ');
          prompt = replace ? argument.slice(8).trim() : argument;
          if (!prompt) { view.message('Provide a goal objective.'); return; }
          goalAction = () => session.createGoal({ objective: prompt, replace });
        }
        followGoal = true;
      } else if (text === '/tower teardown') {
        prompt = TOWER_TEARDOWN_PROMPT;
      } else if (swarmTask(text) !== undefined) {
        try {
          if (!await startSwarm(runtime, view, text, 'task')) return;
        } catch (error) {
          view.editor.setText(text); throw error;
        }
        prompt = swarmTask(text)!;
      } else if (text.startsWith('/')) {
        if (await command(runtime, view, text)) {
          if (runtime.session?.id !== session.id) {
            attachments.length = 0;
            if (queueFor(session.id).length) view.message('Queued input is held for the previous session.');
          }
          await observeBackground(); await refreshCommands(); return;
        }
        const [rawName, ...args] = text.trim().split(/\s+/);
        const name = rawName!.slice(1);
        skill = skillCommands.get(name);
        plugin = pluginCommands.get(name);
        commandArgs = args.join(' ');
        if (!skill && !plugin) { view.message('Unknown command. Use /help.'); return; }
      }
      if (text.startsWith('!')) {
        const shellCommand = text.slice(1).trim();
        if (!shellCommand) { view.message('Enter a shell command after !'); return; }
        shellId = randomUUID();
        view.message(`Shell: ${shellCommand}`); view.setActivity('Running shell command', `$ ${shellCommand}`);
        view.beginShell();
        try {
          const result = await session.runShellCommand(shellCommand, { commandId: shellId });
          if (result.stdout) view.message(result.stdout);
          if (result.stderr) view.message(result.stderr);
          view.message(result.backgrounded ? 'Shell command backgrounded.' : result.isError ? 'Shell command failed.' : 'Shell command completed.');
        } finally { view.endShell(); shellId = undefined; }
      } else {
        const controller = new AbortController();
        submissionAbort = controller;
        if (!queued && !queuedObjective && dispatch !== 'resume-goal') staged = attachments.splice(0);
        let input: PromptInput | undefined;
        if (staged.length) {
          view.setWorkspaceStatus(session.workDir, attachments);
          input = await attachmentPrompt(runtime.harness, session, plugin ? commandArgs : prompt, staged, session.workDir, plugin ? 'references' : 'parts', controller.signal);
        }
        controller.signal.throwIfAborted();
        if (goalAction) await goalAction();
        if (followGoal && dispatch !== 'resume-goal') view.message(`Goal started: ${prompt}`);
        const inline = inlineSkillActivations(text, skillCommands);
        if (skill) {
          const activation = { ...skill, args: commandArgs || undefined };
          dispatch = (current, promptId, signal) => current.promptWithSkills(input ?? prompt, [activation, ...inline.filter(item => item.name !== activation.name || item.path !== activation.path)], { promptId, signal });
        } else if (plugin) {
          const { pluginId, name } = plugin;
          const args = input ? input.filter(part => part.type === 'text').map(part => part.text).join('\n\n') : commandArgs;
          dispatch = (current, promptId, signal) => current.activatePluginCommand(pluginId, name, args || undefined, { promptId, signal });
        } else if (inline.length) {
          dispatch = (current, promptId, signal) => current.promptWithSkills(input ?? prompt, inline, { promptId, signal });
        } else if (input) {
          const mediaInput = input;
          dispatch = (current, promptId, signal) => current.prompt(mediaInput, { promptId, signal });
        }
        if (staged.length) view.message(`Attached: ${staged.join(', ')}`);
        if (dispatch !== 'resume-goal') { pendingPrompt = text; view.userMessage(text); }
        activity.waiting();
        observingTurn = true;
        runningGoal = followGoal;
        let goalTurns = 0;
        const todoCalls = new Set<string>();
        try { turnReason = await runtime.run(prompt, (event, owned) => {
          if (event.agentId !== 'main' || event.type.startsWith('subagent.')) return;
          if (owned && event.type === 'turn.started') turnStarted = true;
          activity.handle(event);
          switch (event.type) {
            case 'turn.started':
              if ((goalTurns++ > 0 || dispatch === 'resume-goal') && followGoal) {
                view.beginAssistant(); view.message('Continuing goal…');
              }
              break;
            case 'assistant.delta': view.delta(event.delta); break;
            case 'tool.call.started':
              if (event.agentId === 'main' && event.name === 'TodoList') { todoCalls.add(event.toolCallId); view.hideTool(event.agentId, event.toolCallId); view.beginAssistant(false); }
              else view.toolStarted(event);
              break;
            case 'tool.call.delta':
              if (event.name === 'TodoList') todoCalls.add(event.toolCallId);
              if (!todoCalls.has(event.toolCallId)) view.toolDelta(event);
              break;
            case 'tool.updated': {
              const update = toolUpdates.read(event);
              if (update) view.toolProgress(event.agentId, event.toolCallId, update.text, update.replace);
              break;
            }
            case 'tool.result': {
              toolUpdates.finish(event.agentId, event.toolCallId);
              const todoCall = event.agentId === 'main' && todoCalls.delete(event.toolCallId);
              const todos = todoCall && !event.isError ? todoListFromResult(event.output) : undefined;
              if (todos !== undefined) { view.setTodos(todos); view.showTodos(todos); }
              else {
                if (todoCall) view.toolStarted({ agentId: event.agentId, toolCallId: event.toolCallId, name: 'TodoList' });
                view.toolResult(event);
              }
              if (todoCall) void refreshStatus();
              break;
            }
            case 'thinking.delta': view.thinkingDelta(event.delta); break;
            case 'error':
              if (event.agentId === 'main') { view.error(event); reportedError = true; }
              else view.notice(`Agent ${event.agentId}: ${event.message}`, '', 'error');
              break;
            case 'turn.ended':
              toolUpdates.clear();
              view.completeTurn(event.reason, event.time ?? Date.now(), event.durationMs);
              if (event.agentId === 'main' && event.reason === 'failed' && event.error && !reportedError) { view.error(event.error); reportedError = true; }
              break;

            case 'goal.updated':
              if (event.snapshot?.status === 'active') { followGoal = true; runningGoal = true; }
              break;
            case 'agent.status.updated': if (event.agentId === 'main') void refreshStatus(); break;
            case 'turn.step.completed':
              if (event.agentId === 'main' && event.providerFinishReason === 'filtered') view.notice('The provider filtered the response.', 'Revise the prompt or choose another model with /model.');
              else if (event.agentId === 'main' && event.finishReason === 'max_tokens') view.notice('The model reached its output limit.', 'The response or tool call may be incomplete. Ask the assistant to continue or check the model output limit.');
              break;
          }
        }, approve, question, dispatch, followGoal, true, false, controller.signal); } catch (error) {
          if (followGoal) await session.pauseGoal().catch(() => {});
          throw error;
        } finally { observingTurn = false; runningGoal = false; pendingPrompt = undefined; }
        if (turnReason !== 'completed') {
          view.message(`Turn ${turnReason}`);
          if (turnReason === 'failed' && !reportedError) view.notice('The turn could not finish.', 'Use ↑ to recall your prompt, or /export-debug to save diagnostics.');
          if (turnReason === 'blocked') view.notice('The turn is blocked.', 'Review the messages above and give the assistant the missing information or a new direction.');
        }
      }
    } catch (error) { if (!stopping && !reportedError) view.error(error); }
    finally {
      submissionAbort = undefined;
      if (!stopping && staged.length && !turnStarted && runtime.session === session) {
        attachments.unshift(...staged);
        if (queued) {
          if (!view.editor.getText()) view.editor.setText(text);
          else view.message(`Failed queued prompt (copy to retry): ${text}`);
        }
        view.message(queued ? 'Queued attachments restored. Correct them and submit the prompt again.' : 'Attachments restored for retry.');
      }
      view.finishTurn();
      await finishSubmission(turnReason);
    }
  };
  const submitInput = (text: string, queued?: QueuedInput, queuedObjective?: string) => {
    void submit(text, queued, queuedObjective).catch(error => { if (!stopping) view.error(error); });
  };
  async function finishSubmission(turnReason?: string): Promise<void> {
    let objective: string | undefined;
    if (!stopping) {
      await refreshStatus();
      const session = runtime.session;
      if (!stopping && turnReason === 'completed' && session) {
        try {
          const next = await promoteNextGoalQueueItem(session, async entry => {
            const { goal } = await session.getGoal();
            if (stopping || (goal && goal.status !== 'complete')) return false;
            await session.createGoal({ objective: entry.objective, goalId: entry.id, replace: goal?.status === 'complete' });
            return true;
          });
          objective = next?.objective;
        } catch (error) { if (!stopping) view.message(`Upcoming goal error: ${error instanceof Error ? error.message : String(error)}`); }
      }
    }
    busy = false;
    setDetachHint(false);
    if (stopping) return;
    if (resumeAfterShell) {
      resumeAfterShell = false;
      submitInput('/goal resume');
      return;
    }
    if (objective) {
      view.message(`Starting upcoming goal: ${objective}`);
      submitInput('/goal resume', undefined, objective);
      return;
    }
    const queue = queueFor();
    const next = runtime.session ? queue.shift() : undefined;
    view.setQueue(queue);
    if (next) submitInput(next.text, next);
    else if (!view.dialogOpen) {
      view.setStatus(runtime.session ? 'Idle' : 'Use /setup to connect a model · /help for commands');
      predict();
    }
  }
  view.onSubmit = (text, oppositeFollowUp) => {
    void submit(text, undefined, undefined, oppositeFollowUp).catch(error => { if (!stopping) view.error(error); });
  };
  process.on('SIGTERM', exit); process.on('SIGINT', exit);
  view.start();
  try {
    try {
      await runtime.trust((text, workDir) => view.trustWorkspace(workDir, !runtime.session, text));
    } catch (error) {
      if (stopping) return;
      throw error;
    }
    if (stopping) return;
    try { await runtime.open(); }
    catch (error) {
      if (!(error instanceof ModelSetupRequired)) throw error;
      view.notice(error.message, 'Use /setup to connect a provider and model.');
    }
    if (runtime.session) {
      await observeBackground(); await refreshCommands();
      if (stopping) return;
      view.message(`Session ${runtime.session.id}`);
      if (runtime.options.resume) await replay(runtime, view, true);
    }
    if (stopping) return;
    await finishSubmission();
    await done;
  } finally {
    stopping = true;
    if (agentRender) clearTimeout(agentRender);
    clearInterval(detachHintTimer);
    unsubscribe?.();
    if (observedSession && !observedSession.isClosed) observedSession.setStaleReloadHandler(undefined);
    view.stop();
    await Promise.all([btw.dispose(), view.flushHistory(), pasteTask?.catch(() => {})]);
    if (clipboardDir) await rm(clipboardDir, { recursive: true, force: true });
    process.off('SIGTERM', exit); process.off('SIGINT', exit);
  }
}
