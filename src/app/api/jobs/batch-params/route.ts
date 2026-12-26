import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { getJobAccessScope, jobAccessFilter } from '@/lib/job-session'
import { runParameterBatch } from '@/lib/pipeline/batch-parameters'
import { updateJobParameters } from '@/lib/pipeline/update-job-parameters'

export const maxDuration = 300

/**
 * PATCH /api/jobs/batch-params
 * Batch update parameter values across multiple jobs
 */
export async function PATCH(request: NextRequest) {
  try {
    const access = await getJobAccessScope(request)
    if (!access) {
      return NextResponse.json({ error: 'Browser session required' }, { status: 401 })
    }
    const accessFilter = jobAccessFilter(access)
    const body = await request.json()
    const { jobIds, parameterValues } = body as {
      jobIds: string[]
      parameterValues: Record<string, number>
    }

    if (!Array.isArray(jobIds) || jobIds.length === 0) {
      return NextResponse.json(
        { error: 'jobIds must be a non-empty array' },
        { status: 400 }
      )
    }

    if (!parameterValues || typeof parameterValues !== 'object' || Array.isArray(parameterValues)) {
      return NextResponse.json(
        { error: 'parameterValues must be an object with key-value pairs' },
        { status: 400 }
      )
    }

    const results = await runParameterBatch(jobIds, async jobId => {
      const job = await db.job.findFirst({ where: { id: jobId, ...accessFilter } })
      if (!job) throw new Error('Job not found')
      await updateJobParameters(job, parameterValues)
    })

    return NextResponse.json({ results })
  } catch (error) {
    console.error('Batch parameter update error:', error)
    return NextResponse.json(
      { error: 'Failed to update parameters' },
      { status: 500 }
    )
  }
}
