'use client'

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'

export function CadSelect({ id, label, value, options, onChange, disabled }: {
  id?: string
  label: string
  value: string
  options: { value: string; label: string }[]
  onChange: (value: string) => void
  disabled?: boolean
}) {
  return (
    <Select value={value} onValueChange={onChange} disabled={disabled || options.length === 0}>
      <SelectTrigger
        id={id}
        aria-label={label}
        className="linear-focus-ring w-full min-w-0 rounded-[4px] border-[var(--shell-hairline)] bg-[var(--shell-well)] text-[13px] text-[var(--shell-text)] dark:bg-[var(--shell-well)] max-[959px]:data-[size=default]:min-h-11"
      >
        <SelectValue>{options.find(option => option.value === value)?.label}</SelectValue>
      </SelectTrigger>
      <SelectContent className="w-[var(--radix-select-trigger-width)] border-[var(--shell-border-strong)] bg-[var(--shell-module-solid)] text-[var(--shell-text)]">
        {options.map(option => (
          <SelectItem key={option.value} value={option.value} className="max-[959px]:min-h-11">
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
