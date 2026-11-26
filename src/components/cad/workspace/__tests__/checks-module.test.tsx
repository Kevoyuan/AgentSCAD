import { expect, test } from 'bun:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ChecksModule } from '../ChecksModule'
import type { Job } from '@/components/cad/types'
import { I18nContext } from '@/components/i18n-provider'
import { createTranslator } from '@/lib/i18n'

const reviewJob = {
  id: 'review-job',
  state: 'HUMAN_REVIEW',
  stlPath: '/artifacts/review-job/model.stl',
  scadSource: 'total_length = 842;\nmodule generated_part() { cube(1); }\ngenerated_part();',
  validationResults: JSON.stringify([
    { rule_id: 'B001', rule_name: 'Bounding Box Match', level: 'ENGINEERING', passed: false, is_critical: true, status: 'FAIL', message: 'Bbox mismatch: Z 42mm off' },
    { rule_id: 'R002', rule_name: 'Maximum Dimensions', level: 'MANUFACTURING', passed: false, is_critical: false, status: 'FAIL', message: 'Exceeds 300mm' },
    { rule_id: 'C001', rule_name: 'OpenSCAD Compile', level: 'ENGINEERING', passed: true, is_critical: true, status: 'PASS', message: 'Compiled' },
    { rule_id: 'S001', rule_name: 'Semantic Geometry Match', level: 'ENGINEERING', passed: true, is_critical: true, status: 'SKIP', message: 'Skipped' },
  ]),
} as Job

test('a blocked review exposes repair actions above the verdict list, not below a scroll fold', () => {
  const html = renderToStaticMarkup(
    <I18nContext.Provider value={{ locale: 'en', setLocale() {}, t: createTranslator('en') }}>
      <ChecksModule
        job={reviewJob}
        isProcessing={false}
        hasDraftChanges={false}
        revision={4}
        onRepair={() => {}}
        onVisualRepair={() => {}}
      />
    </I18nContext.Provider>,
  )

  expect(html).toContain('Available actions')
  expect(html).toContain('Automatic repair')
  expect(html).toContain('Visual repair')
  expect(html).toContain('Export STL')
  expect(html).toContain('Export OpenSCAD')
  expect(html.indexOf('Available actions')).toBeLessThan(html.indexOf('Dimensions match intent'))
});

test('a job without blockers keeps the action block hidden', () => {
  const html = renderToStaticMarkup(
    <I18nContext.Provider value={{ locale: 'en', setLocale() {}, t: createTranslator('en') }}>
      <ChecksModule
        job={{ ...reviewJob, validationResults: JSON.stringify([
          { rule_id: 'C001', rule_name: 'OpenSCAD Compile', level: 'ENGINEERING', passed: true, is_critical: true, status: 'PASS', message: 'Compiled' },
        ]) } as Job}
        isProcessing={false}
        hasDraftChanges={false}
        revision={4}
        onRepair={() => {}}
      />
    </I18nContext.Provider>,
  )

  expect(html).not.toContain('Available actions')
  expect(html).toContain('Export STL')
});

test('a stored visual review exposes the current contact-sheet evidence without becoming a blocker', () => {
  const packet = {
    sourceSha256: 'a'.repeat(64),
    stlSha256: 'b'.repeat(64),
    sheetSha256: 'c'.repeat(64),
    evidenceSha256: 'd'.repeat(64),
    quadrants: ['isometric', 'front', 'right', 'top'],
  };
  const html = renderToStaticMarkup(
    <I18nContext.Provider value={{ locale: 'en', setLocale() {}, t: createTranslator('en') }}>
      <ChecksModule
        job={{
          ...reviewJob,
          validationResults: JSON.stringify([
            { rule_id: 'C001', rule_name: 'OpenSCAD Compile', level: 'ENGINEERING', passed: true, is_critical: true, status: 'PASS', message: 'Compiled' },
          ]),
          visualRepairReportJson: JSON.stringify({
            review_transport: 'independent_views',
            review_packet: packet,
          }),
        } as Job}
        isProcessing={false}
        hasDraftChanges={false}
        revision={4}
      />
    </I18nContext.Provider>,
  );
  expect(html).toContain('Visual review evidence')
  expect(html).toContain('View 2x2 review sheet')
  expect(html).toContain(`STL ${'b'.repeat(10)}`)
  expect(html).toContain(`sheet ${'c'.repeat(10)}`)
  expect(html).toContain('Independent views were used')
  expect(html).not.toContain('Available actions')
});

test('an unresolved independent-view review is visible as manual review evidence', () => {
  const packet = {
    sourceSha256: 'a'.repeat(64),
    stlSha256: 'b'.repeat(64),
    sheetSha256: 'c'.repeat(64),
    evidenceSha256: 'd'.repeat(64),
    quadrants: ['isometric', 'front', 'right', 'top'],
  };
  const html = renderToStaticMarkup(
    <I18nContext.Provider value={{ locale: 'en', setLocale() {}, t: createTranslator('en') }}>
      <ChecksModule
        job={{
          ...reviewJob,
          validationResults: JSON.stringify([
            { rule_id: 'C001', rule_name: 'OpenSCAD Compile', level: 'ENGINEERING', passed: true, is_critical: true, status: 'PASS', message: 'Compiled' },
          ]),
          visualRepairReportJson: JSON.stringify({
            review_transport: 'independent_views',
            repair_eligible: false,
            review_packet: packet,
          }),
        } as Job}
        isProcessing={false}
        hasDraftChanges={false}
        revision={4}
      />
    </I18nContext.Provider>,
  );
  expect(html).toContain('Independent views did not resolve the location')
  expect(html).toContain('View 2x2 review sheet')
  expect(html).not.toContain('Available actions')
});
