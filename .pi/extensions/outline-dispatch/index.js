/**
 * outline-dispatch — project-local pi extension for the Ollie
 * detailed-outline pipeline.
 *
 * Registers a single `outline-dispatch` tool that delegates work to
 * project-local mapper / verifier agents (.pi/agents/*.md), each running in a
 * separate isolated `pi` subprocess.
 *
 * Contract (intentionally tight):
 *   - Exactly one mode per call: single (agent + task) or parallel (tasks[]).
 *   - Parallel calls are hard-capped by OUTLINE_MAX_CONCURRENCY (default 2).
 *     Calling with more tasks fails fast with a clear message — waves of
 *     work must be issued explicitly, never silently queued.
 *   - The agent's final message is the tool output; per-task details carry
 *     full usage/status for the orchestrator.
 *
 * Plain ESM, zero npm dependencies. Imports are mapped by Pi to its own
 * copies (see docs/extensions.md#available-imports).
 */

import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
    CONFIG_DIR_NAME,
    parseFrontmatter,
    getAgentDir,
} from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';

const DEFAULT_MAX_CONCURRENCY = 2;
const PER_TASK_OUTPUT_CAP = 50 * 1024;

const MAX_TASK_TEXT_CHARS = 200_000;

const maxConcurrency = (() => {
    const raw = Number.parseInt(process.env.OUTLINE_MAX_CONCURRENCY ?? '', 10);
    return Number.isFinite(raw) && raw >= 1 ? raw : DEFAULT_MAX_CONCURRENCY;
})();

// ── Agent discovery (simplified port of the official subagent example) ─────

function loadAgentsFromDir(dir, source) {
    const agents = [];
    if (!fs.existsSync(dir)) return agents;
    let entries;
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
        return agents;
    }
    for (const entry of entries) {
        if (!entry.name.endsWith('.md')) continue;
        if (!entry.isFile() && !entry.isSymbolicLink()) continue;
        const filePath = path.join(dir, entry.name);
        let content;
        try {
            content = fs.readFileSync(filePath, 'utf8');
        } catch {
            continue;
        }
        const { frontmatter, body } = parseFrontmatter(content);
        if (typeof frontmatter.name !== 'string' || typeof frontmatter.description !== 'string') continue;
        const rawTools = frontmatter.tools;
        const tools = Array.isArray(rawTools)
            ? rawTools.filter((t) => typeof t === 'string' && t.trim()).map((t) => t.trim())
            : typeof rawTools === 'string'
              ? rawTools.split(',').map((t) => t.trim()).filter(Boolean)
              : undefined;
        agents.push({
            name: frontmatter.name,
            description: frontmatter.description,
            tools: tools && tools.length > 0 ? tools : undefined,
            model: typeof frontmatter.model === 'string' ? frontmatter.model : undefined,
            systemPrompt: body,
            source,
            filePath,
        });
    }
    return agents;
}

function findNearestProjectAgentsDir(cwd) {
    let currentDir = cwd;
    while (true) {
        const candidate = path.join(currentDir, CONFIG_DIR_NAME, 'agents');
        try {
            if (fs.statSync(candidate).isDirectory()) return candidate;
        } catch {
            /* not found — ascend */
        }
        const parent = path.dirname(currentDir);
        if (parent === currentDir) return null;
        currentDir = parent;
    }
}

function discoverAgents(cwd, scope) {
    const userDir = path.join(getAgentDir(), 'agents');
    const projectAgentsDir = findNearestProjectAgentsDir(cwd);
    const userAgents = scope === 'project' ? [] : loadAgentsFromDir(userDir, 'user');
    const projectAgents = scope === 'user' || !projectAgentsDir ? [] : loadAgentsFromDir(projectAgentsDir, 'project');
    const agentMap = new Map();
    if (scope === 'both') {
        for (const a of userAgents) agentMap.set(a.name, a);
        for (const a of projectAgents) agentMap.set(a.name, a);
    } else if (scope === 'user') {
        for (const a of userAgents) agentMap.set(a.name, a);
    } else {
        for (const a of projectAgents) agentMap.set(a.name, a);
    }
    return { agents: Array.from(agentMap.values()), projectAgentsDir };
}

