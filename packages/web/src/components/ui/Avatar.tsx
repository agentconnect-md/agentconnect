'use client'

import { useEffect, useState, type CSSProperties } from 'react'

/** A round avatar: the `src` photo, or the colored initials when it is missing or fails to load. */
export function Avatar({
  src,
  initials,
  size,
  bg = 'var(--magenta-100)',
  fg = 'var(--magenta-700)',
  fontSize,
  style
}: {
  src?: string | null
  initials: string
  size: number
  bg?: string
  fg?: string
  fontSize?: number
  style?: CSSProperties
}) {
  const [broken, setBroken] = useState(false)
  // A new photo replaces a failed one without a remount, as in the persistent shell avatar.
  useEffect(() => setBroken(false), [src])
  const base: CSSProperties = {
    width: size,
    height: size,
    borderRadius: '50%',
    flex: 'none',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    ...style
  }
  if (src && !broken) {
    return (
      <img
        src={src}
        alt=""
        // Avatar CDNs (Google's lh3.*, GitHub) can 403 a request that sends a referrer.
        referrerPolicy="no-referrer"
        onError={() => setBroken(true)}
        className="object-cover"
        style={base}
      />
    )
  }
  return (
    <span
      className="font-sans font-semibold leading-normal"
      style={{
        ...base,
        background: bg,
        color: fg,
        fontSize: fontSize ?? Math.round(size * 0.4)
      }}
    >
      {initials}
    </span>
  )
}
