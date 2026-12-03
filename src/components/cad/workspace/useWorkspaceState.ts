'use client'

import { useI18n } from '@/components/i18n-provider'

import { useState, useEffect, useCallback, useRef, useMemo } from 'react'
import {
  useSensor, useSensors, PointerSensor, KeyboardSensor,
  DragStartEvent, DragEndEvent,
} from '@dnd-kit/core'
import { sortableKeyboardCoordinates } from '@dnd-kit/sortable'
import { useTheme } from 'next-themes'
import { toast } from 'sonner'

import {
  Job, CANCELABLE_STATES, timeAgo,
} from '@/components/cad/types'
import {
  fetchJobs, fetchJob, createJob, deleteJob, processJob,
  cancelJob, batchOperation, sendChatMessageStream,
  applyScadSource, repairJob, visualRepairJob, resolveJobIntent,
} from '@/components/cad/api'
import {
  FilterState, DEFAULT_FILTER_STATE, applyFilters,
  filtersToUrlParams, urlParamsToFilters,
} from '@/components/cad/search-filter-panel'
import { buildCustomerId } from '@/components/cad/tag-badges'
import { Notification, NotificationType } from '@/components/cad/notification-center'
import { ActivityEvent, ActivityEventType } from '@/components/cad/job-activity-feed'
import { copyText } from '@/lib/clipboard'