function resolveAgent(cwd, agentScope, agentName) {
    const discovery = discoverAgents(cwd, agentScope);
    const agent = discovery.agents.find((a) => a.name === agentName);
    return { agent, cwd, available: discovery.agents };
}

// ── Prompt temp file ────────────────────────────────────────────────────────

async function writePromptToTempFile(agentName, prompt) {
    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pi-outline-dispatch-'));
    const safeName = agentName.replace(/[^\w.-]+/g, '_');
    const filePath = path.join(tmpDir, `prompt-${safeName}.md`);
    await fs.promises.writeFile(filePath, prompt, { encoding: 'utf8', mode: 0o600 });
    return { dir: tmpDir, filePath };
}

function getPiInvocation(args) {
    const currentScript = process.argv[1];
    const isBunVirtualScript =
        currentScript !== undefined &&
        (currentScript.startsWith('/$bunfs/root/') || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(currentScript));
    if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
        return { command: process.execPath, args: [currentScript, ...args] };
    }
    return { command: 'pi', args };
}

// ── Output formatting ───────────────────────────────────────────────────────

function formatTokens(count) {
    if (count < 1000) return String(count);
    if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
    if (count < 1000000) return `${Math.round(count / 1000)}k`;
    return `${(count / 1000000).toFixed(1)}M`;
}

function formatUsageStats(usage) {
    const parts = [];
    if (usage.turns) parts.push(`${usage.turns} turn${usage.turns > 1 ? 's' : ''}`);
    if (usage.input) parts.push(`↑${formatTokens(usage.input)}`);
    if (usage.output) parts.push(`↓${formatTokens(usage.output)}`);
    if (usage.cacheRead) parts.push(`R${formatTokens(usage.cacheRead)}`);
    if (usage.cacheWrite) parts.push(`W${formatTokens(usage.cacheWrite)}`);
    if (usage.cost) parts.push(`$${usage.cost.toFixed(4)}`);
    if (usage.contextTokens) parts.push(`ctx:${formatTokens(usage.contextTokens)}`);
    return parts.join(' ');
}

function getFinalOutput(messages) {
    for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i];
        if (msg.role === 'assistant') {
            for (const part of msg.content ?? []) {
                if (part.type === 'text') return part.text;
            }
        }
    }
    return '';
}

function truncateOutput(output) {
    const byteLength = Buffer.byteLength(output, 'utf8');
    if (byteLength <= PER_TASK_OUTPUT_CAP) return output;
    let truncated = output.slice(0, PER_TASK_OUTPUT_CAP);
    while (Buffer.byteLength(truncated, 'utf8') > PER_TASK_OUTPUT_CAP) truncated = truncated.slice(0, -1);
    return `${truncated}\n\n[Output truncated: ${byteLength - Buffer.byteLength(truncated, 'utf8')} bytes omitted]`;
}

// ── Single-task runner ──────────────────────────────────────────────────────

