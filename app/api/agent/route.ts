import { NextResponse } from 'next/server';
import { getSessionUser } from '@/lib/auth/session';
import { getDb } from '@/lib/db/client';
import * as t from '@/lib/db/schema';
import { and, eq } from 'drizzle-orm';
import { openSemanticSession } from '@/lib/semantic/resolve';
import { defaultReportingMonth } from '@/lib/dashboards/context';
import { runAgentTurn, isAgentConfigured, AgentNotConfiguredError, type AgentStreamEvent } from '@/lib/ai/agent';

export const dynamic = 'force-dynamic';
export const maxDuration = 120;

interface RequestBody {
  messages: Array<{ role: 'user' | 'assistant'; content: string }>;
  pageContext: { page: string; month?: string; division?: string };
  /** The chat this question continues, when it is a follow-up. */
  threadId?: string;
}

function normaliseMonth(value: string | undefined): string | null {
  if (!value) return null;
  if (/^\d{4}-\d{2}$/.test(value)) return `${value}-01`;
  if (/^\d{4}-\d{2}-01$/.test(value)) return value;
  return null;
}

export async function POST(request: Request) {
  const user = await getSessionUser();
  if (!user) {
    return NextResponse.json({ ok: false, error: 'Your session has expired. Sign in again.' }, { status: 401 });
  }

  if (!isAgentConfigured()) {
    return NextResponse.json({
      ok: false,
      error:
        'The assistant is not configured — OPENROUTER_API_KEY is not set in this environment. A ' +
        'free key is enough. Every dashboard and export still works; only the conversational ' +
        'layer is unavailable.',
    });
  }

  let body: RequestBody;
  try {
    body = (await request.json()) as RequestBody;
  } catch {
    return NextResponse.json({ ok: false, error: 'Malformed request.' }, { status: 400 });
  }

  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return NextResponse.json({ ok: false, error: 'No message to answer.' }, { status: 400 });
  }

  const db = await getDb();

  // The month the user is looking at; with none in the URL, the same month the
  // dashboards open on — never a configured value the dashboards would ignore.
  const month = normaliseMonth(body.pageContext?.month) ?? (await defaultReportingMonth(db));

  const session = await openSemanticSession(db, user, month);

  // A follow-up joins its chat — only one of this user's own.
  const continuing =
    typeof body.threadId === 'string' && /^[0-9a-f-]{36}$/i.test(body.threadId)
      ? (
          await db
            .select({ id: t.agentConversation.id })
            .from(t.agentConversation)
            .where(and(eq(t.agentConversation.userId, user.id), eq(t.agentConversation.threadId, body.threadId)))
            .limit(1)
        )[0]
        ? body.threadId
        : null
      : null;

  // One conversation row per exchange keeps the audit log navigable; the
  // thread ties a chat's exchanges together for its history.
  const [inserted] = await db
    .insert(t.agentConversation)
    .values({
      userId: user.id,
      title: body.messages[body.messages.length - 1]?.content.slice(0, 120) ?? null,
      threadId: continuing,
      pageContext: body.pageContext as object,
    })
    .returning();
  const conversation = continuing
    ? inserted
    : (
        await db
          .update(t.agentConversation)
          .set({ threadId: inserted!.id })
          .where(eq(t.agentConversation.id, inserted!.id))
          .returning()
      )[0];

  await db.insert(t.aiQueryLog).values({
    conversationId: conversation!.id,
    userId: user.id,
    role: 'user',
    content: body.messages[body.messages.length - 1]?.content ?? '',
  });

  /**
   * The answer is streamed rather than returned whole.
   *
   * A question like "why did Claims lose money in March" legitimately costs five
   * or six tool calls. Returning one JSON object at the end means half a minute
   * of a spinner, which reads as a hung application — and it hides the part that
   * builds trust, which is watching it look the figures up rather than recall
   * them.
   */
  const encoder = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      const send = (event: Record<string, unknown>) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
        } catch {
          closed = true;
        }
      };

      send({ type: 'conversation', conversationId: conversation!.id, threadId: conversation!.threadId });

      try {
        const result = await runAgentTurn({
          user,
          session,
          pageContext: body.pageContext ?? { page: 'executive' },
          // A message with nothing in it is rejected by the provider for the
          // whole request, so an empty one anywhere in the history breaks every
          // question after it. The browser holds this history, so it can arrive
          // from a tab opened before the client stopped keeping them.
          messages: body.messages
            .filter((message) => message.content?.trim())
            .slice(-20),
          conversationId: conversation!.id,
          signal: request.signal,
          onEvent: (event: AgentStreamEvent) => send(event as unknown as Record<string, unknown>),
        });

        send({
          type: 'done',
          message: {
            role: 'assistant',
            content: result.content,
            citations: result.citations,
            activity: result.activity,
            view: result.view,
            verifyHref: result.verifyHref,
            verifyLabel: result.verifyLabel,
            isRefusal: result.isRefusal,
            pendingAction: result.pendingAction,
          },
        });
      } catch (error) {
        if (request.signal.aborted) {
          send({ type: 'aborted' });
        } else if (error instanceof AgentNotConfiguredError) {
          send({ type: 'error', error: error.message });
        } else {
          console.error('agent turn failed', error);
          send({
            type: 'error',
            error:
              error instanceof Error
                ? `The assistant could not complete that: ${error.message}`
                : 'The assistant could not complete that.',
          });
        }
      } finally {
        closed = true;
        try {
          controller.close();
        } catch {
          // Already closed by an aborted request.
        }
      }
    },
  });

  return new Response(stream, {
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      // Proxies that buffer will hold the whole stream and defeat the point.
      'x-accel-buffering': 'no',
    },
  });
}
