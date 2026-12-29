import 'server-only';
import { getDb } from '@/lib/db/client';
import * as t from '@/lib/db/schema';
import type { SessionUser } from '@/lib/auth/session';
import type { SemanticSession } from '@/lib/semantic/resolve';
import { toolByName, toolsFor, type ToolContext } from './tools';
import { buildSystemPrompt, type PageContext } from './prompt';
import {
  activeModel,
  isModelConfigured,
  ModelNotConfiguredError,
  streamTurn,
  type AgentToolResult,
  type ConversationMessage,
} from './provider';
import type { ChartCardProps } from '@/components/charts/chart-card';
import { and, eq, inArray } from 'drizzle-orm';
import { unsupportedFigures } from './figure-check';

/**
 * The agent loop.
 *
 * A manual tool-use loop rather than a framework's runner: every tool call is
 * authorised and logged against the caller's entitlements before it runs, and
 * the loop needs the per-request semantic session in scope. Owning the loop
 * keeps that check in one place.
 *
 * The model is reached through lib/ai/provider.ts, so nothing here knows which
 * model answered — only that a figure it states came from a tool call made in
 * this loop.
 */

/**
 * Enough room to look something up, notice it does not answer the question, and
 * look up the right thing. Eight cut real chains of reasoning short — a variance
 * question legitimately costs a period check, a statement, the drivers, a
 * comparison and a chart before there is anything worth saying.
 */
const MAX_ITERATIONS = 14;

/** Shown, and logged, when the model produces no answer at all. */
const FALLBACK_ANSWER =
  'I could not produce an answer for that. The lookups above did run — ask again, or narrow the ' +
  'question to one metric, division and month.';

export interface AgentTurnInput {
  user: SessionUser;
  session: SemanticSession;
  pageContext: PageContext;
  messages: Array<{ role: 'user' | 'assistant'; content: string }>;
  conversationId: string | null;
  /**
   * Called as the turn happens, so the panel can show the answer being written
   * and the lookups being made rather than a spinner. A financial question can
   * legitimately take half a minute of tool calls; half a minute of "Working…"
   * reads as a broken application.
   */
  onEvent?: (event: AgentStreamEvent) => void;
  signal?: AbortSignal;
}

export type AgentStreamEvent =
  | { type: 'text'; delta: string }
  /** The answer so far is withdrawn: it stated a figure no tool returned. */
  | { type: 'reset' }
  | { type: 'activity'; tool: string; summary: string }
  | { type: 'citations'; citations: AgentCitation[] }
  | { type: 'view'; view: ChartCardProps }
  | { type: 'pendingAction'; pendingAction: { id: string; label: string; detail: string } };

export interface AgentCitation {
  label: string;
  value: string;
  source: string;
  periodMonth?: string;
  divisionCode?: string;
}

export interface AgentTurnResult {
  content: string;
  citations: AgentCitation[];
  activity: Array<{ tool: string; summary: string }>;
  view?: ChartCardProps;
  verifyHref?: string;
  /** What the link under the answer says, when a tool supplied it. */
  verifyLabel?: string;
  isRefusal?: boolean;
  pendingAction?: { id: string; label: string; detail: string };
}

export { ModelNotConfiguredError as AgentNotConfiguredError } from './provider';

export function isAgentConfigured(): boolean {
  return isModelConfigured();
}

