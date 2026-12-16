// No 'use client' here: rendered only inside ModalProvider's tree and the console views, both client trees.

import { useTranslations } from 'next-intl'
import { CopyField } from '@/components/console/CopyField'
import { CopyButton } from '@/components/ui/CopyButton'

/** The address as a field, with its copy button. */
export function AddressField({ address }: { address: string }) {
  const t = useTranslations('Platforms.email')
  return <CopyField label={t('address')} value={address} ariaLabel={t('copyAddress')} />
}

/** The address's copy button alone, for a header that already shows the address. */
export function CopyAddressButton({ address }: { address: string }) {
  const t = useTranslations('Platforms.email')
  return (
    <CopyButton text={address} ariaLabel={t('copyAddress')} className="iconbtn h-7 w-7 flex-none" stopPropagation />
  )
}
