import { NextRequest, NextResponse } from 'next/server'
import { JOB_EXECUTION_FIELD } from '@/lib/pipeline/job-execution'
import { ASSEMBLY_REVISION_FIELD, ASSEMBLY_SPEC_FIELD } from '@/lib/pipeline/assembly-spec-record'
import { ASSEMBLY_EVIDENCE_REPLAY_ARCHIVE_FIELD } from '@/lib/assembly/evidence-snapshot-record'
import { TOOL_ACCESS_EVIDENCE_FIELD, TOOL_ACCESS_MESH_FIELD } from '@/lib/assembly/tool-access-record'
import { GEAR_EVIDENCE_FIELD, GEAR_MESH_FIELD } from '@/lib/assembly/gear-evidence-record'
import {
  SLIDER_CRANK_PENDING_FIELD, SLIDER_CRANK_PENDING_REPLAY_FIELD,
  SLIDER_CRANK_EVIDENCE_FIELD, SLIDER_CRANK_EVIDENCE_REPLAY_FIELD,
} from '@/lib/assembly/source-pose-job-request'
import { db } from '@/lib/db'
import { getJobAccessScope, jobAccessFilter } from '@/lib/job-session'

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const access = await getJobAccessScope(request)
    if (!access) {
      return NextResponse.json({ error: 'Browser session required' }, { status: 401 })
    }
    const { id } = await params
    const job = await db.job.findFirst({
      where: { id, ...jobAccessFilter(access) },
      select: { id: true },
    })
    if (!job) {
      return NextResponse.json({ error: 'Job not found' }, { status: 404 })
    }

    const history = {
      where: { jobId: id, field: { notIn: [
        JOB_EXECUTION_FIELD, ASSEMBLY_SPEC_FIELD, ASSEMBLY_REVISION_FIELD, ASSEMBLY_EVIDENCE_REPLAY_ARCHIVE_FIELD,
        SLIDER_CRANK_PENDING_FIELD, SLIDER_CRANK_PENDING_REPLAY_FIELD,
        SLIDER_CRANK_EVIDENCE_FIELD, SLIDER_CRANK_EVIDENCE_REPLAY_FIELD,
        TOOL_ACCESS_EVIDENCE_FIELD, TOOL_ACCESS_MESH_FIELD, GEAR_EVIDENCE_FIELD, GEAR_MESH_FIELD,
      ] } },
      take: 50,
    }
    // The badge counts the same visible window as the history panel.
    // Avoid loading the old and new source text just to count rows.
    if (new URL(request.url).searchParams.get('countOnly') === '1') {
      return NextResponse.json({ count: await db.jobVersion.count(history) })
    }

    const versions = await db.jobVersion.findMany({ ...history, orderBy: { createdAt: 'desc' } })

    return NextResponse.json({ versions })
  } catch (error) {
    console.error('Error fetching versions:', error)
    return NextResponse.json(
      { error: 'Failed to fetch versions' },
      { status: 500 }
    )
  }
}