export async function runAgentTurn(input: AgentTurnInput): Promise<AgentTurnResult> {
  if (!isModelConfigured()) throw new ModelNotConfiguredError();

  const model = activeModel();
  const db = await getDb();
  const started = Date.now();

  const context: ToolContext = {
    db,
    user: input.user,
    session: input.session,
    conversationId: input.conversationId,
  };

  // Only the tools this person may use: no QuickBooks tool for a Sales user.
  const tools = toolsFor(input.user).map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.input_schema,
  }));

  const messages: ConversationMessage[] = input.messages.map((message) => ({
    role: message.role,
    content: message.content,
  }));

  const activity: AgentTurnResult['activity'] = [];
  const citations: AgentCitation[] = [];
  const emit = input.onEvent ?? (() => {});
  let view: ChartCardProps | undefined;
  let pendingAction: AgentTurnResult['pendingAction'];
  let link: { href: string; label: string } | undefined;

  /**
   * Text the model produced across the whole turn, including what it said before
   * reaching for a tool. It is streamed as it arrives, so the transcript and the
   * stream must agree — showing a preamble and then replacing it with something
   * shorter is how a working answer comes to look like a glitch.
   */
  let spoken = '';

  /**
   * A turn that ends with nothing said is retried once, with a nudge.
   *
   * Free-tier models occasionally return neither text nor a tool call after a
   * long run of tool results — nothing is wrong with the request, the model
   * simply stops. Before this, that produced an empty answer AND an empty
   * message in the history, which then broke every following question in the
   * conversation. One retry costs a second and recovers almost all of them;
   * a second retry never has, so there is not one.
   */
  let nudged = false;

  /**
   * What the figures in an answer may come from: every tool result in this
   * conversation, and what the user wrote. NOT the assistant's earlier answers —
   * repeating a number from one of those is exactly how an unsourced figure
   * survives from turn to turn.
   */
  const evidence: string[] = input.messages
    .filter((message) => message.role === 'user')
    .map((message) => message.content);
  if (input.conversationId) {
    // Every question of this chat, not only this one: a follow-up may quote a
    // figure a tool returned two questions ago.
    const [own] = await db
      .select({ threadId: t.agentConversation.threadId })
      .from(t.agentConversation)
      .where(eq(t.agentConversation.id, input.conversationId))
      .limit(1);
    const ids = own?.threadId
      ? (
          await db
            .select({ id: t.agentConversation.id })
            .from(t.agentConversation)
            .where(eq(t.agentConversation.threadId, own.threadId))
        ).map((row) => row.id)
      : [input.conversationId];
    const earlier = await db
      .select({ output: t.aiQueryLog.toolOutput })
      .from(t.aiQueryLog)
      .where(and(inArray(t.aiQueryLog.conversationId, ids), eq(t.aiQueryLog.role, 'tool')));
    for (const row of earlier) if (row.output) evidence.push(JSON.stringify(row.output));
  }
  // The same list, by reference: `calculate` accepts only what is in it.
  context.evidence = evidence;
  let checked = false;

  for (let iteration = 0; iteration < MAX_ITERATIONS; iteration++) {
    const turn = await streamTurn({
      system: buildSystemPrompt(input.user, input.session, input.pageContext),
      tools,
      messages,
      signal: input.signal,
      onText: (delta) => {
        spoken += delta;
        emit({ type: 'text', delta });
      },
    });

    const toolUses = turn.toolCalls;

    if (toolUses.length === 0) {
      const text = spoken.trim();

      if (!text && !nudged) {
        nudged = true;
        messages.push({
          role: 'user',
          content:
            'You returned nothing. Answer the question now in plain prose using the figures you ' +
            'already retrieved above. If they do not answer it, say exactly what is missing.',
        });
        continue;
      }

      // Every dollar figure and count must be one a tool returned. The first
      // time one is not, the answer is withdrawn from the screen and sent back
      // to be rewritten; a second time, it is marked rather than shown as fact.
      let answer = text || FALLBACK_ANSWER;
      const unsupported = text ? unsupportedFigures(text, evidence) : [];
      if (unsupported.length && !checked) {
        checked = true;
        emit({ type: 'reset' });
        spoken = '';
        messages.push({ role: 'assistant', content: text });
        messages.push({
          role: 'user',
          content:
            `Before this reaches the reader: your answer states ${unsupported.map((f) => `"${f.text}"`).join(', ')}, ` +
            'but no tool in this conversation returned ' +
            (unsupported.length === 1 ? 'that figure' : 'those figures') +
            '. Call the tool that returns each one, or leave it out and say it is not available. Do not repeat a ' +
            'figure from an earlier answer unless a tool returned it. Rewrite the whole answer.',
        });
        continue;
      }
      if (unsupported.length) {
        const note =
          `\n\n_Not confirmed by the data: ${unsupported.map((f) => f.text).join(', ')}. ` +
          'Treat ' + (unsupported.length === 1 ? 'it' : 'them') + ' as unverified._';
        answer += note;
        emit({ type: 'text', delta: note });
      }

      // What is logged is what the user was shown. Logging the empty string
      // while showing a fallback would leave an audit trail that disagrees with
      // the conversation it is supposed to be a record of.

      await logTurn(db, input, 'assistant', answer, false, Date.now() - started, citations, model);

      if (citations.length) emit({ type: 'citations', citations });

      return {
        content: answer,
        citations,
        activity,
        view,
        pendingAction,
        ...(link ? { verifyHref: link.href, verifyLabel: link.label } : {}),
      };
    }

    // A preamble before a tool call is a separate paragraph from whatever comes
    // after it. Without the break they run together mid-sentence.
    if (spoken && !spoken.endsWith('\n\n')) {
      spoken += '\n\n';
      emit({ type: 'text', delta: '\n\n' });
    }

    messages.push({ role: 'assistant_tool_use', text: turn.text, toolCalls: toolUses });

    // Results are collected for the whole round and appended together, so a
    // model that called three tools at once gets three answers at once rather
    // than being trained out of calling them in parallel.
    const toolResults: AgentToolResult[] = [];

    for (const toolUse of toolUses) {
      const tool = toolByName(toolUse.name, input.user);
      if (!tool) {
        toolResults.push({
          id: toolUse.id,
          content: `No such tool: ${toolUse.name}`,
          isError: true,
        });
        continue;
      }

      try {
        const outcome = await tool.run(toolUse.input ?? {}, context);

        if (outcome.activity) {
          activity.push({ tool: tool.name, summary: outcome.activity });
          emit({ type: 'activity', tool: tool.name, summary: outcome.activity });
        }
        if (outcome.link) link = outcome.link;
        if (outcome.view) {
          view = outcome.view;
          emit({ type: 'view', view: outcome.view });
        }
        if (outcome.pendingAction) {
          pendingAction = outcome.pendingAction;
          emit({ type: 'pendingAction', pendingAction: outcome.pendingAction });
        }
        if (outcome.citations) citations.push(...outcome.citations);

        await db.insert(t.aiQueryLog).values({
          conversationId: input.conversationId,
          userId: input.user.id,
          role: 'tool',
          toolName: tool.name,
          toolInput: (toolUse.input ?? {}) as object,
          toolOutput: outcome.result as object,
          model,
        });

        const serialised = JSON.stringify(outcome.result);
        evidence.push(serialised);
        toolResults.push({ id: toolUse.id, content: serialised });
      } catch (error) {
        toolResults.push({
          id: toolUse.id,
          content: `The tool failed: ${error instanceof Error ? error.message : 'unknown error'}. Do not guess the figure — tell the user it could not be retrieved.`,
          isError: true,
        });
      }
    }

    messages.push({ role: 'tool_results', results: toolResults });
  }

  return {
    content:
      spoken.trim() ||
      'I worked through several steps but did not reach a settled answer. Narrowing the question to one metric, division and month usually gets there.',
    citations,
    activity,
    view,
    pendingAction,
    ...(link ? { verifyHref: link.href, verifyLabel: link.label } : {}),
  };
}

async function logTurn(
  db: Awaited<ReturnType<typeof getDb>>,
  input: AgentTurnInput,
  role: string,
  content: string,
  wasRefusal: boolean,
  latencyMs: number,
  citations: AgentCitation[] = [],
  model: string = activeModel(),
): Promise<void> {
  // §11 Requirement 6: every question and answer is logged. Westport reviews
  // this during the audit pass, and the refusals are the most useful rows.
  await db.insert(t.aiQueryLog).values({
    conversationId: input.conversationId,
    userId: input.user.id,
    role,
    content,
    wasRefusal,
    citations: citations.length ? (citations as unknown as object) : null,
    model,
    latencyMs,
  });
}