async function runSingleAgent(resolved, task, signal, onUpdate, dispatchDefaults) {
    const agent = resolved.agent;
    const agentName = agent ? agent.name : task.agent ?? '?';
    if (!agent) {
        const available = resolved.available.map((a) => `"${a.name}"`).join(', ') || 'none';
        return {
            agent: agentName,
            agentSource: 'unknown',
            task: task.task,
            status: 'failed',
            exitCode: null,
            messages: [],
            stderr: '',
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
            errorMessage: `Unknown agent: "${task.agent}". Available agents: ${available}.`,
        };
    }

    const args = ['--mode', 'json', '-p', '--no-session'];
    const model = agent.model ?? dispatchDefaults?.model;
    if (model) args.push('--model', model);
    if (agent.tools && agent.tools.length > 0) args.push('--tools', agent.tools.join(','));

    if (signal?.aborted) {
        return {
            agent: agentName, agentSource: agent.source, task: task.task, status: 'aborted',
            exitCode: null, messages: [], stderr: '',
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
            errorMessage: 'Subagent was aborted before starting',
        };
    }

    let tmpPromptDir = null;
    let tmpPromptPath = null;
    const currentResult = {
        agent: agentName,
        agentSource: agent.source,
        task: task.task,
        status: 'running',
        exitCode: null,
        messages: [],
        stderr: '',
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
    };

    const emitUpdate = () => {
        onUpdate?.({
            content: [{ type: 'text', text: getFinalOutput(currentResult.messages) || '(running...)' }],
        });
    };

    try {
        if (agent.systemPrompt.trim()) {
            const tmp = await writePromptToTempFile(agent.name, agent.systemPrompt);
            tmpPromptDir = tmp.dir;
            tmpPromptPath = tmp.filePath;
            args.push('--append-system-prompt', tmpPromptPath);
        }

        if (signal?.aborted) {
            currentResult.status = 'aborted';
            currentResult.errorMessage = 'Subagent was aborted before starting';
            return currentResult;
        }

        args.push(`Task: ${task.task}`);
        emitUpdate();

        let wasAborted = false;
        const outcome = await new Promise((resolve) => {
            const invocation = getPiInvocation(args);
            let settled = false;
            let exited = false;
            let closed = false;
            let killTimer;
            let buffer = '';

            const processLine = (line) => {
                if (!line.trim()) return;
                let event;
                try {
                    event = JSON.parse(line);
                } catch {
                    return;
                }
                if (event.type !== 'message_end') return;
                const eventMessage = event.message;
                if (
                    eventMessage.role !== 'user' &&
                    eventMessage.role !== 'assistant' &&
                    eventMessage.role !== 'toolResult'
                ) {
                    return;
                }
                const message = eventMessage;
                currentResult.messages.push(message);
                if (message.role === 'assistant') {
                    currentResult.usage.turns++;
                    currentResult.usage.input += message.usage?.input ?? 0;
                    currentResult.usage.output += message.usage?.output ?? 0;
                    currentResult.usage.cacheRead += message.usage?.cacheRead ?? 0;
                    currentResult.usage.cacheWrite += message.usage?.cacheWrite ?? 0;
                    currentResult.usage.cost += message.usage?.cost?.total ?? 0;
                    currentResult.usage.contextTokens = message.usage?.totalTokens ?? 0;
                    currentResult.model = message.model;
                    currentResult.stopReason = message.stopReason;
                    currentResult.errorMessage = message.errorMessage;
                }
                emitUpdate();
            };

            const finish = (result) => {
                if (settled) return;
                settled = true;
                closed = true;
                if (killTimer) clearTimeout(killTimer);
                if (signal) signal.removeEventListener('abort', abortProcess);
                resolve(result);
            };
            const abortProcess = () => {
                if (closed || exited || proc.exitCode !== null || proc.signalCode !== null) return;
                if (!proc.kill('SIGTERM')) return;
                wasAborted = true;
                killTimer = setTimeout(() => {
                    if (!closed && !exited) proc.kill('SIGKILL');
                }, 5000);
            };

            let proc;
            try {
                proc = spawn(invocation.command, invocation.args, {
                    cwd: resolved.cwd,
                    shell: false,
                    stdio: ['ignore', 'pipe', 'pipe'],
                });
            } catch (error) {
                finish({
                    code: null,
                    signal: null,
                    spawnError: error instanceof Error ? error : new Error(String(error)),
                });
                return;
            }

            proc.stdout?.on('data', (data) => {
                buffer += data.toString();
                const lines = buffer.split('\n');
                buffer = lines.pop() || '';
                for (const line of lines) processLine(line);
            });
            proc.stderr?.on('data', (data) => {
                currentResult.stderr += data.toString();
            });
            proc.on('exit', () => {
                exited = true;
            });
            proc.on('close', (code, terminationSignal) => {
                if (buffer.trim()) processLine(buffer);
                finish({ code, signal: terminationSignal });
            });
            proc.on('error', (error) => {
                finish({ code: null, signal: null, spawnError: error });
            });

            if (signal) {
                if (signal.aborted) abortProcess();
                else signal.addEventListener('abort', abortProcess, { once: true });
            }
        });

        currentResult.exitCode = outcome.code;
        currentResult.terminationSignal = outcome.signal ?? undefined;

        if (wasAborted) {
            currentResult.status = 'aborted';
            currentResult.errorMessage ||= 'Subagent was aborted';
        } else if (outcome.spawnError) {
            currentResult.status = 'failed';
            currentResult.errorMessage = `Failed to spawn subagent: ${outcome.spawnError.message}`;
        } else if (outcome.signal) {
            currentResult.status = 'failed';
            currentResult.errorMessage ||= `Subagent terminated by signal ${outcome.signal}`;
        } else if (outcome.code !== 0) {
            currentResult.status = 'failed';
            currentResult.errorMessage ||= `Subagent exited with code ${outcome.code}`;
        } else if (currentResult.stopReason === 'aborted') {
            currentResult.status = 'aborted';
        } else if (currentResult.stopReason === 'error') {
            currentResult.status = 'failed';
        } else {
            currentResult.status = 'completed';
        }
        return currentResult;
    } finally {
        if (tmpPromptPath) {
            try {
                await fs.promises.unlink(tmpPromptPath);
            } catch {
                /* ignore */
            }
        }
        if (tmpPromptDir) {
            try {
                await fs.promises.rmdir(tmpPromptDir);
            } catch {
                /* ignore */
            }
        }
    }
}

