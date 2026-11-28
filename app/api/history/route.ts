import { NextRequest, NextResponse } from 'next/server';
import { requireApprovedApiDevice } from '@/lib/api-auth';
import { normalizeBackendFilter } from '@/lib/backends';
import { buildHistoryIndex } from '@/lib/history-index';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const authError = await requireApprovedApiDevice(req.headers);
  if (authError) return authError;

  const limit = Number(req.nextUrl.searchParams.get('limit') || '25');
  const projectId = req.nextUrl.searchParams.get('projectId') || undefined;
  const backend = normalizeBackendFilter(req.nextUrl.searchParams.get('backend'));

  try {
    const index = await buildHistoryIndex({ backend, limit, projectId });
    return NextResponse.json(index);
  } catch (err) {
    console.error('[agentdeck] Failed to load history:', err);
    return NextResponse.json({ error: 'Failed to load history' }, { status: 500 });
  }
}
