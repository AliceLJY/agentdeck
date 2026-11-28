import { NextRequest, NextResponse } from 'next/server';
import { requireApprovedApiDevice } from '@/lib/api-auth';
import { assertExhaustive, normalizeBackend } from '@/lib/backends';
import { readAgyTranscript, readClaudeTranscript, readCodexTranscript, readKimiTranscript } from '@/lib/history-index';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const authError = await requireApprovedApiDevice(req.headers);
  if (authError) return authError;

  const projectId = req.nextUrl.searchParams.get('projectId');
  const sessionId = req.nextUrl.searchParams.get('sessionId');
  const backend = normalizeBackend(req.nextUrl.searchParams.get('backend'));

  if (!projectId || !sessionId) {
    return NextResponse.json(
      { error: 'projectId and sessionId are required' },
      { status: 400 },
    );
  }

  try {
    // Exhaustive on purpose — agy used to fall through to the Claude reader
    // here (looking for agy ids under ~/.claude/projects), so the Chat pane
    // for every agy session was an unconditional 500 dressed up as "empty".
    // With assertExhaustive, a future backend that misses a branch stops
    // compiling instead of repeating that.
    let transcript;
    if (backend === 'codex') {
      transcript = await readCodexTranscript({ projectId, sessionId });
    } else if (backend === 'kimi') {
      transcript = await readKimiTranscript({ projectId, sessionId });
    } else if (backend === 'agy') {
      transcript = await readAgyTranscript({ projectId, sessionId });
    } else if (backend === 'claude') {
      transcript = await readClaudeTranscript({ projectId, sessionId });
    } else {
      assertExhaustive(backend);
    }
    return NextResponse.json(transcript);
  } catch (err) {
    // The raw error carries absolute paths under the home directory; keep it in the server log only.
    console.error('[agentdeck] Failed to load transcript:', err);
    return NextResponse.json({ error: 'Failed to load transcript' }, { status: 500 });
  }
}