// ── Tool ────────────────────────────────────────────────────────────────────

const TaskItem = Type.Object({
    agent: Type.String({ description: 'Name of the agent to invoke' }),
    task: Type.String({ description: 'Task to delegate to the agent' }),
});

const Params = Type.Object({
    agent: Type.Optional(Type.String({ description: 'Agent name (single mode)' })),
    task: Type.Optional(Type.String({ description: 'Task text (single mode)' })),
    tasks: Type.Optional(
        Type.Array(TaskItem, { description: 'Tasks for parallel mode (max = OUTLINE_MAX_CONCURRENCY)' }),
    ),
    agentScope: Type.Optional(
        Type.String({ description: 'Which agent directories to load: "project" (default), "user" or "both"' }),
    ),
    confirmProjectAgents: Type.Optional(
        Type.Boolean({ description: 'Prompt before running project-local agents. Default: true.', default: true }),
    ),
});

function isFailedResult(result) {
    return result.status === 'failed' || result.status === 'aborted';
}

function buildDetails(mode, results, isError) {
    return { mode, results, isError, concurrency: maxConcurrency };
}

export default function (pi) {
    // Propagate isError state through the tool_result hook.
    pi.on('tool_result', (event) => {
        if (event.toolName !== 'outline-dispatch') return;
        const details = event.details;
        if (details?.isError) return { isError: true };
    });

    pi.registerTool({
        name: 'outline-dispatch',
        label: 'Outline Dispatch',
        description:
            'Delegate outline-generation tasks to specialized project-local agents with isolated context windows. ' +
            'Modes: single (agent + task) or parallel (tasks array). ' +
            `Parallel calls are hard-capped at ${maxConcurrency} task(s) (OUTLINE_MAX_CONCURRENCY env var).`,
        parameters: Params,

        async execute(_toolCallId, params, signal, onUpdate, ctx) {
            const agentScope = params.agentScope ?? 'project';
            if (!['project', 'user', 'both'].includes(agentScope)) {
                return {
                    content: [{ type: 'text', text: `Unknown agentScope: "${agentScope}"` }],
                    details: buildDetails('single', [], true),
                };
            }
            const discovery = discoverAgents(ctx.cwd, agentScope);
            const agents = discovery.agents;
            const hasChain = false; // chain mode intentionally unsupported
            const hasTasks = (params.tasks?.length ?? 0) > 0;
            const hasSingle = Boolean(params.agent && params.task);
            const modeCount = Number(hasChain) + Number(hasTasks) + Number(hasSingle);

            if (modeCount !== 1) {
                const available = agents.map((a) => `${a.name} (${a.source})`).join(', ') || 'none';
                return {
                    content: [
                        {
                            type: 'text',
                            text: `Invalid parameters: provide exactly one of (agent + task) or tasks[].\nAvailable agents: ${available}`,
                        },
                    ],
                    details: buildDetails('single', [], true),
                };
            }

            const confirmProjectAgents = params.confirmProjectAgents ?? true;

            // Project-agent confirmation (same security model as the official example).
            if (agentScope !== 'user' && confirmProjectAgents && ctx.hasUI) {
                const projectAgentNames = new Set();
                const collectNames = hasTasks ? params.tasks.map((t) => t.agent) : [params.agent];
                for (const name of collectNames) {
                    if (agents.find((a) => a.name === name)?.source === 'project') projectAgentNames.add(name);
                }
                if (projectAgentNames.size > 0) {
                    const trustedDir =
                        ctx.isProjectTrusted?.() && discovery.projectAgentsDir
                            ? fs.realpathSync(discovery.projectAgentsDir)
                            : undefined;
                    const needsConfirm = [...projectAgentNames].some((name) => {
                        const agent = agents.find((a) => a.name === name);
                        return agent && (!trustedDir || fs.realpathSync(path.dirname(agent.filePath)) !== trustedDir);
                    });
                    if (needsConfirm) {
                        const sources = [...projectAgentNames]
                            .map((name) => `- ${name}: ${agents.find((a) => a.name === name).filePath}`)
                            .join('\n');
                        const ok = await ctx.ui.confirm(
                            'Run project-local agents?',
                            `Sources:\n${sources}\n\nProject agents are repo-controlled. Only continue for trusted repositories.`,
                        );
                        if (!ok) {
                            return {
                                content: [{ type: 'text', text: 'Canceled: project-local agents not approved.' }],
                                details: buildDetails(hasTasks ? 'parallel' : 'single', [], false),
                            };
                        }
                    }
                }
            }

            const dispatchDefaults = { model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined };

            const resolved = hasTasks
                ? params.tasks.map((t) => resolveAgent(ctx.cwd, agentScope, t.agent))
                : [resolveAgent(ctx.cwd, agentScope, params.agent)];

            if (hasTasks && params.tasks.length > maxConcurrency) {
                return {
                    content: [
                        {
                            type: 'text',
                            text:
                                `Parallel call exceeds the concurrency cap (${maxConcurrency}). ` +
                                `Split into waves of <= ${maxConcurrency} task(s). (Set OUTLINE_MAX_CONCURRENCY to change.)`,
                        },
                    ],
                    details: buildDetails('parallel', [], true),
                };
            }

            if (hasSingle && (params.task.length > MAX_TASK_TEXT_CHARS)) {
                return {
                    content: [{ type: 'text', text: `Task text exceeds the ${MAX_TASK_TEXT_CHARS}-character cap.` }],
                    details: buildDetails('single', [], true),
                };
            }

            const results = await Promise.all(
                resolved.map((r, i) => {
                    const task = hasTasks ? params.tasks[i] : { agent: params.agent, task: params.task };
                    return runSingleAgent(r, task, signal, onUpdate, dispatchDefaults);
                }),
            );

            const isError = results.some(isFailedResult);
            const contentLines = [];
            for (const result of results) {
                const usage = formatUsageStats(result.usage);
                const status = result.status;
                const tail = result.errorMessage ? ` — ${result.errorMessage}` : '';
                contentLines.push(`${result.agent} [${status}]${usage ? ' — ' + usage : ''}${tail}`);
            }
            const outputs = results.map((r) => `--- ${r.agent} ---\n${truncateOutput(getFinalOutput(r.messages)) || '(no output)'}`);
            contentLines.push('', ...outputs);

            return {
                content: [{ type: 'text', text: contentLines.join('\n') }],
                details: buildDetails(hasTasks ? 'parallel' : 'single', results, isError),
            };
        },
    });
}
