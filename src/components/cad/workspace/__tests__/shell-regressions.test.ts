import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { resolve } from 'path'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ReadoutModule } from '../ReadoutModule'
import type { Job } from '../../types'

/*
 * Regressions found by reviewing the C2 shell against the running app with real
 * job data (2026-09-18). Each one is a defect that shipped and that a behavioural
 * test would not have caught: two of them are "the code is right but a leftover
 * rule from the old docked layout still wins", and one is "two components both
 * believe they own the same key".
 */

const root = resolve(__dirname, '../../../../..')
const read = (p: string) => readFileSync(resolve(root, p), 'utf-8')

describe('shell regressions', () => {
  const globals = read('src/app/globals.css')

  test('nothing hides the slots rail or the inspector below 1024px', () => {
    // The docked three-column layout is gone (DESIGN.md section 3). While the old
    // media queries lived on, `.cad-left-panel` still matched the rail inside its
    // floating module at <=1023px: the plate stayed, kept its count badge, and
    // rendered an empty body, so no part could be selected at all.
    expect(globals).not.toMatch(/\.cad-left-panel\s*\{[^}]*display:\s*none/)
    expect(globals).not.toMatch(/\.cad-inspector-panel\s*\{[^}]*display:\s*none/)
  })

  test('the module plate has a single definition', () => {
    // The plate is owned by Module.tsx through shell tokens. A second, hardcoded
    // copy in CSS is what DESIGN.md section 22 forbids ("one writer per element")
    // and it is what made light mode disagree with dark.
    expect(globals).not.toContain('background: rgba(34, 31, 28, 0.90)')

    const plate = read('src/components/cad/workspace/Module.tsx')
    expect(plate).toContain('background: \'var(--shell-module)\'')
    expect(plate).toContain('border: \'1px solid var(--shell-border)\'')
  })

  test('the focus colour is the shell signal, not the old amber', () => {
    // `--ring` is what shadcn focus-visible rings resolve to, so it stays on the
    // shell accent in either theme.
    expect(globals).not.toContain('--ring: #F59E0B')

    /*
     * 2026-10-27 (UI-12): the field rule used to paint
     * `box-shadow: 0 0 0 2px var(--ring)` inside an element whose border had
     * already turned amber - a ring inside a ring, which reads as a validation
     * error rather than as focus. DESIGN.md section 21 asks for one amber edge, so
     * the assertion is now "one outline, no ring", not "a 2px shadow".
     */
    expect(globals).not.toContain('box-shadow: 0 0 0 2px var(--ring)')
    expect(globals).toMatch(/outline:\s*1px solid var\(--shell-signal\)/)
    expect(globals).toContain('outline-offset: -1px')
  })

  test('Space and the digits have exactly one owner', () => {
    const shortcuts = read('src/components/cad/workspace/KeyboardShortcuts.tsx')
    const shell = read('src/components/cad/workspace/MainWorkspace.tsx')

    // The shell owns Space and the camera keys (DESIGN.md section 4, section 21).
    expect(shell).toContain("e.code === 'Space'")
    expect(shell).toContain('const VIEW_KEYS')

    // Nothing else may write them, and the retired inspector-tab bindings are gone.
    expect(shortcuts).not.toContain("e.key === ' '")
    expect(shortcuts).not.toContain('tabMap')
    expect(shortcuts).not.toMatch(/onSetActiveTab/)
  })

  test('a part row is reachable and activatable from the keyboard', () => {
    const row = read('src/components/cad/sortable-job-card.tsx')
    const list = read('src/components/cad/workspace/JobListPanel.tsx')

    // The row is the only way to open a part, so it is a real option: focusable,
    // announced, and activated with Enter or Space.
    expect(row).toContain('role="option"')
    expect(row).toContain('tabIndex={0}')
    expect(row).toContain("e.key !== 'Enter' && e.key !== ' '")
    expect(list).toContain('role="listbox"')

    // Utilities that live on hover must also appear when focus is inside the row,
    // otherwise tabbing lands on an invisible control (DESIGN.md section 21).
    expect(row).toContain('group-focus-within/row:opacity-100')
  })

  test('读数 never dresses a declared parameter as a measurement', () => {
    const render = (job: Job | null, box: [number, number, number] | null, wall: number | null) =>
      renderToStaticMarkup(React.createElement(ReadoutModule, {
        job, declaredBoundingBox: box, declaredWallThickness: wall,
      }))
    /*
     * 2026-10-27: the envelope moved onto its own 16px line with the evidence
     * state spelled out in words above it (UI-09), so the assertions follow the
     * structure rather than the old single-line "Target 15 × 40 × 30". What must
     * not change is the contract: a declared parameter never arrives looking like
     * a measured one.
     */
    const target = render(null, [15, 40, 30], 2)
    expect(target).toContain('>Target<')
    expect(target).toContain('15 × 40 × 30')
    /*
     * 2026-10-27: the note was "Target values are not measured geometry.", which
     * asked the reader to know what a "target" and a "geometry" were before they
     * could act. It now says the same thing in the product's own words - the
     * numbers are computed from the parameters, they are not a measurement - and
     * the contract it protects is unchanged: a declared parameter never arrives
     * looking like a measured one.
     */
    expect(target).toContain('From parameters · not measured')
    expect(target).not.toContain('Target values are not measured geometry.')

    const measured = render({
      stlPath: '/artifacts/test/model.stl',
      validationResults: JSON.stringify([
        { rule_name: 'Dimensions', message: 'Within bounds: 16.0x41.0x31.0mm' },
        { rule_name: 'Wall thickness', message: 'min wall: 2.1mm' },
      ]),
    } as Job, [15, 40, 30], 2)
    expect(measured).toContain('16.0 × 41.0 × 31.0')
    expect(measured).toContain('>Measured<')
    expect(measured).not.toContain('>Target<')
    expect(measured).toContain('2.10')

    const absent = render(null, null, null)
    expect(absent).toContain('—')
    expect(absent).not.toContain('>Target<')
    expect(absent).toContain('>Not measured<')

  })

  test('the cube drives the part through one command path', () => {
    const shell = read('src/components/cad/workspace/MainWorkspace.tsx')

    // A click asks for a standard view, a drag asks for a free angle, and both must
    // reach the viewer. The viewer applies a command only when the nonce changes, so
    // the drag path needs the bump too - without it the cube turned, the label moved,
    // and the part did not move at all (0 of 360,000 viewport pixels changed).
    expect(shell).toContain('const applyViewCommand =')
    expect(shell).toMatch(/applyViewCommand[\s\S]{0,220}setViewNonce\(v => v \+ 1\)/)
    expect(shell).toContain('onChange={applyViewCommand}')
    expect(shell).toContain('onCommand={applyViewCommand}')
  })

  test('dragging the cube is not eased and not per-event', () => {
    const cube = read('src/components/cad/workspace/ViewCube.tsx')
    const shell = read('src/components/cad/workspace/MainWorkspace.tsx')

    // The 0.34s eased transition is for a commanded view (watching the cube travel to
    // a standard angle is how the mapping is learned). On while dragging it makes the
    // cube trail the pointer, which is the lag the C5 iteration removed from the
    // prototype - so it is tied to the drag state. Since 2026-10-26 it is also off
    // under reduced motion: the view change is the information, the journey is not.
    expect(cube).toContain("isDragging || reducedMotion ? 'none' : 'transform .34s")

    // One update per frame, not one per pointer event: a trackpad reports at 120Hz and
    // each update re-renders the workspace.
    expect(cube).toContain('requestAnimationFrame(apply)')
    expect(cube).toContain('cancelAnimationFrame')

    // The viewer echoes the camera we just commanded; storing that echo as a fresh
    // object re-rendered the workspace a second time per move.
    expect(shell).toContain('const handleViewChange =')
    expect(shell).toContain('prev.azimuth - next.azimuth + 540')
  })

  test('one brief field owns creation and unchanged geometry cannot resubmit from the composer', () => {
    const shell = read('src/components/cad/workspace/MainWorkspace.tsx')
    const options = read('src/components/cad/workspace/JobComposer.tsx')
    expect(shell.match(/id="prompt"/g)).toHaveLength(1)
    expect(options).not.toMatch(/<Dialog|<Textarea|<ModelPicker/)
    expect(shell).toContain('onShowComposer={focusComposer}')
    expect(shell).toContain('disabled={actionDisabled}')
    expect(shell).toContain('if (!job.stlPath) void state.handleProcess(job)')
    expect(shell).toContain('checksModuleHint(state.selectedJob, false, t)')
  })

  test('the active composer is a border, not a border plus a ring plus three chips', () => {
    const shell = read('src/components/cad/workspace/MainWorkspace.tsx')

    expect(shell).toContain('focus-within:border-[var(--shell-signal)]')
    expect(shell).not.toContain('focus-within:ring-2')
    // The shortcuts stay, as engraved text: only ⌘K is a control in that row.
    expect(shell).toContain("⌘⏎ {actionLabel}")
    expect(shell).toContain("Space Hide panels")
  })

  test('a first build leaves a part on the bench', () => {
    const emptyStates = read('src/components/cad/workspace/empty-states.tsx')
    const part = read('src/components/cad/workspace/GeneratingPart.tsx')

    // DESIGN.md section 17: the loader claims nothing, it only says the machine is
    // working - the four lamps remain the progress display.
    expect(emptyStates).toContain('GeneratingPart')
    expect(emptyStates).toContain("Generating geometry…")
    expect(part).toContain('--shell-part-face')
    expect(part).toContain("role=\"presentation\"")

    // A loader that only moves is invisible under reduced motion, so the animation
    // has to have a still equivalent (DESIGN.md section 21) - and that override has to
    // come *after* the animation rule, or the cascade wins and the part keeps turning.
    const animationAt = globals.indexOf('animation: partTumble')
    const overrideAt = globals.indexOf('.part-tumble {', animationAt + 1)
    expect(animationAt).toBeGreaterThan(-1)
    expect(overrideAt).toBeGreaterThan(animationAt)
    expect(globals.slice(overrideAt, overrideAt + 200)).toContain('animation: none')
  })
})