export function useWorkspaceState() {
  const { t } = useI18n()

  const { theme, setTheme, resolvedTheme } = useTheme()
  const [mounted, setMounted] = useState(false)
  const [jobs, setJobs] = useState<Job[]>([])
  const [allJobs, setAllJobs] = useState<Job[]>([])
  const [selectedJob, setSelectedJob] = useState<Job | null>(null)
  const [filterState, setFilterState] = useState<FilterState>(() => {
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search)
      const urlFilters = urlParamsToFilters(params)
      return { ...DEFAULT_FILTER_STATE, ...urlFilters }
    }
    return DEFAULT_FILTER_STATE
  })
  const [showCommandPalette, setShowCommandPalette] = useState(false)
  const [isCreating, setIsCreating] = useState(false)
  const [newJobText, setNewJobText] = useState('')
  const [newJobModelId, setNewJobModelId] = useState('')
  const [isProcessing, setIsProcessing] = useState(false)
  const activeOperationRef = useRef<string | null>(null)
  const [showComposer, setShowComposer] = useState(false)
  const [showShortcuts, setShowShortcuts] = useState(false)
  const [showStats, setShowStats] = useState(false)
  const [showCompare, setShowCompare] = useState(false)
  const [showSettings, setShowSettings] = useState(false)
  const [cancelTarget, setCancelTarget] = useState<Job | null>(null)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [activeTab, setActiveTab] = useState('SPEC')
  const [prevTab, setPrevTab] = useState('SPEC')
  const [tabDirection, setTabDirection] = useState(1)
  const [prevJobId, setPrevJobId] = useState<string | null>(null)
  const [jobCountFlash, setJobCountFlash] = useState(false)
  const [isFirstLoadComplete, setFirstLoadComplete] = useState(false)
  const [uptimeSeconds, setUptimeSeconds] = useState(0)
  const [activeDragId, setActiveDragId] = useState<string | null>(null)
  const [dependencyCount, setDependencyCount] = useState(0)
  const [notifications, setNotifications] = useState<Notification[]>([])
  const [newJobTags, setNewJobTags] = useState('')
  const [isAiEnhancing, setIsAiEnhancing] = useState(false)
  const [activityEvents, setActivityEvents] = useState<ActivityEvent[]>([])
  const [showThemePanel, setShowThemePanel] = useState(false)
  const [processingJobId, setProcessingJobId] = useState<string | null>(null)
  const [pipelineEvents, setPipelineEvents] = useState<Array<{ step: string; state: string; message: string; timestamp: string }>>([])

  const startTimeRef = useRef(Date.now())

  useEffect(() => {
    setMounted(true)
  }, [])

  // ── Notification Helper ────────────────────────────────────────────────

  const addNotification = useCallback((type: NotificationType, title: string, description: string) => {
    const id = `notif-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    setNotifications(prev => {
      const next = [{ id, type, title, description, timestamp: new Date(), read: false }, ...prev]
      return next.slice(0, 50)
    })
  }, [])

  const markNotificationRead = useCallback((id: string) => {
    setNotifications(prev => prev.map(n => n.id === id ? { ...n, read: true } : n))
  }, [])

  const markAllNotificationsRead = useCallback(() => {
    setNotifications(prev => prev.map(n => ({ ...n, read: true })))
  }, [])

  const clearAllNotifications = useCallback(() => {
    setNotifications([])
  }, [])

  // ── Activity Feed Helper ─────────────────────────────────────────────

  const addActivityEvent = useCallback((type: ActivityEventType, jobName: string, jobId: string, action: string) => {
    const id = `activity-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    setActivityEvents(prev => {
      const next = [{ id, type, jobName, jobId, action, timestamp: new Date() }, ...prev]
      return next.slice(0, 50)
    })
  }, [])

  const clearActivityEvents = useCallback(() => {
    setActivityEvents([])
  }, [])

  // ── Recent Requests (for composer) ────────────────────────────────────

  const recentRequests = useMemo(() => {
    const seen = new Set<string>()
    const unique: string[] = []
    for (const j of [...allJobs].reverse()) {
      const req = j.inputRequest.trim()
      if (req && !seen.has(req.toLowerCase())) {
        seen.add(req.toLowerCase())
        unique.push(req)
        if (unique.length >= 5) break
      }
    }
    return unique
  }, [allJobs])

  // ── DnD Sensors ─────────────────────────────────────────────────────────
  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: {
        distance: 5,
      },
    }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    })
  )

  const handleDragStart = (event: DragStartEvent) => {
    setActiveDragId(event.active.id as string)
  }

  const handleDragEnd = async (event: DragEndEvent) => {
    const { active, over } = event
    setActiveDragId(null)

    if (!over || active.id === over.id) return
  }

  const handleDragCancel = () => {
    setActiveDragId(null)
  }

  // ── Data Fetching ─────────────────────────────────────────────────────────

  const selectedJobRef = useRef<Job | null>(null)
  selectedJobRef.current = selectedJob

  const selectJob = useCallback(async (job: Job, tab = 'SPEC') => {
    setSelectedJob(job)
    setActiveTab(tab)
    try {
      const { job: fullJob } = await fetchJob(job.id)
      setSelectedJob(prev => prev?.id === job.id ? fullJob : prev)
    } catch (err) {
      console.error('Failed to fetch job details:', err)
      /*
       * A failed detail load is a third state, not "still loading": leaving the
       * record flagged as a summary would keep every panel drawing loading bars
       * for a part that is never going to arrive (DESIGN.md section 17).
       */
      setSelectedJob(prev => prev?.id === job.id ? { ...prev, summaryOnly: false, detailFailed: true } : prev)
    }
  }, [])

  const loadJobs = useCallback(async () => {
    try {
      const data = await fetchJobs()
      setAllJobs(prev => {
        if (prev.length === data.jobs.length && prev.every((j, i) => j.id === data.jobs[i].id && j.state === data.jobs[i].state && j.updatedAt === data.jobs[i].updatedAt)) {
          return prev
        }
        return data.jobs
      })
      const filtered = applyFilters(data.jobs, filterState)
      setJobs(prev => {
        if (prev.length === filtered.length && prev.every((j, i) => j.id === filtered[i].id && j.state === filtered[i].state)) {
          return prev
        }
        return filtered
      })
      const currentSelected = selectedJobRef.current
      if (currentSelected) {
        const updated = data.jobs.find(j => j.id === currentSelected.id)
        if (updated && (CANCELABLE_STATES.includes(updated.state) || updated.state !== currentSelected.state || updated.updatedAt !== currentSelected.updatedAt)) {
          try {
            const { job: fullJob } = await fetchJob(updated.id)
            setSelectedJob(prev => prev?.id === updated.id ? fullJob : prev)
          } catch {
            setSelectedJob(prev => prev?.id === updated.id ? updated : prev)
          }
        }
      }
    } catch (err) {
      console.error('Failed to load jobs:', err)
    }
  }, [filterState])

  // ── Polling Refresh ─────────────────────────────────────────────────────

  useEffect(() => {
    let cancelled = false
    loadJobs().finally(() => {
      if (!cancelled) setFirstLoadComplete(true)
    })
    const interval = setInterval(loadJobs, 5000)

    return () => {
      cancelled = true
      clearInterval(interval)
    }
  }, [loadJobs])

  useEffect(() => {
    const detailTabs = new Set(['PARAMETERS', 'PARAMS', 'CODE', 'SCAD', 'VALIDATION', 'HISTORY', 'LOG', 'ASSIST'])
    if (!selectedJob || !detailTabs.has(activeTab)) return

    const needsDetails =
      selectedJob.scadSource === undefined ||
      selectedJob.parameterSchema === undefined ||
      selectedJob.parameterValues === undefined ||
      selectedJob.validationResults === undefined ||
      ((activeTab === 'CODE' || activeTab === 'SCAD') &&
        ['SCAD_GENERATED', 'RENDERED', 'VALIDATED', 'DELIVERED', 'HUMAN_REVIEW'].includes(selectedJob.state) &&
        !selectedJob.scadSource)

    if (!needsDetails) return

    let cancelled = false
    fetchJob(selectedJob.id)
      .then(({ job }) => {
        if (!cancelled) setSelectedJob(prev => prev?.id === job.id ? job : prev)
      })
      .catch((err) => {
        console.error('Failed to hydrate selected job details:', err)
      })

    return () => {
      cancelled = true
    }
  }, [activeTab, selectedJob?.id, selectedJob?.state, selectedJob?.scadSource, selectedJob?.parameterSchema, selectedJob?.parameterValues, selectedJob?.validationResults])

  // ── Job Actions ───────────────────────────────────────────────────────────

  /*
   * `text` lets the inline composer create a part without going through the
   * New-part dialog. DESIGN.md section 7 makes the composer the agent surface and
   * section 10 makes 生成 its action, so a submitted brief must be able to create a
   * job directly; the dialog stays for templates, case memory and an explicit model
   * choice. Passing the text in avoids a state round-trip, because `newJobText` is
   * React state and would still hold the old value in the same tick.
   */
  const handleCreate = async (text?: string): Promise<boolean> => {
    const request = (text ?? newJobText).trim()
    if (!request || activeOperationRef.current) return false
    /*
     * The dialog already refuses to submit without an engine
     * (`generateDisabledReason` in JobComposer), and the inline path must not be the
     * weaker one: without this guard the request goes out with an empty modelId, the
     * server substitutes MIMO_MODEL, and the failure surfaces later inside the
     * pipeline instead of here. The engine chip sits in the same field, so the fix
     * is one click away - say so instead of spending a generation to find out.
     */
    if (!newJobModelId) {
      toast.error(t("Choose a model engine"), {
        description: t("Pick an engine in the composer, or add a provider in Settings."),
      })
      return false
    }
    setIsCreating(true)
    try {
      const tagsCustomerId = newJobTags.trim() ? buildCustomerId(newJobTags.split(',').map(t => t.trim()).filter(t => t)) : undefined
      const { job } = await createJob(request, tagsCustomerId, newJobModelId)
      toast.success(t("CAD generation started"))
      addNotification('parameter_updated', t("CAD generation started"), request.slice(0, 60))
      addActivityEvent('created', request.slice(0, 30), job.id.slice(0, 8), 'Created and started')
      setNewJobText('')
      /*
       * The engine is NOT cleared. It used to be, which made the chip read "Choose
       * model" after every creation and sent an empty modelId on the next one - the
       * server then substituted its default, so the user's choice silently stopped
       * applying after the first part. DESIGN.md section 8 wants the last healthy
       * model to stay selected.
       */
      setNewJobTags('')
      setShowComposer(false)
      await loadJobs()
      setSelectedJob(job)
      void handleProcess(job)
      return true
    } catch {
      toast.error(t("Failed to create job"))
      return false
    } finally {
      setIsCreating(false)
    }
  }

  const handleProcess = async (job: Job) => {
    if (activeOperationRef.current) return
    activeOperationRef.current = job.id
    setIsProcessing(true)
    setProcessingJobId(job.id)
    setPipelineEvents([{
      step: 'queued',
      state: job.state,
      message: 'Queued CAD generation pipeline...',
      timestamp: new Date().toISOString(),
    }])
    setSelectedJob({ ...job, executionProgress: null })
    try {
      await processJob(job.id, (data) => {
        if (data.message || data.step || data.state) {
          setPipelineEvents(prev => {
            const next = [
              ...prev,
              {
                step: String(data.step || 'update'),
                state: String(data.state || job.state),
                message: String(data.message || 'Pipeline event received'),
                timestamp: new Date().toISOString(),
              },
            ]
            return next.slice(-12)
          })
        }
        setSelectedJob(prev => {
          if (!prev || prev.id !== job.id) return prev
          if (data.job) return (data.job as Job).id === job.id ? data.job as Job : prev

          const next = { ...prev }
          if (data.executionProgress) next.executionProgress = data.executionProgress as Job["executionProgress"]
          if (data.state) next.state = data.state as string
          if (typeof data.executionLogs === 'string') next.executionLogs = data.executionLogs
          if ('scadSource' in data) next.scadSource = data.scadSource as string | null
          if (data.parameterSchema) next.parameterSchema = typeof data.parameterSchema === 'string' ? data.parameterSchema : JSON.stringify(data.parameterSchema)
          if (data.parameters) next.parameterSchema = typeof data.parameters === 'string' ? data.parameters : JSON.stringify(data.parameters)
          if (data.parameterValues) next.parameterValues = typeof data.parameterValues === 'string' ? data.parameterValues : JSON.stringify(data.parameterValues)
          if (data.partFamily) next.partFamily = data.partFamily as string
          if (data.validationResults) next.validationResults = typeof data.validationResults === 'string' ? data.validationResults : JSON.stringify(data.validationResults)
          if ('stlPath' in data) next.stlPath = data.stlPath as string | null
          if ('pngPath' in data) next.pngPath = data.pngPath as string | null
          if (data.researchResult) next.researchResult = typeof data.researchResult === 'string' ? data.researchResult : JSON.stringify(data.researchResult)
          if (data.intentResult) next.intentResult = typeof data.intentResult === 'string' ? data.intentResult : JSON.stringify(data.intentResult)
          if (data.designResult) next.designResult = typeof data.designResult === 'string' ? data.designResult : JSON.stringify(data.designResult)
          if (data.renderLog) next.renderLog = typeof data.renderLog === 'string' ? data.renderLog : JSON.stringify(data.renderLog)
          if (data.builderName) next.builderName = data.builderName as string
          if (data.generationPath) next.generationPath = data.generationPath as string
          return next
        })
        const step = data.step as string
        if (step === 'error') {
          const message = String(data.message || t('Processing failed'))
          toast.error(t('Processing failed'), { description: message })
          addNotification('job_failed', t('Processing Failed'), message)
          addActivityEvent('failed', job.inputRequest.slice(0, 30), job.id.slice(0, 8), message)
        } else if (step === 'scad_generated') {
          toast.success(t("SCAD Generated"), { description: t("Code generated successfully") })
          addNotification('scad_updated', t("SCAD Generated"), t("Job {0} - Code generated", { 0: job.id.slice(0, 8) }))
          addActivityEvent('processed', job.inputRequest.slice(0, 30), job.id.slice(0, 8), 'SCAD Generated')
        } else if (step === 'rendered') {
          toast.success(t("Rendered"), { description: t("3D model rendered") })
        } else if (step === 'validated') {
          toast.success(t("Validated"), { description: t("Quality checks passed") })
        } else if (step === 'delivered') {
          toast.success(t("Delivered!"), { description: t("All deliverables ready") })
          addNotification('job_completed', t("Job Delivered"), t("Job {0} - All deliverables ready", { 0: job.id.slice(0, 8) }))
          addActivityEvent('delivered', job.inputRequest.slice(0, 30), job.id.slice(0, 8), 'Delivered')
        } else if (step === 'validation_failed') {
          toast.warning(t("Rendered for review"), { description: t("Preview available; checks failed") })
        }
      })
      await loadJobs()
    } catch (error) {
      toast.error(t("Processing failed"), { description: error instanceof Error ? error.message : t("Unknown error") })
      addNotification('job_failed', t("Processing Failed"), t("Job {0} - An error occurred", { 0: job.id.slice(0, 8) }))
      addActivityEvent('failed', job.inputRequest.slice(0, 30), job.id.slice(0, 8), 'Processing Failed')
    } finally {
      activeOperationRef.current = null
      setIsProcessing(false)
      setProcessingJobId(null)
    }
  }

  const handleResolveIntent = async (job: Job, selectedInterpretationId: string) => {
    if (activeOperationRef.current) return
    try {
      const { job: approvedJob } = await resolveJobIntent(job.id, selectedInterpretationId)
      setSelectedJob(prev => prev?.id === job.id ? approvedJob : prev)
      toast.success(t("Interpretation confirmed"), { description: t("Starting CAD generation with the approved meaning.") })
      await handleProcess(approvedJob)
    } catch (error) {
      toast.error(t("Could not confirm interpretation"), {
        description: error instanceof Error ? error.message : t("Please try again"),
      })
    }
  }

  const handleApplyScad = useCallback(async (job: Job, scadSource: string, repairEventId?: string) => {
    if (activeOperationRef.current) return
    activeOperationRef.current = job.id
    setProcessingJobId(job.id)
    setIsProcessing(true)
    setSelectedJob(job)

    try {
      await applyScadSource(job.id, scadSource, (data) => {
        setSelectedJob(prev => {
          if (!prev || prev.id !== job.id) return prev
          if (data.job) return (data.job as Job).id === job.id ? data.job as Job : prev

          const next = { ...prev }
          if (data.state) next.state = data.state as string
          if (typeof data.executionLogs === 'string') next.executionLogs = data.executionLogs
          if ('scadSource' in data) next.scadSource = data.scadSource as string | null
          if (data.parameterSchema) next.parameterSchema = typeof data.parameterSchema === 'string' ? data.parameterSchema : JSON.stringify(data.parameterSchema)
          if (data.parameterValues) next.parameterValues = typeof data.parameterValues === 'string' ? data.parameterValues : JSON.stringify(data.parameterValues)
          if (data.validationResults) next.validationResults = typeof data.validationResults === 'string' ? data.validationResults : JSON.stringify(data.validationResults)
          if (data.renderLog) next.renderLog = typeof data.renderLog === 'string' ? data.renderLog : JSON.stringify(data.renderLog)
          if ('stlPath' in data) next.stlPath = data.stlPath as string | null
          if ('pngPath' in data) next.pngPath = data.pngPath as string | null
          if (data.generationPath) next.generationPath = data.generationPath as string
          return next
        })

        const step = data.step as string
        if (step === 'scad_applied') {
          toast.success(t("SCAD applied"), { description: t("Rebuilding render...") })
        } else if (step === 'rendered') {
          toast.success(t("Rendered"), { description: t("Preview updated") })
        } else if (step === 'validated') {
          toast.success(t("Validated"), { description: t("Checks passed") })
        } else if (step === 'delivered') {
          toast.success(t("Apply complete"))
        } else if (step === 'validation_failed') {
          toast.warning(t("Rendered for review"), { description: t("Validation blockers remain") })
        } else if (step === 'render_failed') {
          toast.error(t("Render failed"), { description: String(data.error || t("Check SCAD syntax")) })
        }
      }, repairEventId)

      await loadJobs()
    } catch (error) {
      toast.error(t("Apply failed"), { description: t(error instanceof Error ? error.message : "Failed") })
    } finally {
      activeOperationRef.current = null
      setIsProcessing(false)
      setProcessingJobId(null)
    }
  }, [loadJobs, toast, t])

  const handleDelete = async (id: string) => {
    try {
      await deleteJob(id)
      setSelectedJob(prev => prev?.id === id ? null : prev)
      setSelectedIds(prev => { const next = new Set(prev); next.delete(id); return next })
      toast.success(t("Job deleted"))
      await loadJobs()
    } catch {
      toast.error(t("Delete failed"))
    }
  }

  const handleDuplicate = async (job: Job) => {
    try {
      const { job: newJob } = await createJob(job.inputRequest, job.customerId ?? undefined, job.modelId ?? undefined)
      toast.success(t("Job duplicated"))
      await loadJobs()
      setSelectedJob(newJob)
    } catch {
      toast.error(t("Duplicate failed"))
    }
  }

  const handleCancel = async (job: Job) => {
    try {
      await cancelJob(job.id)
      toast.success(t("Job cancelled"))
      addNotification('job_cancelled', t("Job Cancelled"), t("Job {0} - Cancelled by user", { 0: job.id.slice(0, 8) }))
      addActivityEvent('failed', job.inputRequest.slice(0, 30), job.id.slice(0, 8), 'Cancelled')
      setCancelTarget(null)
      await loadJobs()
    } catch {
      toast.error(t("Cancel failed"))
    }
  }

  const handleRepair = async (job: Job) => {
    if (activeOperationRef.current) return
    activeOperationRef.current = job.id
    setIsProcessing(true)
    setProcessingJobId(job.id)
    try {
      const result = await repairJob(job.id)
      setSelectedJob(prev => prev?.id === job.id ? result.job : prev)
      if (result.repaired) {
        toast.success(t("Job repaired"), { description: result.reason })
        addNotification('job_completed', t("Auto Repair Complete"), t("Job {0} restored to delivered", { 0: job.id.slice(0, 8) }))
        addActivityEvent('delivered', job.inputRequest.slice(0, 30), job.id.slice(0, 8), 'Auto repaired')
      } else if (result.recommendation === 'retry') {
        toast.info(t("Retry recommended"), { description: result.reason })
      } else {
        toast.info(t("No repair needed"), { description: result.reason })
      }
      await loadJobs()
    } catch (error) {
      toast.error(t("Auto repair failed"), { description: error instanceof Error ? error.message : t("Failed") })
      await loadJobs()
    } finally {
      activeOperationRef.current = null
      setIsProcessing(false)
      setProcessingJobId(null)
    }
  }

  const handleVisualRepair = async (job: Job) => {
    if (activeOperationRef.current) return
    activeOperationRef.current = job.id
    setIsProcessing(true)
    setProcessingJobId(job.id)
    try {
      toast.info(t("Running visual repair..."), { description: t("Analyzing four-view review sheet with VLM") })
      const result = await visualRepairJob(job.id)
      setSelectedJob(prev => prev?.id === job.id ? result.job : prev)
      if (result.repaired) {
        toast.success(t("Visual repair complete"), {
          description: result.repairSummary || t("Match: {0}%", { 0: ((result.visualReport?.overall_visual_match ?? 0) * 100).toFixed(0) }),
        })
        addNotification('job_completed', t("Visual Repair Complete"), result.repairSummary || '')
        addActivityEvent('delivered', job.inputRequest.slice(0, 30), job.id.slice(0, 8), 'Visually repaired')
      } else if (result.job?.state === 'HUMAN_REVIEW') {
        toast.warning(t("Visual repair needs review"), {
          description: result.repairSummary || result.error || t("Rendered artifacts are available, but validation still has blockers."),
        })
        addNotification('job_review', t("Visual Repair Needs Review"), result.repairSummary || t("Validation blockers remain"))
        addActivityEvent('review', job.inputRequest.slice(0, 30), job.id.slice(0, 8), 'Visual repair rendered')
      } else {
        toast.error(t("Visual repair failed"), { description: result.error || t("Unknown error") })
      }
      await loadJobs()
    } catch (error) {
      toast.error(t("Visual repair failed"), { description: error instanceof Error ? error.message : t("Failed") })
    } finally {
      activeOperationRef.current = null
      setIsProcessing(false)
      setProcessingJobId(null)
    }
  }

  const handleBatchAction = async (action: 'delete' | 'cancel' | 'reprocess') => {
    if (action === 'reprocess' && activeOperationRef.current) return
    if (action === 'reprocess') {
      activeOperationRef.current = 'batch'
      setIsProcessing(true)
    }
    try {
      const ids = Array.from(selectedIds)
      const { results } = await batchOperation(action, ids)
      toast.success(t("Batch {0}: {1} succeeded{2}", { 0: t(action === 'delete' ? 'Delete' : action === 'cancel' ? 'Cancel' : 'Reprocess'), 1: results.success.length, 2: results.failed.length > 0 ? t(", {0} failed", { 0: results.failed.length }) : '' }))
      setSelectedIds(new Set())
      await loadJobs()
    } catch {
      toast.error(t("Batch {0} failed", { 0: t(action === 'delete' ? 'Delete' : action === 'cancel' ? 'Cancel' : 'Reprocess') }))
    } finally {
      if (action === 'reprocess') {
        activeOperationRef.current = null
        setIsProcessing(false)
      }
    }
  }

  const toggleSelect = (id: string) => {
    setSelectedIds(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const handleLinkParent = useCallback((job: Job) => {
    selectJob(job, 'DEPS')
  }, [selectJob])

  // ── Filter State Handler ────────────────────────────────────────────────

  const handleFilterChange = useCallback((newFilters: FilterState) => {
    setFilterState(newFilters)
    const params = filtersToUrlParams(newFilters)
    const url = new URL(window.location.href)
    for (const key of ['q', 'states', 'dr', 'df', 'dt', 'pf', 'bn', 'sort', 'order']) {
      url.searchParams.delete(key)
    }
    params.forEach((value, key) => {
      url.searchParams.set(key, value)
    })
    window.history.replaceState(null, '', url.pathname + (params.toString() ? '?' + params.toString() : ''))
  }, [])

  // ── Quick Action Handlers ──────────────────────────────────────────────

  const handleQuickViewLog = useCallback((job: Job) => {
    selectJob(job, 'LOG')
  }, [selectJob])

  const handleQuickView3D = useCallback(() => {
    toast.info(t("3D viewer active"))
  }, [t])

  const handleQuickShare = useCallback((job: Job) => {
    const url = `${window.location.origin}?job=${job.id}`
    copyText(url).then((ok) => {
      if (!ok) throw new Error('Clipboard unavailable')
      toast.success(t("Link copied to clipboard"), { description: t("Share link for job {0}", { 0: job.id.slice(0, 8) }) })
    }).catch(() => {
      toast.error(t("Failed to copy link"))
    })
  }, [t])

  // ── Computed Values ───────────────────────────────────────────────────────

  const sortedJobs = useMemo(() => {
    return [...jobs].sort((a, b) => {
      let cmp = 0
      switch (filterState.sortBy) {
        case 'created':
          cmp = new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
          break
        case 'updated':
          cmp = new Date(a.updatedAt).getTime() - new Date(b.updatedAt).getTime()
          break
        case 'state':
          cmp = a.state.localeCompare(b.state)
          break
      }
      return filterState.sortOrder === 'desc' ? -cmp : cmp
    })
  }, [jobs, filterState.sortBy, filterState.sortOrder])

  const stateCounts = useMemo(() => {
    const counts: Record<string, number> = {}
    for (const j of allJobs) {
      if (['VALIDATION_FAILED', 'GEOMETRY_FAILED', 'RENDER_FAILED'].includes(j.state)) {
        counts['FAILED'] = (counts['FAILED'] || 0) + 1
      }
      counts[j.state] = (counts[j.state] || 0) + 1
    }
    return counts
  }, [allJobs])

  const linkedJobCount = useMemo(() => {
    return allJobs.filter(j => j.parentId).length
  }, [allJobs])

  // Uptime counter
  useEffect(() => {
    const interval = setInterval(() => {
      setUptimeSeconds(Math.floor((Date.now() - startTimeRef.current) / 1000))
    }, 10000)
    return () => clearInterval(interval)
  }, [])

  const uptime = uptimeSeconds

  // ── Download Helpers ──────────────────────────────────────────────────

  const [downloadingStlJobId, setDownloadingStlJobId] = useState<string | null>(null)

  const downloadStl = async (job: Job) => {
    if (!job.stlPath) {
      toast.error(t("STL file has not been generated for this job. Please rebuild."))
      return
    }
    if (downloadingStlJobId === job.id) return

    setDownloadingStlJobId(job.id)
    const toastId = `stl-download-${job.id}`
    toast.loading(t("Fetching binary STL artifact..."), { id: toastId })

    try {
      const res = await fetch(`/api/jobs/${job.id}/artifacts/stl`, {
        method: 'GET',
        credentials: 'include',
      })
      if (!res.ok) {
        let errorMsg = 'Failed to download STL artifact'
        try {
          const data = await res.json()
          if (typeof data?.error === 'string' && data.error.trim()) errorMsg = data.error
        } catch {}
        throw new Error(errorMsg)
      }
      const blob = await res.blob()
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      const safePart = (job.partFamily || 'part').toLowerCase().replace(/[^a-z0-9_-]/g, '_')
      const filename = `${job.id.slice(0, 8)}-${safePart}.stl`
      a.download = filename
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      setTimeout(() => URL.revokeObjectURL(url), 1000)
      toast.success(t("STL model downloaded"), { id: toastId, description: filename })
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("Download failed"), { id: toastId })
    } finally {
      setDownloadingStlJobId(null)
    }
  }

  const downloadScad = (job: Job) => {
    if (!job.scadSource) return
    const blob = new Blob([job.scadSource], { type: 'text/plain' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `${job.id.slice(0, 8)}-${job.partFamily || 'part'}.scad`
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    URL.revokeObjectURL(url)
    toast.success(t("SCAD file downloaded"))
  }

  const exportAllData = () => {
    const data = {
      exportedAt: new Date().toISOString(),
      version: '0.9',
      totalJobs: allJobs.length,
      jobs: allJobs,
    }
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `agentscad-export-${new Date().toISOString().slice(0, 10)}.json`
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    URL.revokeObjectURL(url)
    toast.success(t("Data exported"), { description: t("{0} jobs", { 0: allJobs.length }) })
  }

  const formatUptime = (s: number) => {
    if (s < 60) return `${s}s`
    if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`
    return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`
  }

  const successRate = useMemo(() => {
    const finished = allJobs.filter(j =>
      ['DELIVERED', 'VALIDATION_FAILED', 'GEOMETRY_FAILED', 'RENDER_FAILED'].includes(j.state)
    )
    if (finished.length === 0) return 0
    const succeeded = finished.filter(j => j.state === 'DELIVERED').length
    return Math.round((succeeded / finished.length) * 100)
  }, [allJobs])

  // ── Job count flash effect ────────────────────────────────────────────────
  const prevJobCountRef = useRef(allJobs.length)
  useEffect(() => {
    if (allJobs.length !== prevJobCountRef.current) {
      prevJobCountRef.current = allJobs.length
      setJobCountFlash(true)
      const timer = setTimeout(() => setJobCountFlash(false), 500)
      return () => clearTimeout(timer)
    }
  }, [allJobs.length])

  // ── AI Enhancement for Job Request ──────────────────────────────────────
  const handleAiEnhance = useCallback(() => {
    if (!newJobText.trim() || isAiEnhancing) return
    setIsAiEnhancing(true)
    let enhanced = ''
    const abort = sendChatMessageStream(
      [{ role: 'user', content: `Enhance this CAD request to be more specific and detailed for manufacturing. Add dimensions, tolerances, and material specifications where appropriate. Only return the enhanced request, nothing else:\n\n${newJobText}` }],
      undefined,
      (token) => { enhanced += token; setNewJobText(enhanced) },
      () => { setIsAiEnhancing(false) },
      () => { setIsAiEnhancing(false); toast.error(t("AI enhancement failed")) }
    )
    setTimeout(() => { if (isAiEnhancing) abort() }, 15000)
  }, [newJobText, isAiEnhancing, t])

  // ── Return all state and handlers ─────────────────────────────────────
  return {
    // Theme
    theme, setTheme, resolvedTheme, mounted,
    // Job data
    jobs, allJobs, selectedJob, setSelectedJob, selectJob,
    sortedJobs, stateCounts, linkedJobCount,
    // Filter
    filterState, handleFilterChange,
    // UI state
    showCommandPalette, setShowCommandPalette,
    isCreating, newJobText, setNewJobText,
    newJobModelId, setNewJobModelId,
    isProcessing, showComposer, setShowComposer,
    showShortcuts, setShowShortcuts,
    showStats, setShowStats,
    showCompare, setShowCompare,
    showSettings, setShowSettings,
    cancelTarget, setCancelTarget,
    selectedIds, setSelectedIds,
    activeTab, setActiveTab, prevTab, setPrevTab,
    tabDirection, setTabDirection,
    prevJobId, setPrevJobId,
    jobCountFlash, isFirstLoadComplete,
    uptime, activeDragId,
    notifications, newJobTags, setNewJobTags,
    isAiEnhancing,
    activityEvents,
    showThemePanel, setShowThemePanel,
    processingJobId, pipelineEvents,
    // DnD
    sensors, handleDragStart, handleDragEnd, handleDragCancel,
    sortedJobsForDnd: sortedJobs,
    // Job actions
    handleCreate, handleProcess, handleResolveIntent, handleApplyScad,
    handleDelete, handleDuplicate, handleCancel, handleRepair, handleVisualRepair,
    handleBatchAction, toggleSelect,
    handleLinkParent,
    handleAiEnhance,
    // Quick actions
    handleQuickViewLog,
    handleQuickView3D, handleQuickShare,
    // Notifications
    addNotification, markNotificationRead,
    markAllNotificationsRead, clearAllNotifications,
    // Activity
    addActivityEvent, clearActivityEvents,
    // Downloads
    downloadScad, downloadStl, downloadingStlJobId, exportAllData, formatUptime,
    successRate,
    // Misc
    loadJobs, recentRequests,
    CANCELABLE_STATES, timeAgo,
  }
}
