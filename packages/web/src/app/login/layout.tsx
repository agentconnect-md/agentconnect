import type { ReactNode } from 'react'
import ThemeSync from '@/components/ThemeSync'
import { THEME_INIT } from '@/lib/theme'

/** The sign-in pages follow the console's theme: the script sets it before first paint, `ThemeSync` keeps it across client navigation. */
export default function SignInLayout({ children }: { children: ReactNode }) {
  return (
    <>
      <script dangerouslySetInnerHTML={{ __html: THEME_INIT }} />
      <ThemeSync />
      {children}
    </>
  )
}
