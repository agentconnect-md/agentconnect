'use client'

import { icons, type LucideProps } from 'lucide-react'
import type { CSSProperties } from 'react'

function toPascal(name: string): string {
  return name
    .split('-')
    .map((s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s))
    .join('')
}

/** Lucide keys `icons` by canonical name, so a rename drops the old one — `icon-names.test.ts` resolves through this. */
export function lucideIcon(name: string): React.ComponentType<LucideProps> | undefined {
  return (icons as Record<string, React.ComponentType<LucideProps>>)[toPascal(name)]
}

export function Icon({
  name,
  size = 16,
  color,
  className,
  style,
  strokeWidth = 1.75
}: {
  name: string
  size?: number
  color?: string
  className?: string
  style?: CSSProperties
  strokeWidth?: number
}) {
  const Cmp = lucideIcon(name)
  if (!Cmp) return null
  return <Cmp size={size} color={color} strokeWidth={strokeWidth} className={className} style={style} />
}
