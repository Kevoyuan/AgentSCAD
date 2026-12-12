import { NextResponse } from 'next/server'
import { getPublicDirectory } from '@/lib/public-model-directory'

export async function GET(request: Request) {
  const cached = await getPublicDirectory(new URL(request.url).searchParams.has('refresh'))
  if (!cached) return NextResponse.json({ error: 'Unavailable' }, { status: 503 })
  return NextResponse.json(cached, { headers: { 'Cache-Control': 'no-store' } })
}
